import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import { createConnection, createPool, type Connection, type Pool } from 'mariadb'
import { discover } from '../../scripts/retention-discovery.mjs'
import { afterAll, beforeAll, test } from 'vitest'
import { PrismaClient } from '../../lib/generated'
import { runSingleCampaign } from '../../service/newsletter-retention-single-campaign'
import { verifySmallCampaignClaim } from '../../service/newsletter-retention-campaign-claim'
import { persistLargePlan, readLargeJournal, type JournalDatabase } from '../../service/newsletter-retention-large-journal'
import { sealPlan } from '../../service/newsletter-retention-large-plan'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { singleCampaignCiTarget } from './single-campaign-ci-target'
import { assertExactCiGrants } from './single-campaign-ci-grants'
import { readGhostSnapshotFile } from '../../service/newsletter-retention-ghost-snapshot'

const old = new Date('2020-01-01T00:00:00.000Z')
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const expected = { batches: 1, messages: 1, errors: 1, notifications: 1 }
const empty = { batches: [], messages: [], errors: [], notifications: [] }

let proxy: PrismaClient, readback: PrismaClient, fixture: PrismaClient, probe: Connection, discoveryPool: Pool, serverUuid: string
beforeAll(async () => {
    const { engine, versionPattern, connection } = singleCampaignCiTarget(process.env)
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
        assert.match(row.version, versionPattern)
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
        async snapshot(db = fixture) {
            const [batches, messages, errors, notifications] = await Promise.all([
                db.newsletterBatch.findMany({ where: { id } }),
                db.newsletterMessages.findMany({ where: { newsletterBatchId: id } }),
                db.newsletterErrors.findMany({ where: { newsletterBatchId: id } }),
                db.newsletterNotifications.findMany({ where: { messageId }, orderBy: { id: 'asc' } }),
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
        const { siteId, batchId } = before.batches[0]
        const headers = await probe.query('SELECT ordinal, status, bodyJson FROM NewsletterRetentionLargeJournal WHERE siteId = ? AND batchId = ?', [siteId, batchId])
        assert.equal(headers.length, 1); assert.equal(headers[0].ordinal, 0); assert.equal(headers[0].status, 'small_done')
        assert.deepEqual(JSON.parse(headers[0].bodyJson), {format:'newsletter-retention/small/v2',siteId,batchId,origin:'small'})
    })
})

// One connection per pool. Only the fixture reader can inspect both actors.
// Match the blocking transaction via its own table IX: a duplicate-key probe
// can materialize the blocker's implicit record lock on the requester's thread.
async function waitForCampaignLock(small: bigint, large: bigint, smallFirst: boolean, siteId: string, batchId: string) {
    const deadline = performance.now() + 5000
    do {
        const rows = await fixture.$queryRaw<{ isolationLevel: string }[]>`SELECT /*+ MAX_EXECUTION_TIME(1000) */ t.ISOLATION_LEVEL AS isolationLevel
            FROM performance_schema.data_lock_waits w
            JOIN performance_schema.data_locks l ON l.ENGINE = w.ENGINE AND l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
            JOIN performance_schema.data_locks h ON h.ENGINE = w.ENGINE AND h.ENGINE_TRANSACTION_ID = w.BLOCKING_ENGINE_TRANSACTION_ID
            JOIN performance_schema.events_transactions_current t ON t.THREAD_ID = ${small} AND t.STATE = 'ACTIVE'
            WHERE w.REQUESTING_THREAD_ID = ${smallFirst ? large : small} AND h.THREAD_ID = ${smallFirst ? small : large}
              AND h.LOCK_TYPE = 'TABLE' AND h.LOCK_MODE = 'IX' AND h.LOCK_STATUS = 'GRANTED'
              AND h.OBJECT_SCHEMA = l.OBJECT_SCHEMA AND h.OBJECT_NAME = l.OBJECT_NAME
              AND l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'NewsletterRetentionLargeJournal'
              AND l.INDEX_NAME = 'uq_retention_large_campaign' AND l.LOCK_TYPE = 'RECORD' AND l.LOCK_STATUS = 'WAITING'
              AND LOCATE(${siteId}, l.LOCK_DATA) > 0 AND LOCATE(${batchId}, l.LOCK_DATA) > 0`
        if (rows.length) { assert.equal(rows[0].isolationLevel, 'SERIALIZABLE'); return }
        await sleep(25)
    } while (performance.now() < deadline)
    assert.fail('did not observe the expected InnoDB campaign-key wait')
}

async function raceFixture(target: Campaign) {
    const before = await target.snapshot(), { siteId, batchId } = before.batches[0]
    const plan = sealPlan({ ...target.scope, batchId, expected: { B: 1, M: 1, E: 1, N: 1 },
        manifestSha256: hash('reservation race fixture'), cutoffUtc: '2021-01-01T00:00:00.000Z',
        ghostStateSha256: ghostStateSha256({ campaignSha256: target.scope.campaignSha256,
            databaseName: 'fixture_ghost', serverUuid: 'fixture-ghost' }, await target.readGhost()) },
    { B: before.batches, M: before.messages, E: before.errors, N: before.notifications })
    const [smallId, largeId] = await Promise.all([proxy, readback].map(async db =>
        (await db.$queryRaw<{ id: bigint }[]>`SELECT PS_CURRENT_THREAD_ID() AS id`)[0].id))
    assert.notEqual(smallId, largeId)
    return { before, siteId, batchId, plan, smallId, largeId }
}

// Neither actor's session: bind a new connection to the primary after both
// promises settle. readLargeJournal checks every part body, digest and receipt.
async function verifyRaceWinner(target: Campaign, f: Awaited<ReturnType<typeof raceFixture>>, smallWon: boolean) {
    const { siteId, batchId, plan, before } = f
    const db = new PrismaClient({ adapter: new PrismaMariaDb(singleCampaignCiTarget(process.env).connection) })
    try {
        const [session] = await db.$queryRaw<{ id: bigint; uuid: string; db: string }[]>`
            SELECT PS_CURRENT_THREAD_ID() AS id, @@server_uuid AS uuid, DATABASE() AS db`
        assert.equal(session.uuid, serverUuid); assert.equal(session.db, target.scope.databaseName)
        assert.notEqual(session.id, f.smallId); assert.notEqual(session.id, f.largeId)
        const smallSha = hash(JSON.stringify({ format: 'newsletter-retention/small/v2', siteId, batchId, origin: 'small' }))
        assert.deepEqual(await db.$queryRaw`SELECT planSha256, ordinal, status FROM NewsletterRetentionLargeJournal
            WHERE siteId = ${siteId} AND batchId = ${batchId}`,
        [{ planSha256: smallWon ? smallSha : plan.planSha256, ordinal: 0, status: smallWon ? 'small_done' : 'open' }])
        assert.deepEqual(await db.$queryRaw`SELECT ordinal FROM NewsletterRetentionLargeJournal WHERE planSha256 = ${smallSha}`,
            smallWon ? [{ ordinal: 0 }] : [])
        const stored = await readLargeJournal(db, plan.planSha256)
        if (smallWon) {
            await db.$transaction(tx => verifySmallCampaignClaim(tx, siteId, batchId, 'small'))
            assert.equal(stored, null)
        } else {
            assert.deepEqual(stored, { plan, receipts: [], nextOrdinal: 1, state: 'open', stateVersion: 0, finalEvidence: null })
        }
        assert.deepEqual(await target.snapshot(db), smallWon ? empty : before)
    } finally { await db.$disconnect() }
}

function raceBarrier() {
    const holding = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const hold = async () => {
        const timer = setTimeout(() => release.reject(new Error('race barrier expired')), 8000)
        holding.resolve()
        try { await release.promise } finally { clearTimeout(timer) }
    }
    return { holding, release, hold }
}

test.runIf(process.env.GITHUB_JOB === 'single-campaign-mysql84').each(['runSingleCampaign', 'persistLargePlan'] as const)(
    'campaign-key race: %s commits', async winner => {
    await withFixtures(async target => {
        const f = await raceFixture(target), { siteId, batchId, plan, smallId, largeId } = f
        const smallFirst = winner === 'runSingleCampaign', { holding, release, hold } = raceBarrier()
        // Pause only after the actual parent DELETE / complete journal callback.
        // Forward all operations, affected counts and transaction options unchanged.
        const heldSmall = proxy.$extends({ query: { newsletterBatch: { async deleteMany({ args, query }) {
            const result = await query(args); assert.equal(result.count, 1); await hold(); return result
        } } } })
        const heldLarge: JournalDatabase = { $transaction: (fn, opts) => readback.$transaction(async tx => {
            const result = await fn(tx); await hold(); return result
        }, opts) }
        const small = () => run(target, true, smallFirst ? heldSmall as unknown as PrismaClient : proxy)
        const large = () => persistLargePlan(smallFirst ? readback : heldLarge, plan)
        const first = smallFirst ? small() : large()
        await Promise.race([holding.promise, first.then(() => assert.fail('winner bypassed barrier'))])
        const attempts = Promise.allSettled([first, smallFirst ? large() : small()])
        try { await waitForCampaignLock(smallId, largeId, smallFirst, siteId, batchId) }
        finally { release.resolve(); await attempts } // no transaction outlives fixture cleanup
        const [won, lost] = await attempts
        if (won.status === 'rejected') throw won.reason
        assert(lost.status === 'rejected' && lost.reason instanceof Error)
        assert.equal(lost.reason.message, 'campaign_reserved')

        if (smallFirst) {
            assert('code' in lost.reason && lost.reason.code === 'campaign_reserved')
            assert.deepEqual(won.value, { state: 'committed_readback_ok', counts: expected })
        } else {
            assert('diagnostic' in lost.reason && (lost.reason.diagnostic as {phase: string}).phase === 'reservation')
        }
        await verifyRaceWinner(target, f, smallFirst)
    })
})

// Inspect only the installed Prisma/MariaDB raw-statement wrapper. A lock
// timeout, SQLSTATE, exception text or generic write failure is not a victim.
function rawMysqlErrno(error: unknown) {
    const e = error as { code?: string; meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } } | null
    return e?.code === 'P2010' ? e.meta?.driverAdapterError?.cause?.originalCode : undefined
}

