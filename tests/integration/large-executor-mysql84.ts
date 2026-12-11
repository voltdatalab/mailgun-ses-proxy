/** Import-only: real executor against the disposable socket, never an ambient client.
 * Each adverse case gets its own seal, so failures aren't “fixed” by reopening it. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { Prisma, type PrismaClient } from '../../lib/generated/index.js'
import { executeLargePlan } from '../../service/newsletter-retention-large-executor.js'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { persistLargePlan, readLargeJournal } from '../../service/newsletter-retention-large-journal.js'
import { sealAttestedPlan, type LargePlanRows } from '../../service/newsletter-retention-large-plan.js'
import { loadLargeCampaignPlan } from '../../service/newsletter-retention-large-snapshot.js'
import { assertFixture, type Fixture, type Target } from './large-mysql84-fixture.js'
import { assertExactCiGrants } from './single-campaign-ci-grants.js'
import { dropCommitAck } from './mysql84/commit-ack.js'

type Input = Fixture & Target & { observer: PrismaClient; ghostTarget: Target; makeClient: (path?: string) => PrismaClient; collation: string
    restricted: { user: string; client: () => PrismaClient } }
type Tx = Prisma.TransactionClient
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const created = new Date('2020-03-20T12:00:00.321Z'), cutoffUtc = '2021-01-01T00:00:00.000Z'
const fromEmail = 'sender@example.invalid', contents = '{}', formatedContents = '{}', rawEvent = '{}'
async function insert<T>(rows: T[], write: (data: T[]) => PromiseLike<{ count: number }>) {
    for (let i = 0; i < rows.length; i += 500) {
        const data = rows.slice(i, i + 500); assert.equal((await write(data)).count, data.length)
    }
}
export function executorSeedRows(batchId: string, full: boolean) {
    const B: LargePlanRows['B'][number][] = [], M: LargePlanRows['M'][number][] = [], E: typeof M = []
    const N: (LargePlanRows['N'][number] & { type: string })[] = []
    const siteId = 'executor-site', address = (id: string) => id + '@example.invalid'
    const recipients: { digest: string; deliveredAt: string | null; failedAt: string | null; openedAt: string | null }[] = []
    const groups = full ? 13 : 2
    for (let p = 0; p < groups; p++) {
        const id = `${batchId}-p${String(p).padStart(2, '0')}`
        const sends = full ? (p === 0 ? 4096 : 128) : 2
        const events = full ? (p === 0 ? 21504 : 256) : 3
        B.push({ id, siteId, batchId, created })
        const base = M.length
        for (let i = 0; i < sends; i++) {
            const mid = `${id}-m${i}`
            M.push({ id: mid, messageId: mid + '-ses', newsletterBatchId: id, created })
            recipients.push({ digest: sha(address(mid)), deliveredAt: i === 0 ? null : created.toISOString(),
                failedAt: i === 0 ? created.toISOString() : null, openedAt: i < events - sends ? created.toISOString() : null })
        }
        for (let i = 0; i < events; i++) {
            const n = `${id}-n${i}`, m = M[base + i % sends]
            N.push({ id: n, messageId: m.messageId, notificationId: n + '-sns', created, timestamp: created,
                type: i >= sends ? 'opened' : i === 0 ? 'failed' : 'delivered' })
        }
        const err = `${id}-e`
        E.push({ id: err, messageId: err + '-ses', newsletterBatchId: id, created })
        recipients.push({ digest: sha(address(err)), deliveredAt: null, failedAt: null, openedAt: null })
    }
    return { B, M, E, N, recipients, siteId, address }
}
type Recipient = ReturnType<typeof executorSeedRows>['recipients'][number]
const totalsOf = (r: Recipient[]) => ({ recipients: r.length, delivered: r.filter(x => x.deliveredAt).length,
    failed: r.filter(x => x.failedAt).length, opened: r.filter(x => x.openedAt).length })
async function seed(f: Input, ghostDb: PrismaClient, name: string, full = false) {
    const batchId = `exec-${name}`, { B, M, E, N, recipients, siteId, address } = executorSeedRows(batchId, full)
    const { db: writer, observer: reader } = f
    await insert(B, data => writer.newsletterBatch.createMany({ data: data.map(r => ({ ...r, fromEmail, contents })) }))
    await insert(M, data => writer.newsletterMessages.createMany({ data: data.map(r => ({ ...r, toEmail: address(r.id), formatedContents })) }))
    await insert(E, data => writer.newsletterErrors.createMany({ data: data.map(r => ({ ...r, toEmail: address(r.id), formatedContents, error: '{}' })) }))
    await insert(N, data => writer.newsletterNotifications.createMany({ data: data.map(r => ({ ...r, rawEvent })) }))
    await insert(recipients, async data => ({ count: await ghostDb.$executeRaw`INSERT INTO FixtureGhostRecipients
        (batchId,digest,deliveredAt,failedAt,openedAt) VALUES ${Prisma.join(data.map(r => Prisma.sql`(${batchId},${r.digest},${r.deliveredAt},${r.failedAt},${r.openedAt})`))}` }))
    const campaignSha256 = sha(batchId), manifestSha256 = sha(batchId + '/approved manifest')
    const pins = { campaignSha256, databaseName: f.ghostTarget.database, serverUuid: f.uuid, expected: totalsOf(recipients) }
    const files: string[] = []
    // Fixture Ghost has its own schema and physical session. Never replay a file, or
    // echo the state digest from the plan. Collect fresh rows, totals, time and bytes.
    const ghost = { pins, collect: async () => {
        await sleep(5) // final read must be strictly newer than the independent proxy read
        const { rows, readAtUtc } = await ghostDb.$transaction(async tx => {
            const rows = await tx.$queryRaw<Recipient[]>`SELECT digest,deliveredAt,failedAt,openedAt FROM FixtureGhostRecipients WHERE batchId=${batchId} ORDER BY digest`
            const [point] = await tx.$queryRaw<{ db: string; uuid: string; at: Date }[]>`SELECT DATABASE() AS db, @@server_uuid AS uuid, UTC_TIMESTAMP(3) AS at`
            assert.equal(point.db,pins.databaseName); assert.equal(point.uuid,pins.serverUuid)
            return { rows, readAtUtc: point.at.toISOString() }
        }, { isolationLevel:'RepeatableRead' })
        const path = join(f.dir, `${name}-ghost-${files.length}.json`)
        const bytes = JSON.stringify({ version: 1, campaignSha256, databaseName: pins.databaseName, serverUuid: pins.serverUuid,
            readAtUtc, recipients: rows, totals: totalsOf(rows) })
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600 }); files.push(path); return path
    } }
    const expected = { B: B.length, M: M.length, E: E.length, N: N.length }
    const scope = { databaseName: f.database, serverUuid: f.uuid, siteId, batchId, campaignSha256, manifestSha256, cutoffUtc,
        ghostStateSha256: ghostStateSha256(pins, { recipients, totals: pins.expected }), expected, partSize: 500 as const }
    const withDigest = (r: LargePlanRows['M'][number]) => ({ ...r, digest: sha(address(r.id)) })
    const oracle = sealAttestedPlan(scope, { B, M: M.map(withDigest), E: E.map(withDigest), N })
    const plan = await loadLargeCampaignPlan({ proxy: reader, scope, ghost: { path: await ghost.collect(), pins }, priorPlanSha256: oracle.planSha256 })
    assert.deepEqual(plan, oracle); await persistLargePlan(writer, plan)
    const pauseFile = join(f.dir, `${name}.fixture-paused`)
    const control = { isPaused: async () => existsSync(pauseFile), pause: async () => { await writeFile(pauseFile, 'paused\n', { mode: 0o600 }) } }
    const run = async (maxParts: number, w = f.makeClient(), suppliedReader?: PrismaClient) => {
        const r = suppliedReader ?? f.makeClient()
        try { return await executeLargePlan({ writer: w, reader: r, ghost, control, maxParts, planSha256: plan.planSha256, manifestSha256 }) }
        finally { if (!suppliedReader) await r.$disconnect() } // writer consumed; never lend the observer connection
    }
    const read = async () => { const s = await readLargeJournal(reader, plan.planSha256); assert(s); return s }
    return { plan, expected, scope, run, read, control, ghost, files, batchId, B, M, E, N }
}
type Seed = Awaited<ReturnType<typeof seed>>
// All fixture ids use this distinct prefix, even replacements and adversarial arrivals.
// This oracle uses neither the executor predicates nor joins through deleted parents.
async function source(reader: PrismaClient, s: Seed) {
    const filter = { where: { id: { startsWith: s.batchId + '-' } }, orderBy: { id: 'asc' as const } }
    const [B, M, E, N, O] = await Promise.all([reader.newsletterBatch.findMany(filter), reader.newsletterMessages.findMany(filter),
        reader.newsletterErrors.findMany(filter), reader.newsletterNotifications.findMany(filter), reader.newsletterNotificationOrphan.findMany(filter)])
    return { B, M, E, N, O }
}
async function suspended(s: Seed, receipts: Awaited<ReturnType<Seed['read']>>['receipts']) {
    const journal = await s.read()
    assert.deepEqual(journal.receipts, receipts); assert.equal(journal.state, 'suspended'); assert.equal(journal.nextOrdinal, null)
    assert.equal(journal.finalEvidence, null); assert.equal(await s.control.isPaused(), true)
}

// Forward real SQL, parameters, counts, errors and transaction options unchanged.
// Only the fixture controls the interleaving, and only inside real transactions.
type Hook = (tx: Tx, sql: string, issue: () => Promise<unknown>, partBudget: boolean) => Promise<unknown>
function observe(db: PrismaClient, hook: Hook): PrismaClient {
    return new Proxy(db, { get(root, key) {
        if (key !== '$transaction') {
            const method = Reflect.get(root, key); return typeof method === 'function' ? method.bind(root) : method
        }
        return (work: (tx: Tx) => Promise<unknown>, opts: Parameters<PrismaClient['$transaction']>[1]) => root.$transaction(tx => work(new Proxy(tx, {
            get(target, prop) {
                const method = Reflect.get(target, prop)
                if (!['$executeRaw','$queryRaw','$executeRawUnsafe','$queryRawUnsafe'].includes(String(prop))) return method
                return (...args: unknown[]) => {
                    const arg = args[0] as string | string[] | { sql: string }
                    const sql = (typeof arg === 'string' ? arg : Array.isArray(arg) ? arg.join('?') : arg.sql).replace(/`/g, '').replace(/\s+/g,' ').trim()
                    const partBudget = opts?.isolationLevel === 'RepeatableRead' && Number(opts?.timeout) > 0 && Number(opts?.maxWait) >= 0
                        && Number(opts?.timeout) <= 7000 && Number(opts?.timeout) + Number(opts?.maxWait) <= 8000
                    if (deletes.test(sql)) assert(partBudget, 'application DELETE outside bounded RR part transaction')
                    return hook(tx, sql, () => Reflect.apply(method, tx, args),partBudget)
                }
            }
        })), opts)
    } })
}
const deletes = /^DELETE\s+(?:\w+\s+)?FROM\s+Newsletter(Batch|Messages|Errors|Notifications)\b/i
const thread = async (db: Pick<Tx, '$queryRaw'>) => (await db.$queryRaw<{ id: bigint }[]>`SELECT PS_CURRENT_THREAD_ID() AS id`)[0].id
async function waitGraph(db: PrismaClient, waiter: bigint, holder: bigint, table: string, index: string, key: string, ordinal?: number) {
    const deadline = performance.now() + 4000
    do {
        const rows = await db.$queryRaw<{ lockData: string }[]>`SELECT /*+ MAX_EXECUTION_TIME(500) */ l.LOCK_DATA AS lockData
            FROM performance_schema.data_lock_waits w
            JOIN performance_schema.data_locks l ON w.ENGINE=l.ENGINE AND w.REQUESTING_ENGINE_LOCK_ID=l.ENGINE_LOCK_ID
            JOIN performance_schema.data_locks h ON w.ENGINE=h.ENGINE AND w.BLOCKING_ENGINE_TRANSACTION_ID=h.ENGINE_TRANSACTION_ID
            WHERE w.REQUESTING_THREAD_ID=${waiter} AND h.THREAD_ID=${holder}
              AND h.LOCK_TYPE='TABLE' AND h.LOCK_STATUS='GRANTED' AND h.LOCK_MODE='IX'
              AND h.OBJECT_SCHEMA=l.OBJECT_SCHEMA AND h.OBJECT_NAME=l.OBJECT_NAME AND l.OBJECT_SCHEMA=DATABASE()
              AND l.OBJECT_NAME=${table} AND l.INDEX_NAME=${index} AND l.LOCK_TYPE='RECORD' AND l.LOCK_STATUS='WAITING'`
        if (rows.some(r => {
            const parts = r.lockData?.split(',').map(v => v.trim().replace(/^'|'$/g,''))
            const first = parts?.[0]; return (first === key || first?.toLowerCase() === '0x'+Buffer.from(key).toString('hex')) && (ordinal === undefined || parts[1] === String(ordinal))
        })) return
        await sleep(10)
    } while (performance.now() < deadline)
    assert.fail('expected InnoDB waiter, blocker, index and record not observed')
}

const mutable = ['event-type','old-event-time','message-recipient','error-recipient'] as const
type Mutable = typeof mutable[number]
async function changeParity(db: PrismaClient, s: Seed, name: Mutable, firstParent: boolean) {
    const parent = s.B[firstParent ? 0 : s.B.length - 1].id
    const m = s.M.find(r => r.newsletterBatchId === parent)!, e = s.E.find(r => r.newsletterBatchId === parent)!
    const n = s.N.find(r => r.messageId === m.messageId && r.type === 'failed')!
    const changed = name === 'event-type' ? await db.$executeRaw`UPDATE NewsletterNotifications SET type='delivered' WHERE id=${n.id}` :
        name === 'old-event-time' ? await db.$executeRaw`UPDATE NewsletterNotifications SET timestamp=timestamp + INTERVAL 1 SECOND WHERE id=${n.id}` :
        name === 'message-recipient' ? await db.$executeRaw`UPDATE NewsletterMessages SET toEmail='different@example.invalid' WHERE id=${m.id}` :
        await db.$executeRaw`UPDATE NewsletterErrors SET toEmail='different@example.invalid' WHERE id=${e.id}`
    assert.equal(changed, 1)
}
// After a clean writer RR view, commit the in-place change immediately BEFORE
// the current read. For N the owner is a separate current FOR SHARE on M.
async function lockedParity(f: Input, ghostDb: PrismaClient, name: Mutable) {
    const s = await seed(f, ghostDb, 'locked-'+name), db = f.observer
    if (name === 'error-recipient') assert.equal((await s.run(1)).state, 'partial') // E is next
    const prior = await s.read(), target = name === 'message-recipient' ? 'NewsletterMessages' :
        name === 'error-recipient' ? 'NewsletterErrors' : 'NewsletterNotifications'
    let changed = 0, currentReads = 0, deletesIssued = 0, before: Awaited<ReturnType<typeof source>> | undefined
    const watched = observe(f.db, async (_tx, sql, issue) => {
        if (sql.includes(`FROM ${target} AS t FORCE INDEX`) && /FOR (SHARE|UPDATE)$/.test(sql)) {
            assert.equal(changed++,0); await changeParity(db,s,name,true); before = await source(db,s)
            const current = await issue() as { idHex: string; typeHex?: string; eventTime?: string; digest?: string }[]
            const id = name === 'message-recipient' ? s.M[0].id : name === 'error-recipient' ? s.E[0].id : s.N[0].id
            const row = current.find(r => r.idHex === Buffer.from(id).toString('hex').toUpperCase()); assert(row)
            assert(name === 'event-type' ? row.typeHex === Buffer.from('delivered').toString('hex').toUpperCase() :
                name === 'old-event-time' ? row.eventTime === '2020-03-20T12:00:01.321000Z' : row.digest === sha('different@example.invalid'))
            currentReads++; return current
        }
        if (deletes.test(sql)) deletesIssued++
        return issue()
    })
    await assert.rejects(s.run(1,watched)); assert.equal(changed,1); assert.equal(currentReads,1); assert.equal(deletesIssued,0)
    await suspended(s,prior.receipts); assert(before && isDeepStrictEqual(await source(db,s),before))
}
const adverse = ['new-parent','old-event','late-event','late-insert','old-orphan','late-orphan-deleted-ses',
    'equal-count-key','case-only-link','ghost-same-totals', ...mutable] as const
async function drift(f: Input, ghostDb: PrismaClient, name: typeof adverse[number]) {
    const s = await seed(f, ghostDb, name), db = f.observer
    // Exercise resume with a real, committed prefix; attack a DIFFERENT parent
    // from the next part, so a current-target-only validator cannot pass.
    const deletedSes = name === 'late-orphan-deleted-ses'
    assert.equal((await s.run(deletedSes ? 3 : 1)).state, 'partial')
    const prior = await s.read(); assert.equal(prior.receipts.length, deletedSes ? 3 : 1)
    const b = s.B.at(-1)!, n = s.N.at(-1)!, id = `${s.batchId}-added`
    async function change() {
      switch (name) {
        case 'event-type': case 'old-event-time': case 'message-recipient': case 'error-recipient':
            await changeParity(db,s,name,false); break
        case 'new-parent': await db.newsletterBatch.create({ data: { ...b, id, fromEmail, contents } }); break
        case 'old-event': await db.newsletterNotifications.create({ data: { ...n, id, notificationId: id + '-sns', rawEvent } }); break
        case 'late-event': case 'late-insert':
            // Exactly at the exclusive cutoff. No count or key changed.
            assert.equal(await db.$executeRaw(Prisma.sql`UPDATE NewsletterNotifications SET ${Prisma.raw(name === 'late-event' ? 'timestamp' : 'created')}=${new Date(cutoffUtc)} WHERE id=${n.id}`), 1); break
        case 'old-orphan': case 'late-orphan-deleted-ses': {
            const messageId = deletedSes ? s.M[0].messageId : id + '-unrelated-ses'
            if (deletedSes) assert.equal(await db.newsletterMessages.count({ where: { messageId } }), 0)
            await db.newsletterNotificationOrphan.create({ data: { id, messageId, notificationId: deletedSes ? id + '-sns' : n.notificationId, timestamp: created,
                created: deletedSes ? new Date() : created, rawEvent, reason: 'fixture', type: 'opened' } }); break
        }
        case 'equal-count-key': assert.equal(await db.$executeRaw`UPDATE NewsletterNotifications SET id=${id} WHERE id=${n.id}`, 1); break
        case 'case-only-link':
            assert.equal(await db.$executeRaw`UPDATE NewsletterNotifications SET messageId=UPPER(messageId) WHERE id=${n.id}`, 1)
            assert.deepEqual(await db.$queryRaw`SELECT n.id FROM NewsletterNotifications n JOIN NewsletterMessages m ON n.messageId=m.messageId WHERE n.id=${n.id} AND BINARY n.messageId<>BINARY m.messageId`, [{ id:n.id }]); break
        case 'ghost-same-totals':
            assert.equal(await ghostDb.$executeRaw`UPDATE FixtureGhostRecipients SET digest=${sha('recipient replacement')} WHERE batchId=${s.batchId} AND digest=${sha(s.M[0].id+'@example.invalid')}`, 1); break
      }
      return source(db,s)
    }
    let before: Awaited<ReturnType<typeof source>> | undefined, attempted = 0, injected = 0
    if (name === 'ghost-same-totals') before = await change()
    const watched = observe(f.db, async (_tx, sql, issue, partBudget) => {
        // Preflight saw the original data. Commit the attack on a second physical
        // connection at the first actual writer statement, before any RR read view.
        if (!before && partBudget) { before = await change(); injected++ }
        if (deletes.test(sql)) attempted++
        return issue()
    })
    await assert.rejects(s.run(1, watched)); await suspended(s, prior.receipts)
    assert(before); assert.equal(injected,name === 'ghost-same-totals' ? 0 : 1)
    assert.equal(attempted, 0); assert(isDeepStrictEqual(await source(db,s),before))
    // Fresh caller cannot silently clear either the control or the durable journal stop.
    await assert.rejects(s.run(1)); await suspended(s, prior.receipts)
    for (const field of mutable) if (name === field) await lockedParity(f,ghostDb,field)
}

async function targetLock(f: Input, ghostDb: PrismaClient) {
    const s = await seed(f, ghostDb, 'target-lock'), n = s.N[0]
    let altered = 0, observed = 0, deletesIssued = 0
    const watched = observe(f.db, async (_tx, sql, issue) => {
        if (sql.includes('FROM NewsletterNotifications') && /FOR UPDATE$/i.test(sql)) {
            // After the writer's nonlocking campaign snapshot and owner locks, BEFORE
            // its target current read. Neither SQL equality nor the prior RR view suffices.
            assert.equal(altered++,0)
            assert.equal(await f.observer.$executeRaw`UPDATE NewsletterNotifications SET notificationId=UPPER(notificationId) WHERE id=${n.id}`,1)
            const rows = await issue() as { idHex: string; linkHex: string }[]
            if (rows.some(r => r.idHex === Buffer.from(n.id).toString('hex').toUpperCase() && r.linkHex === Buffer.from(n.notificationId.toUpperCase()).toString('hex').toUpperCase())) observed++
            return rows
        }
        if (deletes.test(sql)) deletesIssued++
        return issue()
    })
    await assert.rejects(s.run(1,watched)); assert.equal(altered,1); assert.equal(observed,1); assert.equal(deletesIssued,0); await suspended(s,[])
    const left = await source(f.observer,s)
    assert.equal(left.N.length,s.N.length); assert.equal(left.N.find(r => r.id === n.id)?.notificationId,n.notificationId.toUpperCase())
}
async function rollback(f: Input, ghostDb: PrismaClient) {
    const s = await seed(f, ghostDb, 'rollback'), before = await source(f.observer, s)
    const affected: number[] = []
    const writer = observe(f.db, async (tx, sql, issue) => {
        if (!deletes.test(sql)) return issue()
        assert.equal(affected.length, 0); assert.match(sql, /NewsletterNotifications/i)
        // Force a genuine divergent count, not a thrown exception or a forged
        // driver return value. BOTH deletes must disappear on rollback.
        assert.equal(await tx.$executeRaw`DELETE FROM NewsletterNotifications WHERE id=${s.N[0].id}`, 1)
        const actual = await issue(); affected.push(Number(actual)); return actual
    })
    await assert.rejects(s.run(1, writer)); assert.deepEqual(affected, [s.plan.parts[0].rowCount - 1]); assert(affected[0] > 0)
    await suspended(s, []); assert.deepEqual(await source(f.observer, s), before)
}
async function pausedWindow(f: Input, ghostDb: PrismaClient) {
    const s = await seed(f, ghostDb, 'paused')
    assert.equal((await s.run(1)).state, 'partial')
    const before = await source(f.observer, s), prefix = (await s.read()).receipts
    assert.equal(prefix.length,1); await s.control.pause()
    let dml = 0
    const watched = observe(f.db, async (_tx, sql, issue) => { if (deletes.test(sql)) dml++; return issue() })
    await assert.rejects(s.run(1,watched)); assert.equal(dml,0)
    await suspended(s,prefix); assert.deepEqual(await source(f.observer,s),before)
}
async function lostAck(f: Input, ghostDb: PrismaClient) {
    const s = await seed(f, ghostDb, 'ack'), relay = await dropCommitAck(f.dir), db = f.makeClient(relay.path)
    let dml = 0
    try {
        await db.$connect()
        const writer = observe(db, async (_tx, sql, issue) => {
            const result = await issue()
            if (deletes.test(sql)) { assert.equal(++dml, 1); assert.equal(result, s.plan.parts[0].rowCount); relay.arm() }
            return result
        })
        await assert.rejects(s.run(2, writer), /commit outcome unknown/); relay.assertDropped(); assert.equal(dml, 1)
        const stored = await s.read(); assert.equal(stored.receipts.length, 1)
        assert.deepEqual([stored.receipts[0].ordinal, stored.receipts[0].partSha256, stored.receipts[0].affectedRows],
            [1, s.plan.parts[0].partSha256, s.plan.parts[0].rowCount])
        await suspended(s, stored.receipts)
        const left = await source(f.observer, s)
        assert.deepEqual(left.N.map(n => n.id).sort(), s.N.filter(n => n.messageId.startsWith(s.B[1].id)).map(n => n.id).sort())
        assert.deepEqual([left.B.length,left.M.length,left.E.length], [s.B.length,s.M.length,s.E.length])
    } finally { try { await db.$disconnect() } finally { await relay.close() } }
}

async function contention(f: Input, ghostDb: PrismaClient, holder: PrismaClient, monitor: PrismaClient) {
    const s = await seed(f, ghostDb, 'timeout'), before = await source(f.observer, s), key = s.N[0].id
    const [waiterId, holderId] = await Promise.all([thread(f.db), thread(holder)])
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
    const holding = holder.$transaction(async tx => {
        assert.deepEqual(await tx.$queryRaw`SELECT id FROM NewsletterNotifications FORCE INDEX (PRIMARY) WHERE id=${key} FOR UPDATE`, [{ id: key }])
        entered.resolve(); await finish.promise
    }, { timeout: 30_000 })
    try {
        await Promise.race([entered.promise, holding.then(() => assert.fail('holder ended'))])
        let serverMs = 0, serverWait = 0, errno: unknown
        const writer = observe(f.db, async (tx, sql, issue) => {
            if (!/FOR UPDATE|FOR SHARE|LOCK IN SHARE MODE|^DELETE /i.test(sql) || !sql.includes('NewsletterNotifications')) return issue()
            const [settings] = await tx.$queryRaw<{ n: bigint }[]>`SELECT @@SESSION.innodb_lock_wait_timeout AS n`
            const start = performance.now()
            try { return await issue() } catch (error) {
                const e = error as { errno?: number; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } }
                errno = e.errno ?? e.meta?.driverAdapterError?.cause?.originalCode ?? e.meta?.code
                serverWait = Number(settings.n); serverMs = performance.now() - start; throw error
            }
        })
        let stopped = false
        const attempt = assert.rejects(s.run(1, writer)).then(() => { stopped = true })
        const outcomes = await Promise.allSettled([attempt, (async () => {
            await waitGraph(monitor, waiterId, holderId, 'NewsletterNotifications', 'PRIMARY', key)
            await sleep(8500) // strictly longer than the entire part budget; no shortening by the fixture
            assert.equal(String(errno), '1205', 'the actual server error must arrive while holder still owns the key')
            assert(stopped, 'executor must stop while the holder is still active')
            assert(serverWait >= 1 && serverWait < 7); assert(serverMs < 8000, 'SQL did not stop inside part budget')
        })().finally(() => finish.resolve())])
        for (const result of outcomes) if (result.status === 'rejected') throw result.reason
        await suspended(s, []); assert.deepEqual(await source(f.observer, s), before)
        console.log(`Executor lock: errno 1205 on target record; server limit ${serverWait}s; statement ${Math.round(serverMs)}ms; holder >8s`)
    } finally { finish.resolve(); await holding }
}

// Stage the DDL only after the actual part owns its header and pending row. Observe
// all three physical sessions on one table; a 1205 alone could be a row timeout.
async function metadataContention(f: Input, ghostDb: PrismaClient, holder: PrismaClient, ddl: PrismaClient, monitor: PrismaClient) {
    const s = await seed(f, ghostDb, 'mdl-timeout'), before = await source(f.observer,s), marker = sha(s.batchId)
    const locked: number[] = []
    let waits = 0, deletesOrReceipts = 0, elapsed = Infinity, queuedAt = Infinity, errno: unknown
    let alter: Promise<PromiseSettledResult<number>[]> | undefined, attempt: Promise<void> | undefined
    try {
        await holder.$transaction(async hold => {
            await hold.$queryRaw`SELECT id FROM SystemMails LIMIT 1` // transaction-duration shared MDL
            const [holding, altering] = await Promise.all([thread(hold), thread(ddl)])
            async function queue(waiter?: bigint) {
                const until = performance.now() + 2000
                do {
                    const locks = await monitor.$queryRaw<{ owner: bigint; kind: string; status: string }[]>`SELECT /*+ MAX_EXECUTION_TIME(500) */
                        OWNER_THREAD_ID AS owner, LOCK_TYPE AS kind, LOCK_STATUS AS status FROM performance_schema.metadata_locks
                        WHERE OBJECT_TYPE='TABLE' AND OBJECT_SCHEMA=DATABASE() AND OBJECT_NAME='SystemMails'`
                    const has = (id: bigint, status: string, kinds: string[]) => locks.some(l => l.owner === id && l.status === status && kinds.includes(l.kind))
                    if (has(holding,'GRANTED',['SHARED_READ']) && has(altering,'PENDING',['EXCLUSIVE']) &&
                        (!waiter || has(waiter,'PENDING',['SHARED_READ','SHARED']))) return
                    await sleep(10)
                } while (performance.now() < until)
                assert.fail('expected SystemMails MDL queue not observed')
            }
            const watched = observe(f.db, async (tx, sql, issue, partBudget) => {
                if (deletes.test(sql) || sql.includes("SET status = 'committed'")) deletesOrReceipts++
                if (partBudget && sql.includes('FROM NewsletterRetentionLargeJournal') && sql.endsWith('FOR UPDATE')) {
                    const rows = await issue() as { ordinal: number }[]; locked.push(...rows.map(r => r.ordinal)); return rows
                }
                if (!partBudget || !sql.includes('SystemMails') || !sql.endsWith('LIMIT 0')) return issue()
                assert.deepEqual(locked,[0,1]); assert.equal(waits++,0)
                const waiter = await thread(tx); assert.equal(new Set([waiter,holding,altering]).size,3)
                const [limits] = await tx.$queryRaw<{ mdl: bigint; rowSec: bigint }[]>`SELECT @@SESSION.lock_wait_timeout AS mdl, @@SESSION.innodb_lock_wait_timeout AS rowSec`
                assert.deepEqual([Number(limits.mdl),Number(limits.rowSec)], [1,1])
                // A server lock timeout rolls back the statement, not necessarily the
                // transaction. This real marker must disappear with framework rollback.
                assert.equal(await tx.$executeRaw`INSERT INTO FixtureSealProbe (id) VALUES (${marker})`,1)
                alter = Promise.allSettled([ddl.$executeRaw`ALTER TABLE SystemMails COMMENT = 'fixture metadata timeout'`])
                await queue(); queuedAt = performance.now()
                const [statement, graph] = await Promise.allSettled([issue().finally(() => { elapsed = performance.now()-queuedAt }), queue(waiter)])
                assert.equal(graph.status,'fulfilled'); assert.equal(statement.status,'rejected')
                const e = statement.reason
                errno = e.errno ?? e.meta?.driverAdapterError?.cause?.originalCode ?? e.meta?.code
                throw e
            })
            attempt = assert.rejects(s.run(1,watched), /PAUSE verified; suspended;/)
            // Even a regression to the server's default MDL wait must release this
            // test's holder. Never use releasing it as the reason the executor stopped.
            await Promise.race([attempt, sleep(16_000, undefined, {ref:false}).then(() => assert.fail('executor did not stop with DDL pending'))])
            assert.equal(waits,1); assert.equal(String(errno),'1205'); assert(elapsed < 8000 && performance.now()-queuedAt < 8000)
            assert.equal(deletesOrReceipts,0); await suspended(s,[])
            await f.observer.$transaction(async tx => {
                assert.deepEqual(await tx.$queryRaw`SELECT ordinal FROM NewsletterRetentionLargeJournal WHERE planSha256=CONVERT(${s.plan.planSha256} USING ascii) COLLATE ascii_bin
                    AND ordinal IN (0,1) ORDER BY ordinal FOR UPDATE NOWAIT`, [{ordinal:0},{ordinal:1}])
                assert.deepEqual(await tx.$queryRaw`SELECT id FROM FixtureSealProbe WHERE id=${marker} FOR UPDATE NOWAIT`, [])
            })
            await sleep(Math.max(0,8500-(performance.now()-queuedAt))); await queue()
        }, { timeout:30_000 })
    } finally {
        if (alter) assert.equal((await alter)[0].status,'fulfilled', 'queued ALTER must complete after holder release')
        if (attempt) await attempt
    }
    assert.deepEqual(await source(f.observer,s),before)
    console.log(`Executor MDL: 1205 after ${Math.round(elapsed)}ms; rollback and header release with ALTER pending >8s`)
}

async function duplicate(f: Input, ghostDb: PrismaClient, contender: PrismaClient, monitor: PrismaClient, independentReader: PrismaClient) {
    const s = await seed(f, ghostDb, 'duplicate'), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const [first, second] = await Promise.all([thread(f.db), thread(contender)])
    let firstDml = 0, otherDml = 0
    const holder = observe(f.db, async (_tx, sql, issue) => {
        const n = await issue()
        if (deletes.test(sql)) { firstDml++; assert.equal(n,s.plan.parts[0].rowCount); entered.resolve(); await release.promise }
        return n
    })
    const other = observe(contender, async (_tx, sql, issue) => { if (deletes.test(sql)) otherDml++; return issue() })
    const a = s.run(1, holder)
    await Promise.race([entered.promise, a.then(() => assert.fail('missing first DELETE'))])
    const attempts = Promise.allSettled([a,s.run(1, other, independentReader)])
    try { await waitGraph(monitor, second, first, 'NewsletterRetentionLargeJournal', 'PRIMARY', s.plan.planSha256, 0) }
    finally { release.resolve(); await attempts }
    const [,loser] = await attempts
    assert.equal(loser.status,'rejected'); assert.equal(firstDml,1); assert.equal(otherDml,0)
    const stored = await s.read(); assert.equal(stored.receipts.length,1); assert.equal(stored.receipts[0].partSha256,s.plan.parts[0].partSha256)
    assert.deepEqual((await source(f.observer,s)).N.map(n => n.id).sort(), s.N.filter(n => n.messageId.startsWith(s.B[1].id)).map(n => n.id).sort())
}

async function arrival(f: Input, ghostDb: PrismaClient, ingest: PrismaClient) {
    const s = await seed(f, ghostDb, 'arrival'), b = s.B.at(-1)!, n = s.N.at(-1)!
    const other = { ...b, id: 'outside-parent', batchId: 'outside', contents, fromEmail }
    const m = { ...s.M[0], id: 'outside-message', messageId: 'outside-ses', newsletterBatchId: other.id, toEmail: fromEmail, formatedContents }
    await ingest.newsletterBatch.create({ data: other }); await ingest.newsletterMessages.create({ data: m })
    const unrelated = { ...n, id: 'outside-event', notificationId: 'outside-sns', messageId: m.messageId, rawEvent }
    const related = { ...n, id: s.batchId + '-concurrent-event', notificationId: s.batchId + '-concurrent-sns', rawEvent }
    let interleaved = 0
    const watched = observe(f.db, async (_tx, sql, issue) => {
        const result = await issue()
        if (deletes.test(sql)) {
            assert.equal(interleaved++,0); assert.equal(result,s.plan.parts[0].rowCount)
            await ingest.$transaction(async tx => {
                // No coordination flag in the writers. Same tenant/other campaign
                // and same campaign/other parent can still ingest while DELETE is held.
                await tx.newsletterBatch.create({ data: { ...other, id:'outside-new-parent' } })
                await tx.newsletterNotifications.create({ data: unrelated }); await tx.newsletterNotifications.create({ data: related })
            }, { timeout: 3000 })
            assert.equal(await f.observer.newsletterNotifications.count({ where: { id: { in: [related.id,unrelated.id,s.N[0].id] } } }),3)
        }
        return result
    })
    await assert.rejects(s.run(2, watched)); assert.equal(interleaved,1)
    const after = await s.read(); assert.equal(after.receipts.length,1); await suspended(s,after.receipts)
    assert.deepEqual(await ingest.newsletterNotifications.findUnique({ where: { id: unrelated.id } }), unrelated)
    assert.deepEqual(await ingest.newsletterNotifications.findUnique({ where: { id: related.id } }), related)
    assert.equal(await ingest.newsletterBatch.count({ where: { id:'outside-new-parent' } }),1)
    assert.equal(await ingest.newsletterNotifications.count({ where: { id: s.N[0].id } }),0)
}

async function finalGhost(f: Input, ghostDb: PrismaClient) {
    const s = await seed(f, ghostDb, 'final-ghost'), last = s.plan.parts.length
    let dml = 0, changed = 0
    const watched = observe(f.db, async (_tx, sql, issue) => {
        const result = await issue()
        if (deletes.test(sql) && ++dml === last) {
            assert.equal(result,1); assert.match(sql,/FROM NewsletterBatch\b/i)
            // Same totals, but a different recipient AFTER the final DELETE. Only
            // a new Ghost collection can distinguish this from a clean closure.
            changed = await ghostDb.$executeRaw`UPDATE FixtureGhostRecipients SET digest=${sha('final replacement')}
                WHERE batchId=${s.batchId} AND digest=${sha(s.M[0].id+'@example.invalid')}`
        }
        return result
    })
    await assert.rejects(s.run(last,watched)); assert.equal(changed,1); assert.equal(dml,last)
    const stopped = await s.read(); await suspended(s,stopped.receipts)
    assert.deepEqual(stopped.receipts.map(p => [p.partSha256,p.affectedRows]),s.plan.parts.map(p => [p.partSha256,p.rowCount]))
    assert.deepEqual(await source(f.observer,s),{ B:[],M:[],E:[],N:[],O:[] })
    const final = JSON.parse(await readFile(s.files.at(-1)!,'utf8'))
    assert.deepEqual(final.totals,s.ghost.pins.expected); assert.notEqual(ghostStateSha256(s.ghost.pins,final),s.scope.ghostStateSha256)
}
async function fullCampaign(f: Input, ghostDb: PrismaClient) {
    const s = await seed(f, ghostDb, 'scale', true), { plan, expected } = s
    const children = expected.M + expected.E + expected.N
    assert(expected.B >= 12 && expected.B <= 19 && children >= 30000 && children <= 60000)
    const largest = Math.max(...JSON.parse(plan.headerJson).parents.map((p: {counts: typeof expected}) => p.counts.M+p.counts.E+p.counts.N))
    assert(largest > children / 2, 'one parent must dominate the selection')
    const dml: number[] = []
    const hook: Hook = async (_tx, sql, issue) => {
        const result = await issue()
        if (deletes.test(sql)) { assert.equal(result,plan.parts[dml.length].rowCount); dml.push(Number(result)) }
        return result
    }
    // Check the actual, single-connection clients used on EVERY window. No fixture
    // setup rights on either execution lane, not even table-level SELECT on SystemMails.
    const executionSessions = new Set<string>()
    const restrictedRun = async (window: number) => {
        const writer = f.restricted.client(), reader = f.restricted.client()
        try {
            for (const db of [writer,reader]) {
                await assertFixture({ ...f, user:f.restricted.user }, { db, database:f.database })
                const [lane] = await db.$queryRaw<{ id: bigint; c: string }[]>`SELECT CONNECTION_ID() AS id, @@collation_connection AS c`
                assert.equal(lane.c,f.collation); assert(!executionSessions.has(String(lane.id))); executionSessions.add(String(lane.id))
                const grants = await db.$queryRaw<Record<string,string>[]>`SHOW GRANTS`
                assertExactCiGrants(grants.map(row => Object.values(row)[0]), `${f.restricted.user}@localhost`, f.database)
            }
            return await s.run(window, observe(writer,hook), reader)
        } finally { await Promise.all([writer.$disconnect(),reader.$disconnect()]) }
    }
    // A verified, bounded partial from one writer; a different physical writer
    // in the following window. The fixture never invokes a receipt writer itself.
    const start = performance.now()
    assert.equal((await restrictedRun(1)).state,'partial')
    const partial = await s.read(); assert.equal(partial.state,'open'); assert.equal(partial.finalEvidence,null)
    assert.equal(partial.receipts.length,1); assert.equal(partial.nextOrdinal,2)
    const afterOne = await source(f.observer,s), removed = new Set<string>((JSON.parse(plan.parts[0].bodyJson).rows as string[][]).map(([id]) => id))
    assert.deepEqual(afterOne.N.map(n => n.id).sort(),s.N.map(n => n.id).filter(id => !removed.has(id)).sort())
    assert.deepEqual([afterOne.B.length,afterOne.M.length,afterOne.E.length],[expected.B,expected.M,expected.E])
    const callsBeforeResume = s.files.length
    let count = 1
    while (count < plan.parts.length) {
        const window = Math.min(16,plan.parts.length-count), result = await restrictedRun(window)
        count += window; assert.equal(dml.length,count)
        assert.deepEqual(result, { state: count === plan.parts.length ? 'closed' : 'partial', committedThisRun: window, committedParts: count })
    }
    const closed = await s.read(), evidence = closed.finalEvidence; assert(evidence)
    assert.equal(closed.state,'closed'); assert.equal(closed.nextOrdinal,null); assert.deepEqual(closed.receipts.slice(0,1),partial.receipts)
    assert.deepEqual(closed.receipts.map(p => [p.ordinal,p.partSha256,p.affectedRows]),plan.parts.map(p => [p.ordinal,p.partSha256,p.rowCount]))
    assert.equal(dml.reduce((a,b) => a+b,0),children+expected.B)
    assert.deepEqual(await source(f.observer,s),{ B:[],M:[],E:[],N:[],O:[] })
    assert.equal(await s.control.isPaused(),false); assert(s.files.length > callsBeforeResume)
    const bytes = await readFile(s.files.at(-1)!), file = JSON.parse(bytes.toString())
    assert.equal(evidence.ghostFileSha256,sha(bytes)); assert.notEqual(sha(bytes),sha(await readFile(s.files[0])))
    assert.equal(evidence.ghostReadAtUtc,file.readAtUtc); assert(evidence.proxyReadAtUtc < evidence.ghostReadAtUtc)
    assert.equal(evidence.ghostStateSha256,ghostStateSha256(s.ghost.pins,file)); assert.equal(evidence.ghostStateSha256,s.scope.ghostStateSha256)
    assert.equal(evidence.receiptSha256,sha(JSON.stringify(closed.receipts)))
    // A terminal replay is read-only: prove the result via public API as well as
    // immutable receipt/evidence readback, not merely an unchanged row count.
    assert.deepEqual(await restrictedRun(1), { state:'closed', committedThisRun:0, committedParts:count })
    assert.equal(dml.length,count); assert.deepEqual(await s.read(),closed)
    console.log(`Executor scale (both lanes on exact grants): ${expected.B} parents, ${children} children, largest parent ${largest} children, ${count} exact receipts; ${Math.round(performance.now()-start)} ms`)
}

const required = [...adverse, 'target-lock', 'rollback', 'paused-window', 'ack-loss', 'server-timeout', 'metadata-timeout', 'duplicate', 'concurrent-ingest', 'final-ghost', 'skew-close-resume']
export async function exerciseLargeExecutor(f: Input) {
    const ghostDb = f.ghostTarget.db
    assert.notEqual(f.ghostTarget.database,f.database)
    const [contender, monitor, independentReader] = [f.makeClient(), f.makeClient(), f.makeClient()]
    const done: string[] = []
    const run = async (name: string, test: () => Promise<void>) => {
        try { await test() } catch (e) { console.error(`FAIL executor case: ${name} (${f.collation})`); throw e }
        done.push(name); console.log(`PASS executor case: ${name} (${f.collation})`)
    }
    try {
        const clients = [f.db,f.observer,ghostDb,contender,monitor,independentReader]
        for (const db of clients) {
            await assertFixture(f,{ db, database: db === ghostDb ? f.ghostTarget.database : f.database })
            assert.deepEqual(await db.$queryRaw`SELECT @@collation_connection AS c`, [{ c:f.collation }])
        }
        assert.equal(new Set(await Promise.all(clients.map(thread))).size,clients.length)
        await ghostDb.$executeRaw`CREATE TABLE FixtureGhostRecipients (batchId VARCHAR(100) NOT NULL, digest CHAR(64) NOT NULL,
            deliveredAt CHAR(24), failedAt CHAR(24), openedAt CHAR(24), PRIMARY KEY(batchId,digest)) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
        for (const name of adverse) await run(name, () => drift(f,ghostDb,name))
        await run('target-lock', () => targetLock(f,ghostDb))
        await run('rollback', () => rollback(f,ghostDb))
        await run('paused-window', () => pausedWindow(f,ghostDb))
        await run('ack-loss', () => lostAck(f,ghostDb))
        await run('server-timeout', () => contention(f,ghostDb,contender,monitor))
        await run('metadata-timeout', () => metadataContention(f,ghostDb,contender,independentReader,monitor))
        await run('duplicate', () => duplicate(f,ghostDb,contender,monitor,independentReader))
        await run('concurrent-ingest', () => arrival(f,ghostDb,contender))
        await run('final-ghost', () => finalGhost(f,ghostDb))
        await run('skew-close-resume', () => fullCampaign(f,ghostDb))
        assert.deepEqual(done,required); assert.equal(new Set(done).size,required.length)
        console.log(`EXECUTOR_SUITE_PASS ${f.collation} ${done.length}/${required.length}`)
    } finally { await Promise.all([contender,monitor,independentReader].map(db => db.$disconnect())) }
}
