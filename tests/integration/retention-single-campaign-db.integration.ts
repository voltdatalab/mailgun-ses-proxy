import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import { createConnection, createPool, type Connection, type Pool } from 'mariadb'
import { discover } from '../../scripts/retention-discovery.mjs'
import { afterAll, beforeAll, test } from 'vitest'
import { PrismaClient } from '../../lib/generated'
import { runSingleCampaign } from '../../service/newsletter-retention-single-campaign'
import { singleCampaignCiTarget } from './single-campaign-ci-target'
import { assertExactCiGrants } from './single-campaign-ci-grants'
import { readGhostSnapshotFile } from '../../service/newsletter-retention-ghost-snapshot'

const old = new Date('2020-01-01T00:00:00.000Z')
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const expected = { batches: 1, messages: 1, errors: 1, notifications: 1 }
const empty = { batches: [], messages: [], errors: [], notifications: [] }

let proxy: PrismaClient, readback: PrismaClient, fixture: PrismaClient, probe: Connection, discoveryPool: Pool, serverUuid: string
beforeAll(async () => {
    const { engine, connection } = singleCampaignCiTarget(process.env)
    assert.ok(connection.password === 'ci-password', 'requires disposable fixture credentials')
    const password = process.env.RETENTION_CI_PASSWORD
    assert.ok(password && /^[0-9a-f]{64}$/.test(password), 'requires the ephemeral CI credential')
    // Fixture connection only: pin the engine's public key independently. A
    // newly created caching_sha2 account has no cached fast authentication.
    let cachingRsaPublicKey: string | undefined
    if (engine === 'mysql') {
        const fixtureConnection = await createConnection(connection)
        try {
            const [key] = await fixtureConnection.query("SHOW GLOBAL STATUS LIKE 'Caching_sha2_password_rsa_public_key'")
            assert.match(key.Value, /^-----BEGIN PUBLIC KEY-----/)
            cachingRsaPublicKey = key.Value
        } finally { await fixtureConnection.end() }
    }
    const restricted = { ...connection, user: 'retention_ci', password, cachingRsaPublicKey }
    proxy = new PrismaClient({ adapter: new PrismaMariaDb(restricted) })
    readback = new PrismaClient({ adapter: new PrismaMariaDb(restricted) })
    fixture = new PrismaClient({ adapter: new PrismaMariaDb(connection) })
    discoveryPool = createPool(restricted)
    probe = await createConnection(restricted)
    const identity = (db: PrismaClient) => db.$queryRaw<Array<{ db: string; principal: string; version: string; sessionId: bigint }>>`
        SELECT DATABASE() AS db, CURRENT_USER() AS principal, VERSION() AS version, CONNECTION_ID() AS sessionId`
    const [[p], [r], [f]] = await Promise.all([identity(proxy), identity(readback), identity(fixture)])
    for (const row of [p, r, f]) {
        assert.equal(row.db, 'mailgun_ci')
        assert.match(row.version, engine === 'mysql' ? /^8\.0\./ : /^11\.4\..*MariaDB/i)
    }
    assert.match(f.principal, /^ci@/); assert.match(p.principal, /^retention_ci@[a-zA-Z0-9.:-]+$/)
    assert.equal(r.principal, p.principal); assert.notEqual(p.sessionId, r.sessionId)
    const [{ principal }] = await probe.query('SELECT CURRENT_USER() AS principal'); assert.equal(principal, p.principal)
    const grants: Record<string, string>[] = await probe.query('SHOW GRANTS')
    assertExactCiGrants(grants.map(row => Object.values(row)[0]), principal)
    const [identityRow] = engine === 'mysql'
        ? await readback.$queryRaw<Array<{ uuid: string }>>`SELECT @@server_uuid AS uuid`
        : await readback.$queryRaw<Array<{ uuid: string }>>`SELECT CONCAT('mariadb:', @@server_id, ':', @@hostname) AS uuid`
    serverUuid = identityRow.uuid
    assert.ok(serverUuid)
})
afterAll(async () => { await Promise.all([proxy?.$disconnect(), readback?.$disconnect(), fixture?.$disconnect(), probe?.end(), discoveryPool?.end()]) })