test.runIf(process.env.GITHUB_JOB === 'single-campaign-mysql84')(
    'campaign-key race: blocked Serializable small claim precedes the large part inserts', async () => {
    await withFixtures(async target => {
        const f = await raceFixture(target), { siteId, batchId, plan, smallId, largeId } = f
        const { holding, release, hold } = raceBarrier()
        let headers = 0, smallWrites = 0, writesAfterError = 0, waitObserved = false
        let partErrno: string | undefined, smallErrno: string | undefined, victimHeader: unknown
        const partAttempts: number[] = []
        const largeDb: JournalDatabase = { $transaction: (work, opts) => readback.$transaction(tx => work({
            $queryRaw: (sql, ...v) => tx.$queryRaw(sql, ...v),
            $executeRaw: async (sql, ...v) => {
                if (partErrno !== undefined) writesAfterError++
                if (sql.join('?').includes('siteId, batchId')) {
                    assert.equal(++headers, 1)
                    const count = await tx.$executeRaw(sql, ...v)
                    assert.equal(count, 1)
                    // The statement succeeded but there is no COMMIT. No part
                    // may start before the observer sees the competing INSERT.
                    await hold()
                    return count
                }
                assert(waitObserved)
                const part = plan.parts[partAttempts.length]
                assert.match(sql.join('?'), /INSERT INTO NewsletterRetentionLargeJournal/)
                assert.deepEqual(v, [plan.planSha256, part.ordinal, part.partSha256, part.bodyJson, part.rowCount])
                partAttempts.push(part.ordinal)
                try { return await tx.$executeRaw(sql, ...v) } catch (error) {
                    partErrno = rawMysqlErrno(error)
                    // BEFORE Prisma issues ROLLBACK: did InnoDB undo the
                    // already-inserted header? Do not retry the failed part.
                    victimHeader = await tx.$queryRaw`SELECT ordinal FROM NewsletterRetentionLargeJournal
                        WHERE planSha256 = ${plan.planSha256}`
                    throw error
                }
            },
        }), opts) }
        const smallDb = proxy.$extends({ query: { async $executeRaw({ args, query }) {
            smallWrites++ // runSingleCampaign's one raw write is its reservation INSERT
            try { return await query(args) } catch (error) { smallErrno = rawMysqlErrno(error); throw error }
        } } })
        const large = persistLargePlan(largeDb, plan)
        await Promise.race([holding.promise, large.then(() => assert.fail('large bypassed the header barrier'))])
        const results = Promise.allSettled([large, run(target, true, smallDb as unknown as PrismaClient)] as const)
        try {
            await waitForCampaignLock(smallId, largeId, false, siteId, batchId)
            assert.equal(partAttempts.length, 0)
            waitObserved = true
        } finally { release.resolve(); await results }
        const [seal, claim] = await results
        assert.equal(headers, 1); assert.equal(smallWrites, 1); assert.equal(writesAfterError, 0); assert(partAttempts.length > 0)
        if (seal.status === 'fulfilled') {
            assert.equal(partErrno, undefined)
            assert.deepEqual(partAttempts, plan.parts.map(p => p.ordinal))
            assert(claim.status === 'rejected' && claim.reason instanceof Error)
            assert(smallErrno === '1062' || smallErrno === '1213', 'expected a raw header duplicate or deadlock')
            assert.equal(claim.reason.message, smallErrno === '1062' ? 'campaign_reserved' : 'reservation_write_failed')
            const diagnostic = (claim.reason as Error & { diagnostic: { phase: string; code: string } }).diagnostic
            assert.equal(diagnostic.phase, 'reservation'); assert.equal(diagnostic.code, smallErrno === '1062' ? 'UNKNOWN' : '1213')
        } else {
            assert.equal(partErrno, '1213', 'only a server deadlock on an actual part INSERT can lose this seal')
            assert.deepEqual(victimHeader, [], 'InnoDB must have rolled back the header with its victim transaction')
            assert(seal.reason instanceof Error); assert.equal(seal.reason.message, 'retention journal: write failed')
            assert.equal(smallErrno, undefined); assert.equal(claim.status, 'fulfilled')
            assert.deepEqual(claim.value, { state: 'committed_readback_ok', counts: expected })
        }
        await verifyRaceWinner(target, f, claim.status === 'fulfilled')
        console.log(`Verified blocked small vs large parts: ${seal.status === 'fulfilled' ? `large sealed, small header errno ${smallErrno}` : 'small committed, large part errno 1213'}`)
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
        const { siteId, batchId } = before.batches[0]
        assert.equal((await probe.query('SELECT ordinal FROM NewsletterRetentionLargeJournal WHERE siteId = ? AND batchId = ?', [siteId, batchId])).length, 0)
        assert.deepEqual(await target.snapshot(), before, 'independent reader must see the original full rows')
    })
})
