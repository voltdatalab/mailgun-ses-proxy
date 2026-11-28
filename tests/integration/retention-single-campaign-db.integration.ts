import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import { afterAll, beforeAll, test } from 'vitest'
import { PrismaClient } from '../../lib/generated'
import { runSingleCampaign } from '../../service/newsletter-retention-single-campaign'
import { singleCampaignCiTarget } from './single-campaign-ci-target'
import { readGhostSnapshotFile } from '../../service/newsletter-retention-ghost-snapshot'

const old = new Date('2020-01-01T00:00:00.000Z')
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const expected = { batches: 1, messages: 1, errors: 1, notifications: 1 }
const empty = { batches: [], messages: [], errors: [], notifications: [] }

let proxy: PrismaClient, readback: PrismaClient, serverUuid: string
beforeAll(async () => {
    const { engine, connection } = singleCampaignCiTarget(process.env)
    const client = () => new PrismaClient({ adapter: new PrismaMariaDb(connection) })
    proxy = client(); readback = client()
    const identity = (db: PrismaClient) => db.$queryRaw<Array<{ db: string; principal: string; version: string; sessionId: bigint }>>`
        SELECT DATABASE() AS db, CURRENT_USER() AS principal, VERSION() AS version, CONNECTION_ID() AS sessionId`
    const [[p], [r]] = await Promise.all([identity(proxy), identity(readback)])
    for (const row of [p, r]) {
        assert.equal(row.db, 'mailgun_ci'); assert.match(row.principal, /^ci@/)
        assert.match(row.version, engine === 'mysql' ? /^8\.0\./ : /^11\.4\..*MariaDB/i)
    }
    assert.notEqual(p.sessionId, r.sessionId)
    const [identityRow] = engine === 'mysql'
        ? await readback.$queryRaw<Array<{ uuid: string }>>`SELECT @@server_uuid AS uuid`
        : await readback.$queryRaw<Array<{ uuid: string }>>`SELECT CONCAT('mariadb:', @@server_id, ':', @@hostname) AS uuid`
    serverUuid = identityRow.uuid
    assert.ok(serverUuid)
})
afterAll(async () => { await Promise.all([proxy?.$disconnect(), readback?.$disconnect()]) })

function campaign(siteId: string) {
    const id = randomUUID(), batchId = hash(id).slice(0, 24), email = `${id}@example.invalid`
    const messageId = `single-ci-${id}`, errorId = randomUUID()
    const notification = (created: Date) => ({ id: randomUUID(), notificationId: randomUUID(), messageId,
        created, timestamp: created, type: 'delivered', rawEvent: '{}' })
    const first = notification(old), late = { ...notification(old), type: 'clicked' }
    const ghost = { recipients: [{ digest: hash(email), deliveredAt: old.toISOString(), failedAt: null, openedAt: null }],
        totals: { recipients: 1, delivered: 1, failed: 0, opened: 0 } }
    return {
        async seed() {
            await readback.$transaction([
                readback.newsletterBatch.create({ data: { id, batchId, siteId, fromEmail: 'sender@example.invalid', contents: JSON.stringify({ 'v:email-id': batchId, to: [email] }), created: old } }),
                readback.newsletterMessages.create({ data: { newsletterBatchId: id, messageId, toEmail: email, formatedContents: '', created: old } }),
                readback.newsletterErrors.create({ data: { id: errorId, newsletterBatchId: id, messageId: `${messageId}-prior-attempt`, toEmail: email, error: 'synthetic prior attempt', formatedContents: '', created: old } }),
                readback.newsletterNotifications.create({ data: first }),
            ])
        },
        scope: { siteId, campaignSha256: hash(batchId), databaseName: 'mailgun_ci', serverUuid, expected: { ...expected } },
        readGhost: async () => structuredClone(ghost),
        appendLate: (created: Date, timestamp: Date) => readback.newsletterNotifications.create({ data: { ...late, created, timestamp } }),
        async snapshot() {
            const [batches, messages, errors, notifications] = await Promise.all([
                readback.newsletterBatch.findMany({ where: { id } }),
                readback.newsletterMessages.findMany({ where: { newsletterBatchId: id } }),
                readback.newsletterErrors.findMany({ where: { newsletterBatchId: id } }),
                readback.newsletterNotifications.findMany({ where: { messageId }, orderBy: { id: 'asc' } }),
            ])
            return { batches, messages, errors, notifications }
        },
        async cleanup() {
            // Exact generated fixture keys only, in restrictive FK order.
            await readback.$transaction([
                readback.newsletterNotifications.deleteMany({ where: { id: { in: [first.id, late.id] } } }),
                readback.newsletterErrors.deleteMany({ where: { id: errorId } }),
                readback.newsletterMessages.deleteMany({ where: { messageId } }),
                readback.newsletterBatch.deleteMany({ where: { id } }),
            ])
        },
    }
}

type Campaign = ReturnType<typeof campaign>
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
        assert.deepEqual(await run(target, false), { state: 'preflight_ok', counts: expected })
        assert.deepEqual(await target.snapshot(), before)
        assert.deepEqual(await run(target, true), { state: 'committed_readback_ok', counts: expected })
        assert.deepEqual(await target.snapshot(), empty)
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
