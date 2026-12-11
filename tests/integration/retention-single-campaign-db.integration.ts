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
import { writerTimeoutMs } from '../../service/newsletter-retention-campaign-budget.mjs'
import { persistLargePlan, readLargeJournal, type JournalDatabase } from '../../service/newsletter-retention-large-journal'
import { sealPlan } from '../../service/newsletter-retention-large-plan'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { singleCampaignCiTarget } from './single-campaign-ci-target'
import { assertExactCiGrants } from './single-campaign-ci-grants'
import { assertRaceSession, assertBatchRefusal, isCampaignRecord, observationMs, observeWrites, raceBarrier, sessionWrites, stageWeight, weightCount } from './single-campaign-ci-race'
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
    if (process.env.GITHUB_JOB === 'single-campaign-mysql84') {
        const sessions = await Promise.all([proxy, readback, fixture].map(db => assertRaceSession(db)))
        assert.equal(new Set(sessions.map(s => s.id)).size, 3)
        assert.deepEqual(await fixture.$queryRaw`SELECT TABLE_COLLATION AS collation FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'NewsletterRetentionLargeJournal'`, [{ collation: 'utf8mb4_unicode_ci' }])
        console.log(`Restricted fixture sessions: MySQL ${sessions[0].version}, ${sessions[0].collation} (${sessions[0].charset})`)
    }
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
    const deadline = performance.now() + observationMs
    do {
        const rows = await fixture.$queryRaw<{ smallIsolation: string; largeIsolation: string; lockData: string | null }[]>`SELECT /*+ MAX_EXECUTION_TIME(1000) */
                t.ISOLATION_LEVEL AS smallIsolation, u.ISOLATION_LEVEL AS largeIsolation, l.LOCK_DATA AS lockData
            FROM performance_schema.data_lock_waits w
            JOIN performance_schema.data_locks l ON l.ENGINE = w.ENGINE AND l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
            JOIN performance_schema.data_locks b ON b.ENGINE = w.ENGINE AND b.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
            JOIN performance_schema.data_locks h ON h.ENGINE = w.ENGINE AND h.ENGINE_TRANSACTION_ID = w.BLOCKING_ENGINE_TRANSACTION_ID
            JOIN performance_schema.events_transactions_current t ON t.THREAD_ID = ${small} AND t.STATE = 'ACTIVE'
            JOIN performance_schema.events_transactions_current u ON u.THREAD_ID = ${large} AND u.STATE = 'ACTIVE'
            WHERE w.ENGINE = 'INNODB' AND w.REQUESTING_THREAD_ID = ${smallFirst ? large : small} AND h.THREAD_ID = ${smallFirst ? small : large}
              AND l.ENGINE_TRANSACTION_ID = w.REQUESTING_ENGINE_TRANSACTION_ID AND b.ENGINE_TRANSACTION_ID = h.ENGINE_TRANSACTION_ID
              AND b.OBJECT_SCHEMA = l.OBJECT_SCHEMA AND b.OBJECT_NAME = l.OBJECT_NAME AND b.INDEX_NAME = l.INDEX_NAME
              AND b.LOCK_TYPE = 'RECORD' AND b.LOCK_STATUS = 'GRANTED'
              AND h.LOCK_TYPE = 'TABLE' AND h.LOCK_MODE = 'IX' AND h.LOCK_STATUS = 'GRANTED'
              AND h.OBJECT_SCHEMA = l.OBJECT_SCHEMA AND h.OBJECT_NAME = l.OBJECT_NAME
              AND l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'NewsletterRetentionLargeJournal'
              AND l.INDEX_NAME = 'uq_retention_large_campaign' AND l.LOCK_TYPE = 'RECORD' AND l.LOCK_STATUS = 'WAITING'`
        const edge = rows.find(row => isCampaignRecord(row.lockData, siteId, batchId))
        if (edge) {
            assert.equal(edge.smallIsolation, 'SERIALIZABLE'); assert.equal(edge.largeIsolation, 'REPEATABLE READ')
            return
        }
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
    const [smallId, largeId] = await Promise.all([proxy, readback].map(async db => (await assertRaceSession(db)).id))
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
        assert.equal((await assertRaceSession(db)).id, session.id)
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

test.runIf(process.env.GITHUB_JOB === 'single-campaign-mysql84').each(['open', 'small_done'] as const)(
    'simulate skips a committed %s reservation without writing', async owner => {
    await withFixtures(async target => {
        const f = await raceFixture(target)
        if (owner === 'open') await persistLargePlan(readback, f.plan)
        else assert.equal((await run(target, true)).state, 'committed_readback_ok')
        await verifyRaceWinner(target, f, owner === 'small_done')
        // A genuine small commit removed the sources. Recreate only those
        // fixture sources, or simulation would stop at selection, not ownership.
        if (owner === 'small_done') await target.seed()
        const before = await target.snapshot()
        const ledger = () => fixture.$queryRaw`SELECT * FROM NewsletterRetentionLargeJournal
            WHERE planSha256 = ${f.plan.planSha256} OR (siteId = ${f.siteId} AND batchId = ${f.batchId}) ORDER BY ordinal`
        const original = await ledger()
        const writes = await sessionWrites(proxy, f.smallId)
        const error: unknown = await run(target, false).catch(e => e)
        assert(error instanceof Error && error.message === 'campaign_reserved')
        assert('diagnostic' in error && (error.diagnostic as { phase: string }).phase === 'preflight')
        assert.deepEqual(await sessionWrites(proxy, f.smallId), writes, 'even rolled-back DML is forbidden in simulate')
        await assertBatchRefusal(error, 'simulate', true, target.scope.campaignSha256)
        assert.deepEqual(await ledger(), original); assert.deepEqual(await target.snapshot(), before)
    })
})

const raceTest = { timeout: 90_000 } // covers setup, observation, both actors' exit and independent readback
test.runIf(process.env.GITHUB_JOB === 'single-campaign-mysql84').each(['runSingleCampaign', 'persistLargePlan'] as const)(
    'campaign-key race: %s commits', raceTest, async winner => {
    await withFixtures(async target => {
        const f = await raceFixture(target), { siteId, batchId, plan, smallId, largeId } = f
        const smallFirst = winner === 'runSingleCampaign', { hold, inserting, interleave } = raceBarrier(writerTimeoutMs(expected, true))
        // Pause only after the actual parent DELETE / complete journal callback.
        // Forward all operations, affected counts and transaction options unchanged.
        const heldSmall = proxy.$extends({ query: { newsletterBatch: { async deleteMany({ args, query }) {
            const result = await query(args); assert.equal(result.count, 1); await hold(); return result
        } } } })
        const heldLarge: JournalDatabase = { $transaction: (fn, opts) => readback.$transaction(async tx => {
            const result = await fn(tx); await hold(); return result
        }, opts) }
        const loserErrors: (string | undefined)[] = []
        const loser = observeWrites(smallFirst ? readback : proxy, async (tx, sql, ...v) => {
            assert.match(sql.join('?'), /INSERT INTO NewsletterRetentionLargeJournal\s+\(planSha256, ordinal, siteId, batchId,/)
            assert.deepEqual(v.slice(1, 3), [siteId, batchId]); assert.equal(v.at(-1), smallFirst ? 'open' : 'small_done')
            inserting.resolve()
            try { return await tx.$executeRaw(sql, ...v) } catch (e) { loserErrors.push(rawMysqlErrno(e)); throw e }
        })
        const small = () => run(target, true, smallFirst ? heldSmall as unknown as PrismaClient : loser)
        const large = () => persistLargePlan(smallFirst ? loser : heldLarge, plan)
        const [won, lost] = await interleave(async () => smallFirst ? small() : large(), async () => smallFirst ? large() : small(),
            smallFirst, () => waitForCampaignLock(smallId, largeId, smallFirst, siteId, batchId))
        if (won.status === 'rejected') throw won.reason
        assert(lost.status === 'rejected' && lost.reason instanceof Error)
        assert.equal(lost.reason.message, 'campaign_reserved')
        assert.deepEqual(loserErrors, ['1062'], 'only the bound duplicate header proves an apply SKIP')

        if (smallFirst) {
            assert('code' in lost.reason && lost.reason.code === 'campaign_reserved')
            assert.deepEqual(won.value, { state: 'committed_readback_ok', counts: expected })
        } else {
            assert('diagnostic' in lost.reason && (lost.reason.diagnostic as {phase: string}).phase === 'reservation')
            await assertBatchRefusal(lost.reason, 'apply', true, target.scope.campaignSha256)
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

type Victim = 'small header' | 'large part'
async function headerPartRace(victim?: Victim) {
    await withFixtures(async target => {
        const f = await raceFixture(target)
        const smallProbe = hash(randomUUID()), largeProbe = hash(randomUUID())
        // A committed successor keeps the missing part's PK gap independent
        // of random digest ordering. No actor inserts a probe/header into it.
        const fence = (BigInt(`0x${f.plan.planSha256}`) + BigInt(1)).toString(16).padStart(64, '0')
        if (victim) {
            assert.equal(fence.length, 64)
            await stageWeight(fixture, fence, 1)
        }
        try { await exerciseHeaderRace(target, f, smallProbe, largeProbe, victim) }
        finally {
            if (victim) await fixture.$executeRaw`DELETE FROM NewsletterRetentionLargeJournal
                WHERE planSha256 IN (${fence}, ${smallProbe}, ${largeProbe})`
        }
    })
}
async function exerciseHeaderRace(target: Campaign, f: Awaited<ReturnType<typeof raceFixture>>, smallProbe: string, largeProbe: string, victim?: Victim) {
    const { siteId, batchId, plan, smallId, largeId } = f
    const beforeWrites = victim === 'small header' ? await sessionWrites(proxy, smallId) : undefined
    const { hold, inserting, interleave } = raceBarrier(writerTimeoutMs(expected, true))
    let headers = 0, smallWrites = 0, writesAfterError = 0, waitObserved = false
    let partErrno: string | undefined, smallErrno: string | undefined, victimHeader: unknown
    const partAttempts: number[] = []
    let smallProbeAtError: number | undefined
    const largeDb: JournalDatabase = { $transaction: (work, opts) => readback.$transaction(tx => work({
        $queryRaw: (sql, ...v) => tx.$queryRaw(sql, ...v),
        $executeRaw: async (sql, ...v) => {
            if (partErrno !== undefined) writesAfterError++
            if (sql.join('?').includes('siteId, batchId')) {
                assert.equal(++headers, 1)
                assert.equal((await assertRaceSession(tx)).id, largeId)
                if (victim) await stageWeight(tx, largeProbe, victim === 'large part' ? 1 : 256)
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
    const smallDb = observeWrites(proxy, async (tx, sql, ...v) => {
        assert.equal(++smallWrites, 1)
        assert.equal((await assertRaceSession(tx)).id, smallId)
        assert.match(sql.join('?'), /INSERT INTO NewsletterRetentionLargeJournal\s+\(planSha256, ordinal, siteId, batchId,/)
        assert.deepEqual(v.slice(1, 3), [siteId, batchId]); assert.equal(v.at(-1), 'small_done')
        if (victim) {
            await stageWeight(tx, smallProbe, victim === 'small header' ? 1 : 256)
            // Missing compound PK: reverse edge, from the first pending
            // part to small. The large header already exists.
            assert.deepEqual(await tx.$queryRaw`SELECT ordinal FROM NewsletterRetentionLargeJournal FORCE INDEX (PRIMARY)
                WHERE planSha256 = CONVERT(${plan.planSha256} USING ascii) COLLATE ascii_bin AND ordinal = ${plan.parts[0].ordinal} FOR SHARE`, [])
        }
        inserting.resolve()
        try { return await tx.$executeRaw(sql, ...v) } catch (error) {
            smallErrno = rawMysqlErrno(error)
            if (victim) smallProbeAtError = await weightCount(tx, smallProbe) // before framework rollback
            throw error
        }
    })
    const [seal, claim] = await interleave(() => persistLargePlan(largeDb, plan), () => run(target, true, smallDb), false,
        async () => {
            await waitForCampaignLock(smallId, largeId, false, siteId, batchId)
            assert.equal(partAttempts.length, 0)
            waitObserved = true
        })
    assert.equal(headers, 1); assert.equal(smallWrites, 1); assert.equal(writesAfterError, 0); assert(partAttempts.length > 0)
    if (victim) {
        const smallLost = victim === 'small header'
        assert.equal(seal.status, smallLost ? 'fulfilled' : 'rejected')
        assert.equal(claim.status, smallLost ? 'rejected' : 'fulfilled')
        assert.equal(smallLost ? smallErrno : partErrno, '1213', `server must choose the ${victim} as victim`)
        assert.equal(smallProbeAtError, smallLost ? 0 : undefined)
        if (beforeWrites) {
            const after = await sessionWrites(proxy, smallId)
            assert(BigInt(after.Com_insert_select) > BigInt(beforeWrites.Com_insert_select), 'same session counted the staged probe')
            assert.deepEqual([after.Com_delete, after.Com_delete_multi], [beforeWrites.Com_delete, beforeWrites.Com_delete_multi])
        }
        if (!smallLost) assert.deepEqual(partAttempts, [plan.parts[0].ordinal])
        assert.equal(await weightCount(fixture, smallProbe), smallLost ? 0 : 256)
        assert.equal(await weightCount(fixture, largeProbe), smallLost ? 256 : 0)
    }
    if (seal.status === 'fulfilled') {
        assert.equal(partErrno, undefined)
        assert.deepEqual(partAttempts, plan.parts.map(p => p.ordinal))
        assert(claim.status === 'rejected' && claim.reason instanceof Error)
        assert(smallErrno === '1062' || smallErrno === '1213', 'expected a raw header duplicate or deadlock')
        assert.equal(claim.reason.message, smallErrno === '1062' ? 'campaign_reserved' : 'reservation_write_failed')
        const diagnostic = (claim.reason as Error & { diagnostic: { phase: string; code: string } }).diagnostic
        assert.equal(diagnostic.phase, 'reservation'); assert.equal(diagnostic.code, smallErrno === '1062' ? 'UNKNOWN' : '1213')
        await assertBatchRefusal(claim.reason, 'apply', smallErrno === '1062', target.scope.campaignSha256)
    } else {
        assert.equal(partErrno, '1213', 'only a server deadlock on an actual part INSERT can lose this seal')
        assert.deepEqual(victimHeader, [], 'InnoDB must have rolled back the header with its victim transaction')
        assert(seal.reason instanceof Error); assert.equal(seal.reason.message, 'retention journal: write failed')
        assert.equal(smallErrno, undefined); assert.equal(claim.status, 'fulfilled')
        assert.deepEqual(claim.value, { state: 'committed_readback_ok', counts: expected })
    }
    await verifyRaceWinner(target, f, claim.status === 'fulfilled')
    console.log(`Verified blocked small vs large parts: ${seal.status === 'fulfilled' ? `large sealed, small header errno ${smallErrno}` : 'small committed, large part errno 1213'}`)
}
const mysql84 = test.runIf(process.env.GITHUB_JOB === 'single-campaign-mysql84')
mysql84('campaign-key race: blocked Serializable small claim precedes the large part inserts', raceTest, () => headerPartRace())
mysql84('forced deadlock on the small header', raceTest, () => headerPartRace('small header'))
mysql84.each([1, 2, 3])('forced deadlock on the large part: iteration %i', raceTest, async iteration => {
    await headerPartRace('large part') // fresh campaign, fence, weights, seal and independent readback
    console.log(`RESTRICTED_LARGE_PART_PASS ${process.env.RETENTION_CI_COLLATION} iteration=${iteration} errno=1213`)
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