function campaign(siteId: string) {
    const id = randomUUID(), batchId = hash(id).slice(0, 24), email = `${id}@example.invalid`
    const messageId = `single-ci-${id}`, errorId = randomUUID()
    const notification = (created: Date) => ({ id: randomUUID(), notificationId: randomUUID(), messageId,
        created, timestamp: created, type: 'delivered', rawEvent: '{}' })
    const first = notification(old), late = { ...notification(old), type: 'clicked' }
    const ghost = { recipients: [{ digest: hash(email), deliveredAt: old.toISOString(), failedAt: null, openedAt: null }],
        totals: { recipients: 1, delivered: 1, failed: 0, opened: 0 } }
    return {
        id, messageId,
        async seed() {
            await fixture.$transaction([
                fixture.newsletterBatch.create({ data: { id, batchId, siteId, fromEmail: 'sender@example.invalid', contents: JSON.stringify({ 'v:email-id': batchId, to: [email] }), created: old } }),
                fixture.newsletterMessages.create({ data: { newsletterBatchId: id, messageId, toEmail: email, formatedContents: '', created: old } }),
                fixture.newsletterErrors.create({ data: { id: errorId, newsletterBatchId: id, messageId: `${messageId}-prior-attempt`, toEmail: email, error: 'synthetic prior attempt', formatedContents: '', created: old } }),
                fixture.newsletterNotifications.create({ data: first }),
            ])
        },
        scope: { siteId, campaignSha256: hash(batchId), databaseName: 'mailgun_ci', serverUuid, expected: { ...expected } },
        readGhost: async () => structuredClone(ghost),
        appendLate: (created: Date, timestamp: Date) => fixture.newsletterNotifications.create({ data: { ...late, created, timestamp } }),
        async snapshot() {
            const [batches, messages, errors, notifications] = await Promise.all([
                fixture.newsletterBatch.findMany({ where: { id } }),
                fixture.newsletterMessages.findMany({ where: { newsletterBatchId: id } }),
                fixture.newsletterErrors.findMany({ where: { newsletterBatchId: id } }),
                fixture.newsletterNotifications.findMany({ where: { messageId }, orderBy: { id: 'asc' } }),
            ])
            return { batches, messages, errors, notifications }
        },
        async cleanup() {
            // Exact generated fixture keys only, in restrictive FK order.
            await fixture.$transaction([
                fixture.newsletterNotifications.deleteMany({ where: { id: { in: [first.id, late.id] } } }),
                fixture.newsletterErrors.deleteMany({ where: { id: errorId } }),
                fixture.newsletterMessages.deleteMany({ where: { messageId } }),
                fixture.newsletterBatch.deleteMany({ where: { id } }),
            ])
        },
    }
}

type Campaign = ReturnType<typeof campaign>
const discoverFixture = (c: Campaign) => discover({ ...c.scope, proxy: discoveryPool, ghostTotals: async () => (await c.readGhost()).totals })
const run = (c: Campaign, apply: boolean, writer = proxy) => runSingleCampaign({ proxy: writer, readback, scope: c.scope, readGhost: c.readGhost, apply })
async function withFixtures(work: (target: Campaign) => Promise<void>) {
    const site = `single-ci-${randomUUID()}`, target = campaign(site), other = campaign(site)
    await target.seed()
    try {
        await other.seed()
        try {
            const sentinel = await other.snapshot()
            await work(target)
            assert.deepEqual(await other.snapshot(), sentinel)
        } finally { await other.cleanup() }
    } finally { await target.cleanup() }
}

test('preflight preserves all rows; apply commits and verifies only the selected campaign', async () => {
    await withFixtures(async target => {
        const before = await target.snapshot()
        const manifest = await discoverFixture(target)
        assert.deepEqual(manifest.skips, [])
        assert.deepEqual(manifest.campaigns.find((c: {campaignSha256: string}) => c.campaignSha256 === target.scope.campaignSha256),
            { campaignSha256: target.scope.campaignSha256, counts: expected, ghost: (await target.readGhost()).totals })
        assert.deepEqual(await run(target, false), { state: 'preflight_ok', counts: expected })
        assert.deepEqual(await target.snapshot(), before)
        assert.deepEqual(await run(target, true), { state: 'committed_readback_ok', counts: expected })
        assert.deepEqual(await target.snapshot(), empty)
    })
})

test.each(['SystemMails', 'NewsletterNotificationOrphan'] as const)('%s source collision refuses both preflight and apply', async source => {
    await withFixtures(async target => {
        const before = await target.snapshot(), id = randomUUID(), messageId = target.messageId
        assert.equal((await run(target, false)).state, 'preflight_ok')
        const where = { id }
        const collision = source === 'SystemMails'
            ? await fixture.systemMails.create({ data: { id, messageId, fromEmail: 'sender@example.invalid', toEmail: 'reader@example.invalid', subject: 'synthetic', contents: 'synthetic' } })
            : await fixture.newsletterNotificationOrphan.create({ data: { id, messageId, notificationId: randomUUID(), type: 'delivered', timestamp: old, rawEvent: '{}', reason: 'synthetic' } })
        try {
            const manifest = await discoverFixture(target)
            assert.deepEqual(manifest.skips, [{ reason: 'ambiguous_scope', count: 1 }])
            assert.equal(manifest.campaigns.length, 1, 'unrelated sentinel remains eligible')
            assert.notEqual(manifest.campaigns[0].campaignSha256, target.scope.campaignSha256)
            for (const apply of [false, true]) {
                await assert.rejects(run(target, apply), { message: 'preflight_failed: scope, count, age or correlation' })
                assert.deepEqual(await target.snapshot(), before)
            }
            assert.deepEqual(source === 'SystemMails' ? await fixture.systemMails.findUnique({ where })
                : await fixture.newsletterNotificationOrphan.findUnique({ where }), collision)
            // Assert the server's privilege error, not a syntax, key or connection failure.
            // Roll back even if an unintended permission lets a synthetic write through.
            await probe.beginTransaction()
            try {
                const denied = source === 'SystemMails' ? [
                    ['SELECT contents FROM SystemMails WHERE id = ?', id],
                    ['DELETE FROM NewsletterRetentionLargeJournal WHERE planSha256 = ? AND ordinal = 0', hash(id)],
                    ['DELETE FROM SystemMails WHERE id = ?', id],
                    ['SELECT id FROM SystemMailNotifications WHERE messageId = ?', messageId],
                    ['UPDATE NewsletterBatch SET batchId = batchId WHERE id = ?', target.id],
                    ['INSERT INTO NewsletterBatch (id, siteId, fromEmail, contents, batchId) SELECT ?, siteId, fromEmail, contents, batchId FROM NewsletterBatch WHERE id = ?', randomUUID(), target.id],
                ] : [['DELETE FROM NewsletterNotificationOrphan WHERE id = ?', id]]
                for (const [sql, ...params] of denied) {
                    await assert.rejects(probe.query(sql, params), (e: { errno?: number }) => e.errno === 1142 || e.errno === 1143)
                }
            } finally { await probe.rollback() }
        } finally {
            if (source === 'SystemMails') await fixture.systemMails.delete({ where })
            else await fixture.newsletterNotificationOrphan.delete({ where })
        }
    })
})

test('file preflight checks actual proxy parity; a file cannot certify Ghost after commit', async () => {
    await withFixtures(async target => {
        const snapshot = await target.readGhost()
        const dir = await mkdtemp(join(tmpdir(), 'ghost-file-ci-')), file = join(dir, 'snapshot.json')
        const pins = { campaignSha256: target.scope.campaignSha256, databaseName: 'fixture', serverUuid, expected: snapshot.totals }
        const data = { version: 1, campaignSha256: pins.campaignSha256, databaseName: pins.databaseName, serverUuid, readAtUtc: new Date().toISOString(), ...snapshot }
        const readGhost = async () => (await readGhostSnapshotFile(file, pins)).snapshot
        const call = (apply: boolean) => runSingleCampaign({proxy,readback,scope:target.scope,apply,readGhost,ghostSource:'snapshot-file'})
        try {
            await writeFile(file, JSON.stringify({...data, recipients: data.recipients.map(r => ({...r, digest: hash('wrong-recipient')}))}), {mode:0o600})
            await assert.rejects(call(true), {message:'preflight_failed: Ghost parity'})
            await writeFile(file, JSON.stringify(data))
            assert.equal((await call(false)).state, 'preflight_ok')
            assert.equal((await call(true)).state, 'committed_proxy_verified_ghost_pending')
            assert.deepEqual(await target.snapshot(), empty)
        } finally { await unlink(file); await rmdir(dir) }
    })
})

test.each(['unapproved count', 'fresh created', 'fresh timestamp'] as const)(
    'notification committed during apply is refused for %s; both campaigns remain intact', async mode => {
    await withFixtures(async target => {
        assert.equal((await run(target, false)).state, 'preflight_ok')
        const original = await target.snapshot()
        // Isolate each predicate. A click does not alter Ghost delivery parity.
        if (mode !== 'unapproved count') target.scope.expected.notifications = 2
        let arrival: Awaited<ReturnType<Campaign['appendLate']>> | undefined
        const writer = proxy.$extends({ query: { newsletterNotifications: { async findMany({ args, query }) {
            // Commit on the independent session after parent selection but BEFORE
            // the runner's locking notification read. No sleeps or timed race.
            arrival = await target.appendLate(mode === 'fresh created' ? new Date() : old, mode === 'fresh timestamp' ? new Date() : old)
            return query(args)
        } } } })
        await assert.rejects(run(target, true, writer as unknown as PrismaClient), { message: 'preflight_failed: scope, count, age or correlation' })
        assert.ok(arrival, 'concurrent insert must have committed in the other SQL session')
        const notifications = [...original.notifications, arrival].sort((a, b) => a.id.localeCompare(b.id))
        const withArrival = { ...original, notifications }
        assert.deepEqual(await target.snapshot(), withArrival)
    })
})

test('a divergent affected-row count after real child DML rolls back the transaction', async () => {
    await withFixtures(async target => {
        const before = await target.snapshot()
        assert.equal((await run(target, false)).state, 'preflight_ok')
        let deleted = 0
        const writer = proxy.$extends({ query: { newsletterNotifications: { async deleteMany({ args, query }) {
            const actual = await query(args) // the database performed this DELETE
            assert.equal(actual.count, 1)
            deleted += actual.count
            return { count: 0 } // only the count returned to the runner diverges
        } } } })
        await assert.rejects(run(target, true, writer as unknown as PrismaClient), { message: 'delete_failed' })
        assert.equal(deleted, 1, 'must reach and execute the child DELETE before refusal')
        assert.deepEqual(await target.snapshot(), before, 'independent reader must see the original full rows')
    })
})
