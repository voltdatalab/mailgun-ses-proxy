/** Import-only: real executor against the disposable socket, never an ambient client.
 * Each adverse case gets its own seal, so failures aren't “fixed” by reopening it. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { Prisma, type PrismaClient } from '../../lib/generated/index.js'
import { executeLargePlan, partReadbackComplete } from '../../service/newsletter-retention-large-executor.js'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { closeBudgetMs, partBudgetMs, persistLargePlan, readLargeJournal } from '../../service/newsletter-retention-large-journal.js'
import { MAX_LARGE_CHILDREN, sealAttestedPlan, type LargePlanRows } from '../../service/newsletter-retention-large-plan.js'
import { loadLargeCampaignPlan } from '../../service/newsletter-retention-large-snapshot.js'
import { assertFixture, type Fixture, type Target } from './large-mysql84-fixture.js'
import { assertExactCiGrants } from './single-campaign-ci-grants.js'
import { deadlockMessageDelete } from './large-message-deadlock-mysql84.js'
import { dropCommitAck } from './mysql84/commit-ack.js'

export type ExecutorFixture = Fixture & Target & { observer: PrismaClient; ghostTarget: Target; makeClient: (path?: string) => PrismaClient; collation: string
    restricted: { user: string; client: () => PrismaClient } }
type Input = ExecutorFixture
type Tx = Prisma.TransactionClient
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const created = new Date('2020-03-20T12:00:00.321Z'), cutoffUtc = '2021-01-01T00:00:00.000Z'
const fromEmail = 'sender@example.invalid', contents = '{}', formatedContents = '{}', rawEvent = '{}'
async function insert<T>(rows: T[], write: (data: T[]) => PromiseLike<{ count: number }>) {
    for (let i = 0; i < rows.length; i += 500) {
        const data = rows.slice(i, i + 500); assert.equal((await write(data)).count, data.length)
    }
}
// true retains the original skew benchmark (also used by the DB-free oracle).
type ScaleSeed = boolean | 'sole'
export function executorSeedRows(batchId: string, full: ScaleSeed, longPrefix = false, pilotEvents?: readonly number[]) {
    const B: LargePlanRows['B'][number][] = [], M: LargePlanRows['M'][number][] = [], E: typeof M = []
    const N: (LargePlanRows['N'][number] & { type: string })[] = []
    const siteId = pilotEvents ? `site-${batchId}` : 'executor-site', address = (id: string) => id + '@example.invalid'
    const recipients: { digest: string; deliveredAt: string | null; failedAt: string | null; openedAt: string | null }[] = []
    const groups = pilotEvents?.length ?? (full === 'sole' ? 1 : full ? 13 : 2)
    for (let p = 0; p < groups; p++) {
        const id = `${batchId}-p${String(p).padStart(2, '0')}`
        // Both full shapes contain messages, an error per parent and repeated
        // notifications linked to actual sends. Only the sole shape has all 60k under one FK.
        const sends = full === 'sole' ? 10000 : full ? (p === 0 ? 6000 : 400) : 2
        const events = pilotEvents?.[p] ?? (full === 'sole' ? 49999 : full ? (p === 0 ? 29999 : 1599) : longPrefix && p === 0 ? 4001 : 3)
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
const eventBytes = 5120
export function scaleEvent(n: { messageId: string; notificationId: string; type: string }) {
    const envelope = { eventType:n.type, notificationId:n.notificationId, mail:{ messageId:n.messageId,
        timestamp:created.toISOString(), headers:[{ name:'Subject', value:'Boletim – 東京' }, { name:'X-Fixture', value:'' }] } }
    const pad = eventBytes - Buffer.byteLength(JSON.stringify(envelope))
    // Fixed byte length, but distinct, valid event JSON for each message/delivery.
    envelope.mail.headers[1].value = n.notificationId.repeat(Math.ceil(pad / n.notificationId.length)).slice(0,pad)
    return JSON.stringify(envelope)
}
async function seed(f: Input, ghostDb: PrismaClient, name: string, full: ScaleSeed = false, longPrefix = false, pilotEvents?: readonly number[]) {
    const batchId = `exec-${name}`, { B, M, E, N, recipients, siteId, address } = executorSeedRows(batchId, full, longPrefix, pilotEvents)
    const { db: writer, observer: reader } = f
    await insert(B, data => writer.newsletterBatch.createMany({ data: data.map(r => ({ ...r, fromEmail, contents })) }))
    await insert(M, data => writer.newsletterMessages.createMany({ data: data.map(r => ({ ...r, toEmail: address(r.id), formatedContents })) }))
    await insert(E, data => writer.newsletterErrors.createMany({ data: data.map(r => ({ ...r, toEmail: address(r.id), formatedContents, error: '{}' })) }))
    if (full) {
        // Bound ASCII hex over all three connection charsets; store actual utf8mb4 TEXT,
        // not hex, JSON escapes, or characters lost to the latin1 connection.
        await insert(N, async data => ({ count:await writer.$executeRaw`INSERT INTO NewsletterNotifications
            (id, messageId, notificationId, type, created, timestamp, rawEvent) VALUES ${Prisma.join(data.map(n =>
                Prisma.sql`(${n.id},${n.messageId},${n.notificationId},${n.type},${n.created},${n.timestamp},CONVERT(UNHEX(${Buffer.from(scaleEvent(n)).toString('hex')}) USING utf8mb4))`))}` }))
        const stored = await reader.$queryRaw<{ parentId:string; num:bigint; lo:bigint; hi:bigint; bytes:unknown }[]>`
            SELECT b.id AS parentId, COUNT(*) AS num, MIN(OCTET_LENGTH(n.rawEvent)) AS lo,
                MAX(OCTET_LENGTH(n.rawEvent)) AS hi, SUM(OCTET_LENGTH(n.rawEvent)) AS bytes
            FROM NewsletterBatch b JOIN NewsletterMessages m ON m.newsletterBatchId=b.id
            JOIN NewsletterNotifications n ON n.messageId=m.messageId WHERE b.siteId=${siteId} AND b.batchId=${batchId}
            GROUP BY b.id ORDER BY b.id`
        assert.equal(stored.length,B.length)
        for (const [i,row] of stored.entries()) {
            const num: number = full === 'sole' ? 49999 : i === 0 ? 29999 : 1599
            assert.deepEqual([row.parentId,Number(row.num),Number(row.lo),Number(row.hi),Number(row.bytes)],
                [B[i].id,num,eventBytes,eventBytes,num*eventBytes])
        }
        assert.deepEqual(await reader.$queryRaw`SELECT SHA2(rawEvent,256) AS digest FROM NewsletterNotifications WHERE id=${N[0].id}`,
            [{ digest:sha(scaleEvent(N[0])) }])
        console.log(`EXECUTOR_SCALE_STORED ${f.collation} parents=${stored.length} notifications=${N.length} minBytes=${eventBytes} maxBytes=${eventBytes} totalBytes=${stored.reduce((sum,row) => sum+Number(row.bytes),0)}`)
    } else await insert(N, data => writer.newsletterNotifications.createMany({ data: data.map(r => ({ ...r, rawEvent })) }))
    await insert(recipients, async data => ({ count: await ghostDb.$executeRaw`INSERT INTO FixtureGhostRecipients
        (batchId,digest,deliveredAt,failedAt,openedAt) VALUES ${Prisma.join(data.map(r => Prisma.sql`(${batchId},${r.digest},${r.deliveredAt},${r.failedAt},${r.openedAt})`))}` }))
    const campaignSha256 = sha(batchId)
    const manifestFile = pilotEvents ? join(f.dir,`${name}-manifest.json`) : undefined
    if (manifestFile) await writeFile(manifestFile,JSON.stringify({ version:1,siteId,databaseName:f.database,serverUuid:f.uuid,
        createdAtUtc:new Date(Date.parse(cutoffUtc)+90*86400000).toISOString(),cutoffUtc,skips:[],
        campaigns:[{campaignSha256,counts:{batches:B.length,messages:M.length,errors:E.length,notifications:N.length},ghost:totalsOf(recipients)}] })+'\n',{flag:'wx',mode:0o600})
    const manifestSha256 = manifestFile ? sha(await readFile(manifestFile)) : sha(batchId + '/approved manifest')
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
        ghostStateSha256: ghostStateSha256(pins, { recipients, totals: pins.expected }), expected, partSize: pilotEvents ? 100 as const : 500 as const }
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
    return { plan, expected, scope, run, read, control, ghost, files, batchId, B, M, E, N, manifestFile }
}
// Same real two-schema snapshot + independently derived v2 seal as the executor
// suite. Only change the fixture cardinality and the sealed pilot part size.
export function seedPilot(f: ExecutorFixture, name: string, events: readonly number[]) {
    return seed(f, f.ghostTarget.db, `pilot-${name}`, false, false, events)
}
type Seed = Awaited<ReturnType<typeof seed>>
// Scoped fixture IDs and their replacements use this prefix; outside sentinels do not.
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
// The fixture can interleave independent commits before BEGIN or during real SQL.
type TxOptions = Parameters<PrismaClient['$transaction']>[1]
type ObservedBudget = 'part' | 'close' | 'other'
function observedBudget(opts: TxOptions): ObservedBudget {
    if (opts?.isolationLevel !== 'RepeatableRead' || opts.maxWait !== 1_000) return 'other'
    if (opts.timeout === partBudgetMs) return 'part'
    return opts.timeout === closeBudgetMs ? 'close' : 'other'
}
type Hook = (tx: Tx, sql: string, issue: () => Promise<unknown>, budget: ObservedBudget) => Promise<unknown>
export function observe(db: PrismaClient, hook: Hook, beforeBegin?: (budget: ObservedBudget) => Promise<void>): PrismaClient {
    return new Proxy(db, { get(root, key) {
        if (key !== '$transaction') {
            const method = Reflect.get(root, key); return typeof method === 'function' ? method.bind(root) : method
        }
        const transaction = (work: (tx: Tx) => Promise<unknown>, opts: TxOptions) => root.$transaction(tx => work(new Proxy(tx, {
            get(target, prop) {
                const method = Reflect.get(target, prop)
                if (!['$executeRaw','$queryRaw','$executeRawUnsafe','$queryRawUnsafe'].includes(String(prop))) return method
                return (...args: unknown[]) => {
                    const arg = args[0] as string | string[] | { sql: string }
                    const sql = (typeof arg === 'string' ? arg : Array.isArray(arg) ? Prisma.sql(arg, ...args.slice(1) as never[]).sql : arg.sql).replace(/`/g, '').replace(/\s+/g,' ').trim()
                    const budget = observedBudget(opts)
                    if (deletes.test(sql)) assert.equal(budget, 'part', 'application DELETE outside bounded RR part transaction')
                    if (sql.includes("SET status = 'closed'")) assert.equal(budget, 'close', 'close CAS outside bounded RR close transaction')
                    return hook(tx, sql, () => Reflect.apply(method, tx, args), budget)
                }
            }
        })), opts)
        return beforeBegin ? async (...args: Parameters<typeof transaction>) => { await beforeBegin(observedBudget(args[1])); return transaction(...args) } : transaction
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
    const before = await change() // independent global proof at resume must refuse before a part writer
    let attempted = 0
    const watched = observe(f.db, async (_tx, sql, issue) => {
        if (deletes.test(sql)) attempted++
        return issue()
    })
    await assert.rejects(s.run(1, watched)); await suspended(s, prior.receipts)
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
            // After the writer's current-parent membership proof and owner locks, BEFORE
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
async function messageDeadlock(f: Input, ghostDb: PrismaClient, ingest: PrismaClient, monitor: PrismaClient) {
    const s = await seed(f, ghostDb, 'm-deadlock')
    assert.equal((await s.run(2)).state, 'partial') // N and E of first parent committed
    const prior = await s.read(), body = JSON.parse(s.plan.parts[2].bodyJson)
    assert.equal(body.table, 'M'); assert.equal(prior.nextOrdinal,3)
    const mid = String(body.rows[0][1]), id = `${s.batchId}-concurrent-sns`
    const event = { id, messageId:mid, notificationId:id, type:'opened', rawEvent, timestamp:created, created }
    let deletesAttempted = 0, rolledBack = false, fixtureError: unknown
    const watched = observe(f.db, async (tx, sql, issue) => {
        if (!deletes.test(sql)) return issue()
        assert.equal(++deletesAttempted,1); assert.match(sql,/NewsletterMessages/)
        const victim = await deadlockMessageDelete(tx,issue,ingest,monitor,event,sha(id)).catch(error => { fixtureError = error; throw error })
        assert.equal(victim.errno,'1213'); assert.deepEqual(victim.ownProbeAtError,[]); rolledBack = true
        throw victim.reason
    })
    const before = await source(f.observer,s)
    await assert.rejects(s.run(1,watched)); if (fixtureError) throw fixtureError
    assert(rolledBack); assert.equal(deletesAttempted,1)
    await suspended(s,prior.receipts)
    const after = await source(f.observer,s); assert.deepEqual(after.N.find(n => n.id === id),event)
    assert.deepEqual({ ...after, N:after.N.filter(n => n.id !== id) },before)
    assert.deepEqual(await monitor.$queryRaw`SELECT id FROM FixtureSealProbe WHERE id=${sha(id)}`,[])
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
        const locking = Promise.withResolvers<void>()
        const writer = observe(f.db, async (tx, sql, issue) => {
            if (!/FOR UPDATE|FOR SHARE|LOCK IN SHARE MODE|^DELETE /i.test(sql) || !sql.includes('NewsletterNotifications')) return issue()
            const [settings] = await tx.$queryRaw<{ n: bigint }[]>`SELECT @@SESSION.innodb_lock_wait_timeout AS n`
            const start = performance.now()
            locking.resolve()
            try { return await issue() } catch (error) {
                const e = error as { errno?: number; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } }
                errno = e.errno ?? e.meta?.driverAdapterError?.cause?.originalCode ?? e.meta?.code
                serverWait = Number(settings.n); serverMs = performance.now() - start; throw error
            }
        })
        let stopped = false
        const attempt = assert.rejects(s.run(1, writer)).then(() => { stopped = true })
        const outcomes = await Promise.allSettled([attempt, (async () => {
            await Promise.race([locking.promise, attempt.then(() => assert.fail('missing target lock attempt'))])
            await waitGraph(monitor, waiterId, holderId, 'NewsletterNotifications', 'PRIMARY', key)
            await sleep(8500) // strictly longer than the entire part budget; no shortening by the fixture
            assert.equal(String(errno), '1205', 'the actual server error must arrive while holder still owns the key')
            assert(stopped, 'executor must stop while the holder is still active')
            assert.equal(serverWait,1); assert(serverMs < partBudgetMs, 'SQL did not stop inside part budget')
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
            const watched = observe(f.db, async (tx, sql, issue, budget) => {
                if (deletes.test(sql) || sql.includes("SET status = 'committed'")) deletesOrReceipts++
                if (budget === 'part' && sql.includes('FROM NewsletterRetentionLargeJournal') && sql.endsWith('FOR UPDATE')) {
                    const rows = await issue() as { ordinal: number }[]; locked.push(...rows.map(r => r.ordinal)); return rows
                }
                if (budget !== 'part' || !sql.includes('SystemMails') || !sql.endsWith('LIMIT 0')) return issue()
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
        if (deletes.test(sql)) { assert.equal(n,s.plan.parts[0].rowCount); firstDml++; entered.resolve(); await release.promise }
        return n
    })
    // Let the contender finish its preflight/Ghost work before starting the
    // holder's 7s part. Start sampling only at the actual competing lock SQL.
    const ready = Promise.withResolvers<void>(), locking = Promise.withResolvers<void>()
    const other = observe(contender, async (_tx, sql, issue, budget) => {
        if (budget === 'part' && sql.includes('FROM NewsletterRetentionLargeJournal') && sql.endsWith('FOR UPDATE')) locking.resolve()
        if (deletes.test(sql)) otherDml++
        return issue()
    }, async budget => { if (budget === 'part') { ready.resolve(); await entered.promise } })
    const b = s.run(1, other, independentReader)
    const bEnded = b.then(() => assert.fail('contender ended before the header wait'))
    await Promise.race([ready.promise,bEnded])
    const a = s.run(1, holder)
    const attempts = Promise.allSettled([a,b])
    try {
        const aEnded = a.then(() => assert.fail('holder ended before the header wait'))
        await Promise.race([locking.promise,aEnded,bEnded])
        await Promise.race([waitGraph(monitor, second, first, 'NewsletterRetentionLargeJournal', 'PRIMARY', s.plan.planSha256, 0),aEnded,bEnded])
        release.resolve()
    } catch (error) {
        if (firstDml) release.reject(error)
        else entered.reject(error) // contender never began its transaction
        throw error
    } finally { await attempts }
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
            if (interleaved++ > 0) return result
            assert.equal(result,s.plan.parts[0].rowCount)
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
    await assert.rejects(s.run(2, watched)); assert.equal(interleaved,2)
    const after = await s.read(); assert.deepEqual(after.receipts.map(r => [r.ordinal,r.partSha256,r.affectedRows]),
        s.plan.parts.slice(0,2).map(p => [p.ordinal,p.partSha256,p.rowCount])); await suspended(s,after.receipts)
    assert.deepEqual(await ingest.newsletterNotifications.findUnique({ where: { id: unrelated.id } }), unrelated)
    assert.deepEqual(await ingest.newsletterNotifications.findUnique({ where: { id: related.id } }), related)
    assert.equal(await ingest.newsletterBatch.count({ where: { id:'outside-new-parent' } }),1)
    assert.equal(await ingest.newsletterNotifications.count({ where: { id: s.N[0].id } }),0)
}

// Inject after the clean global proof + Ghost collection, but BEFORE any
// statement on the first part writer. Compare the complete independently read
// source with the sealed prefix; a rejected call alone proves no bound.
const prefixCases = ['current-membership','parent-boundary','eight-part-checkpoint','resumed-eight-part-checkpoint'] as const
async function preWriterArrival(f: Input, ghostDb: PrismaClient, name: typeof prefixCases[number]) {
    const current = name === 'current-membership', resumed = name === 'resumed-eight-part-checkpoint'
    const long = resumed || name === 'eight-part-checkpoint', k = resumed ? 1 : 0
    const s = await seed(f,ghostDb,name,false,long), prefix = k + (current ? 0 : long ? 8 : 4)
    const old = await source(f.observer,s), original = current ? s.N[0] : s.N.at(-1)!
    if (resumed) {
        assert.deepEqual(await s.run(k),{ state:'partial', committedThisRun:k, committedParts:k })
        // k+8 is neither the end of the parent nor the end of the requested window.
        assert.equal(JSON.parse(s.plan.parts[prefix].bodyJson).parentId,s.B[0].id)
    }
    const prior = await s.read(), ghostFiles = s.files.length
    assert.equal(prior.receipts.length,k); assert.equal(prior.nextOrdinal,k+1)
    const id = s.batchId + '-new-event', incoming = { ...original, id, notificationId:id+'-sns', rawEvent }
    let injections = 0, observedCount = 0
    const affected: number[] = []
    const remoteViews: [number, boolean][] = []
    const watched = observe(f.db, async (_tx,sql,issue,budget) => {
        if (!injections && budget === 'part') {
            assert.match(sql,/^SET SESSION innodb_lock_wait_timeout/)
            assert.equal(s.files.length,ghostFiles+1) // fresh Ghost after this invocation's global view
            if (resumed) assert.deepEqual(remoteViews,[[0,false]])
            injections++; assert.deepEqual(await f.observer.newsletterNotifications.create({data:incoming}),incoming)
        }
        const result = await issue()
        if (current && sql.includes('AS keysSha') && sql.includes('JOIN NewsletterNotifications')) {
            const rows = result as { n:bigint }[]; assert.equal(rows.length,1); observedCount = Number(rows[0].n)
        }
        if (deletes.test(sql)) affected.push(Number(result))
        return result
    })
    if (resumed) {
        const reader = f.makeClient()
        try {
            const tid = await thread(reader), hex = (key: string) => Buffer.from(key).toString('hex').toUpperCase()
            const observed = observe(reader,async (_tx,sql,issue) => {
                const rows = await issue()
                if (sql.includes('STRAIGHT_JOIN NewsletterNotifications AS t') && Array.isArray(rows)) {
                    const ids = rows.map(r => r.idHex)
                    if (ids.includes(hex(original.id))) remoteViews.push([affected.length,ids.includes(hex(id))])
                }
                return rows
            })
            await assert.rejects(s.run(s.plan.parts.length,watched,observed), /PAUSE verified; suspended;/)
            assert.deepEqual(remoteViews,[[0,false],[8,true]])
            // This rollback is the failed checkpoint reader, NOT any of the eight committed parts.
            assert.deepEqual(await f.observer.$queryRaw`SELECT STATE AS state FROM performance_schema.events_transactions_history_long
                WHERE THREAD_ID=${tid} AND AUTOCOMMIT='NO' AND STATE='ROLLED BACK'`,[{state:'ROLLED BACK'}])
        } finally { await reader.$disconnect() }
    } else await assert.rejects(s.run(s.plan.parts.length,watched), /PAUSE verified; suspended;/)
    assert.equal(injections,1)
    if (current) assert.equal(observedCount,4)
    const approved = s.plan.parts.slice(0,prefix), stored = await s.read()
    assert.deepEqual(affected,approved.slice(k).map(p => p.rowCount))
    assert.deepEqual(stored.receipts.slice(0,k),prior.receipts)
    assert.equal(stored.stateVersion,prior.stateVersion+1)
    assert.deepEqual(stored.receipts.map(r => [r.ordinal,r.partSha256,r.affectedRows]),approved.map(p => [p.ordinal,p.partSha256,p.rowCount]))
    await suspended(s,stored.receipts)
    const after = await source(f.observer,s)
    assert.deepEqual(after.N.find(n => n.id === id),incoming)
    for (const t of ['B','M','E','N','O'] as const) {
        const gone = new Set<string>()
        for (const p of approved) {
            const b = JSON.parse(p.bodyJson); assert.equal(b.parentId,s.B[0].id)
            if (b.table === t) for (const [key] of b.rows) gone.add(key)
        }
        assert.deepEqual(after[t].filter(r => !(t === 'N' && r.id === id)),old[t].filter(r => !gone.has(r.id)))
    }
}

// Arm on the independent reader's last absence probe. Wait until the writer
// is called, but inject BEFORE delegating its $transaction (not merely before
// a statement). The old reader-only preClose would have missed this arrival.
async function beforeCloseArrival(f: Input, ghostDb: PrismaClient) {
    const s = await seed(f,ghostDb,'before-close'), rawReader = f.makeClient()
    const id = s.batchId+'-orphan', messageId = s.M[0].messageId
    const data = { id,messageId,notificationId:id+'-sns',created,timestamp:created,rawEvent,type:'opened',reason:'fixture' }
    let cleanReads = 0, injections = 0, observed = 0, closeUpdates = 0, openAfter = 0
    type Receipts = Awaited<ReturnType<Seed['read']>>['receipts']
    let prefix: Receipts | undefined, arrival: Awaited<ReturnType<typeof f.observer.newsletterNotificationOrphan.create>> | undefined
    const reader = observe(rawReader,async (_tx,sql,issue) => {
        const rows = await issue()
        if (sql.startsWith('SELECT id FROM SystemMails WHERE messageId IN')) { assert.deepEqual(rows,[]); cleanReads++ }
        return rows
    })
    const writer = observe(f.db,async (_tx,sql,issue,budget) => {
        if (sql.includes("SET status = 'closed'")) closeUpdates++
        if (injections && sql.includes('SET status = ?')) {
            const open = await s.read(); assert.equal(open.state,'open'); assert.equal(open.finalEvidence,null)
            assert.deepEqual(open.receipts,prefix); openAfter++
        }
        const rows = await issue()
        if (sql.startsWith('SELECT id FROM NewsletterNotificationOrphan WHERE messageId IN')) {
            assert.equal(budget,'close'); assert.deepEqual(rows,[{id}]); observed++
        }
        return rows
    },async budget => {
        if (!cleanReads || injections) return
        assert.equal(budget,'close')
        assert.equal(s.files.length,3) // seed, entry, then final Ghost after independent absence
        const open = await s.read(); assert.equal(open.state,'open'); assert.equal(open.finalEvidence,null)
        prefix = open.receipts; assert.deepEqual(prefix.map(r => [r.ordinal,r.partSha256,r.affectedRows]),
            s.plan.parts.map(p => [p.ordinal,p.partSha256,p.rowCount]))
        arrival = await f.observer.newsletterNotificationOrphan.create({data}); injections++
    })
    try { await assert.rejects(s.run(s.plan.parts.length,writer,reader),/PAUSE verified; suspended;/) }
    finally { await rawReader.$disconnect() }
    assert.deepEqual([cleanReads,injections,observed,closeUpdates,openAfter],[1,1,1,0,1]); assert(prefix)
    await suspended(s,prefix)
    const left = await source(f.observer,s); assert.deepEqual([left.B,left.M,left.E,left.N],[[],[],[],[]])
    assert(arrival); assert.deepEqual(left.O,[arrival])
}

async function preCommitCloseArrival(f: Input, ghostDb: PrismaClient) {
    const s = await seed(f,ghostDb,'pre-commit-close'), rawReader = f.makeClient()
    const id = s.batchId+'-orphan', messageId = s.M[0].messageId
    const probe = 'SELECT id FROM NewsletterNotificationOrphan WHERE messageId IN'
    const readerViews: unknown[] = []
    let proxyReadAtUtc: string | undefined, clean: Tx | undefined, closeUpdates = 0
    let open: Awaited<ReturnType<Seed['read']>> | undefined, arrival: Awaited<ReturnType<typeof f.observer.newsletterNotificationOrphan.create>> | undefined
    const reader = observe(rawReader,async (_tx,sql,issue) => {
        const rows = await issue()
        if (sql.startsWith(probe)) readerViews.push(rows)
        if (sql.startsWith('SELECT CONNECTION_ID() AS sessionId, UTC_TIMESTAMP(3) AS nowUtc'))
            proxyReadAtUtc = (rows as { nowUtc:Date }[])[0].nowUtc.toISOString()
        return rows
    })
    const writer = observe(f.db,async (tx,sql,issue,budget) => {
        const rows = await issue()
        if (sql.startsWith(probe)) { assert.equal(budget,'close'); assert.deepEqual(rows,[]); clean = tx }
        if (sql.includes("SET status = 'closed'")) {
            assert.equal(tx,clean); assert.equal(rows,1); assert.equal(++closeUpdates,1)
            // The UPDATE has succeeded in this transaction, but Prisma cannot COMMIT
            // until this callback returns. Ingest commits first; its view is still open.
            arrival = await f.observer.newsletterNotificationOrphan.create({ data:{ id,messageId,notificationId:id+'-sns',
                timestamp:new Date(),rawEvent,type:'opened',reason:'fixture' } })
            open = await s.read(); assert.equal(open.state,'open'); assert.equal(open.finalEvidence,null)
        }
        return rows
    })
    const stopped = { name:'Error', message:'large executor stopped: PAUSE verified; already closed; operator reconciliation required; do not retry' }
    try { await assert.rejects(s.run(s.plan.parts.length,writer,reader),stopped) }
    finally { await rawReader.$disconnect() }
    assert.equal(closeUpdates,1); assert.deepEqual(readerViews,[[],[{id}]]); assert(open && arrival && proxyReadAtUtc)
    const closed = await s.read(), receipts = closed.receipts
    assert.equal(closed.state,'closed'); assert.equal(closed.stateVersion,open.stateVersion+1); assert.equal(closed.nextOrdinal,null)
    assert.deepEqual(receipts,open.receipts); assert.deepEqual(receipts.map(r => [r.ordinal,r.partSha256,r.affectedRows]),
        s.plan.parts.map(p => [p.ordinal,p.partSha256,p.rowCount]))
    assert.equal(s.files.length,3); const bytes = await readFile(s.files[2]), file = JSON.parse(bytes.toString())
    assert.deepEqual(closed.finalEvidence,{ receiptSha256:sha(JSON.stringify(receipts)), proxyReadAtUtc, ghostReadAtUtc:file.readAtUtc,
        ghostFileSha256:sha(bytes), ghostStateSha256:ghostStateSha256(s.ghost.pins,file) })
    const left = { B:[], M:[], E:[], N:[], O:[arrival] }
    assert.deepEqual(await source(f.observer,s),left); assert.equal(await s.control.isPaused(),true)
    let writerBegins = 0, nonReadStatements = 0
    const fresh = observe(f.makeClient(),(_tx,_sql,issue) => issue(),async () => { writerBegins++ })
    const replayReader = f.makeClient()
    try {
        const reads = observe(replayReader,async (_tx,sql,issue) => {
            if (!/^(SELECT |SET SESSION )/.test(sql)) nonReadStatements++
            return issue()
        })
        await assert.rejects(s.run(1,fresh,reads),stopped)
    } finally { await replayReader.$disconnect() }
    assert.deepEqual([writerBegins,nonReadStatements],[0,0]); assert.equal(s.files.length,3); assert.equal(await s.control.isPaused(),true)
    assert.deepEqual(await s.read(),closed); assert.deepEqual(await source(f.observer,s),left)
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
// Durations are never averaged or rounded down for the gate. Index zero is the
// first real part (there is no warm-up); p95 is the nearest-rank observation.
export function timingStats(ms: number[]) {
    assert(ms.length && ms.every(x => Number.isFinite(x) && x > 0))
    const ordered = [...ms].sort((a,b) => a-b)
    return { n:ms.length, firstMs:Math.ceil(ms[0]), p95Ms:Math.ceil(ordered[Math.ceil(ms.length*0.95)-1]), worstMs:Math.ceil(ordered.at(-1)!) }
}
function timedTransactions(db: PrismaClient, completed: number[]): PrismaClient {
    return new Proxy(db, { get(root,key) {
        if (key === '$transaction') return async (fn: (tx: Tx) => Promise<unknown>, opts: Parameters<PrismaClient['$transaction']>[1]) => {
            const start = performance.now()
            const result = await root.$transaction(fn,opts) // includes acquisition, BEGIN and COMMIT acknowledgement
            completed.push(performance.now()-start)
            return result
        }
        const value = Reflect.get(root,key); return typeof value === 'function' ? value.bind(root) : value
    } })
}
// Exercise the admission ceiling plus the one excess row in parentMembership's
// LIMIT. Use the actual 60,001 distinct fixture keys (no extra campaign rows),
// the same statement-local cap and the same binary leaf width and ordering.
async function verifyConcatBound(db: PrismaClient, s: Seed, collation: string) {
    const parent = s.B[0].id
    const [row] = await db.$queryRaw<{ tokens:bigint; bytes:bigint; cap:bigint }[]>`
        SELECT /*+ SET_VAR(group_concat_max_len=2000000) */ COUNT(*) AS tokens, @@session.group_concat_max_len AS cap,
            OCTET_LENGTH(GROUP_CONCAT(UNHEX(SHA2(CONCAT(HEX(k.id), ':', HEX(k.ownerKey)),256))
                ORDER BY BINARY k.id DESC SEPARATOR '')) AS bytes
        FROM (SELECT id, batchId AS ownerKey FROM NewsletterBatch WHERE id=${parent}
            UNION ALL SELECT id, newsletterBatchId FROM NewsletterMessages WHERE newsletterBatchId=${parent}
            UNION ALL SELECT id, newsletterBatchId FROM NewsletterErrors WHERE newsletterBatchId=${parent}
            UNION ALL SELECT n.id, n.messageId FROM NewsletterMessages m JOIN NewsletterNotifications n ON n.messageId=m.messageId
                WHERE m.newsletterBatchId=${parent}) AS k`
    const tokens = MAX_LARGE_CHILDREN + 1, bytes = tokens * 32
    assert.deepEqual([Number(row.tokens),Number(row.bytes),Number(row.cap)],[tokens,bytes,2_000_000]); assert(bytes <= Number(row.cap))
    console.log(`EXECUTOR_SCALE_CONCAT_BOUND ${collation} tokens=${tokens} tokenBytes=32 bytes=${bytes} statementCap=${row.cap}`)
}
async function fullCampaign(f: Input, ghostDb: PrismaClient, sole: boolean) {
    const s = await seed(f, ghostDb, sole ? 'sole' : 'scale', sole ? 'sole' : true), { plan, expected } = s
    const children = expected.M + expected.E + expected.N
    assert.equal(children,60_000); assert.equal(children,MAX_LARGE_CHILDREN); assert.equal(expected.B,sole ? 1 : 13)
    const counts = (JSON.parse(plan.headerJson).parents as {counts: typeof expected}[]).map(p => p.counts)
    const largest = Math.max(...counts.map(c => c.M+c.E+c.N))
    assert.equal(largest,sole ? children : 36_000)
    const fresh = await s.read(); assert.equal(fresh.state,'open'); assert.equal(fresh.nextOrdinal,1)
    assert.deepEqual(fresh.receipts,[]); assert.equal(fresh.finalEvidence,null)
    const dml: number[] = []
    let closeReceipts = 0, maxConcatTokens = 0
    const hook: Hook = async (_tx, sql, issue, budget) => {
        const result = await issue()
        if (sql.includes(' AS keysSha')) {
            // Tie the separate upper-bound probe to the hint actually used by the writer.
            assert(sql.includes('SET_VAR(group_concat_max_len=2000000)')); assert.equal(budget,'part')
            const [{ n }] = result as { n:bigint }[]; maxConcatTokens = Math.max(maxConcatTokens,Number(n))
        }
        if (sql.includes("SET status = 'closed'")) { assert.equal(budget,'close'); assert.equal(result,1); closeReceipts++ }
        if (deletes.test(sql)) { assert.equal(result,plan.parts[dml.length].rowCount); dml.push(Number(result)) }
        return result
    }
    // Check the actual, single-connection clients used on EVERY window. No fixture
    // setup rights on either execution lane, not even table-level SELECT on SystemMails.
    const executionSessions = new Set<string>()
    const partClient: number[] = [], partServer: number[] = [], partRunner: number[] = []
    const close: number[] = [], replay: number[] = [], checkpointWall: number[] = [], localWall: number[] = []
    const checkRestricted = async (db: PrismaClient) => {
        await assertFixture({ ...f, user:f.restricted.user }, { db, database:f.database })
        const [lane] = await db.$queryRaw<{ id: bigint; c: string }[]>`SELECT CONNECTION_ID() AS id, @@collation_connection AS c`
        assert.equal(lane.c,f.collation); assert(!executionSessions.has(String(lane.id))); executionSessions.add(String(lane.id))
        const grants = await db.$queryRaw<Record<string,string>[]>`SHOW GRANTS`
        assertExactCiGrants(grants.map(row => Object.values(row)[0]), `${f.restricted.user}@localhost`, f.database)
    }
    if (sole) {
        const probe = f.restricted.client()
        try { await checkRestricted(probe); await verifyConcatBound(probe,s,f.collation) } finally { await probe.$disconnect() }
    }
    const restrictedRun = async (window: number) => {
        const writer = f.restricted.client(), reader = f.restricted.client()
        try {
            for (const db of [writer,reader]) await checkRestricted(db)
            const tid = await thread(writer), clientMs: number[] = []
            // Split the real runner at *verified* readbacks, never average a window.
            // Charge startup to its first part; Ghost/checkpoints/close and independent
            // terminal receipt verification through runner return to its last part.
            const marks: { ordinal:number; checkpoint:boolean; end:number }[] = []
            const record = (m: unknown) => marks.push({ ...m as { ordinal:number; checkpoint:boolean }, end:performance.now() })
            partReadbackComplete.subscribe(record)
            const start = performance.now()
            let result: Awaited<ReturnType<Seed['run']>>, end: number
            try {
                result = await s.run(window,timedTransactions(observe(writer,hook),clientMs),reader)
                end = performance.now()
            } finally { partReadbackComplete.unsubscribe(record) }
            const runnerMs = end-start
            // The writer is disconnected at this point. Match server COMMITTED events
            // on its unique thread in execution order; history_long survives disconnect.
            // The executor account never gets performance_schema privileges.
            const events = await f.observer.$queryRaw<{ ps: bigint; state: string }[]>`SELECT TIMER_WAIT AS ps, STATE AS state
                FROM performance_schema.events_transactions_history_long WHERE THREAD_ID=${tid} AND AUTOCOMMIT='NO' ORDER BY EVENT_ID`
            const serverMs = events.map(e => { assert.equal(e.state,'COMMITTED'); assert(e.ps > 0); return Number(e.ps)/1e9 })
            const n = result.committedThisRun, txCount = n + Number(result.state === 'closed')
            assert.equal(serverMs.length,txCount); assert.equal(clientMs.length,txCount); assert.equal(marks.length,n)
            for (const [i,m] of marks.entries()) {
                assert.equal(m.ordinal,partRunner.length+1)
                const ms = (i === n-1 ? end : m.end) - (i ? marks[i-1].end : start)
                partClient.push(clientMs[i]); partServer.push(serverMs[i]); partRunner.push(ms)
                // Every window ends in a full residual checkpoint before the runner returns.
                const samples = m.checkpoint || i === n-1 ? checkpointWall : localWall
                samples.push(ms)
            }
            if (n && result.state === 'closed') close.push(serverMs[n],clientMs[n])
            if (!n) replay.push(serverMs[0],clientMs[0],runnerMs) // closed-state inspection: not a part or write
            return result
        } finally { await Promise.all([writer.$disconnect(),reader.$disconnect()]) }
    }
    // A verified, bounded partial from one writer; a different physical writer
    // in the following window. The fixture never invokes a receipt writer itself.
    const start = performance.now()
    assert.deepEqual(await restrictedRun(1),{ state:'partial', committedThisRun:1, committedParts:1 })
    const partial = await s.read(); assert.equal(partial.state,'open'); assert.equal(partial.finalEvidence,null)
    assert.deepEqual(partial.receipts.map(p => [p.ordinal,p.partSha256,p.affectedRows]),[[1,plan.parts[0].partSha256,plan.parts[0].rowCount]])
    assert.equal(partial.nextOrdinal,2)
    // Independent residual oracle; do not bring a quarter GB of raw payload into JS just to compare IDs.
    const where = { id:{ startsWith:s.batchId+'-' } }
    const afterOne = await f.observer.newsletterNotifications.findMany({ where, select:{ id:true } })
    const removed = new Set<string>((JSON.parse(plan.parts[0].bodyJson).rows as string[][]).map(([id]) => id))
    assert.deepEqual(afterOne.map(n => n.id).sort(),s.N.map(n => n.id).filter(id => !removed.has(id)).sort())
    assert.deepEqual(await Promise.all([f.observer.newsletterBatch.count({where}), f.observer.newsletterMessages.count({where}),
        f.observer.newsletterErrors.count({where})]),[expected.B,expected.M,expected.E])
    const callsBeforeResume = s.files.length
    let count = 1
    while (count < plan.parts.length) {
        const window = Math.min(16,plan.parts.length-count), result = await restrictedRun(window)
        count += window; assert.equal(dml.length,count)
        assert.deepEqual(result, { state: count === plan.parts.length ? 'closed' : 'partial', committedThisRun: window, committedParts: count })
    }
    const elapsedToCloseMs = Math.ceil(performance.now()-start)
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
    assert.equal(closeReceipts,1); assert.equal(count,sole ? 122 : 158)
    assert.equal(maxConcatTokens, Math.max(...counts.map(c => Math.max(c.M,c.E,c.N))))
    assert.deepEqual([partServer.length,partClient.length,partRunner.length,close.length,replay.length],[count,count,count,2,3])
    const server = timingStats(partServer), client = timingStats(partClient), runner = timingStats(partRunner)
    const allWriteServer = timingStats([...partServer,close[0]]), allWriteClient = timingStats([...partClient,close[1]])
    const closeWriterServer = timingStats([close[0]]), closeWriterClient = timingStats([close[1]])
    const metrics = { parents:expected.B, children, largest, receipts:count, partSize:500, firstWindow:1, resumeWindow:16,
        elapsedToCloseMs, elapsedIncludingReplayMs:Math.ceil(performance.now()-start), maxConcatTokens, maxConcatBytes:maxConcatTokens*32,
        closeWriterServer, closeWriterClient,
        partWriterServer:server, partWriterClient:client, partEndToEnd:runner,
        allWriteServer, allWriteClient, terminalPartEndToEndMs:Math.ceil(partRunner.at(-1)!),
        postPartFullCheckpointEndToEnd:timingStats(checkpointWall), postPartLocalReadbackEndToEnd:timingStats(localWall),
        closeWriterServerMs:Math.ceil(close[0]), closeWriterClientMs:Math.ceil(close[1]),
        replayReadServerMs:Math.ceil(replay[0]), replayReadClientMs:Math.ceil(replay[1]), replayEndToEndMs:Math.ceil(replay[2]) }
    console.log(`EXECUTOR_SCALE_TIMING ${f.collation} ${JSON.stringify(metrics)}`)
    // Leave 2s of the 7s part deadline unused. The one close scans ALL retained
    // keys under journal locks: require 10s headroom on its separate 30s deadline.
    assert(Math.max(server.worstMs,client.worstMs) <= 5000, 'ordinary writer exceeded 5000ms')
    assert(Math.max(closeWriterServer.worstMs,closeWriterClient.worstMs) <= 20000, 'close writer exceeded 20000ms')
    console.log(`EXECUTOR_SCALE_GATE_PASS ${f.collation} parents=${expected.B} children=60000 writerLimitMs=5000 closeLimitMs=20000`)
    console.log(`Executor scale (both lanes on exact grants): ${expected.B} parents, ${children} children, largest parent ${largest} children, ${count} exact receipts; ${metrics.elapsedIncludingReplayMs} ms`)
    await Promise.all(s.files.map(path => unlink(path)))
    if (!sole) {
        // DELETE leaves InnoDB space allocated. Rebuild only this private fixture's
        // payload table before loading the second campaign into the same 4 GiB tmpfs.
        const status = await f.db.$queryRaw<{ Msg_type:string; Msg_text:string }[]>`OPTIMIZE TABLE NewsletterNotifications`
        assert(status.some(r => r.Msg_type === 'status' && r.Msg_text === 'OK'))
    }
}

const required = [...adverse, 'target-lock', 'rollback', 'message-deadlock', 'paused-window', 'ack-loss', 'server-timeout', 'metadata-timeout', 'duplicate', 'concurrent-ingest', ...prefixCases, 'pre-close-arrival', 'pre-commit-close-arrival', 'final-ghost', 'skew-close-resume', 'sole-close-resume']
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
        await run('message-deadlock', () => messageDeadlock(f,ghostDb,contender,monitor))
        await run('paused-window', () => pausedWindow(f,ghostDb))
        await run('ack-loss', () => lostAck(f,ghostDb))
        await run('server-timeout', () => contention(f,ghostDb,contender,monitor))
        await run('metadata-timeout', () => metadataContention(f,ghostDb,contender,independentReader,monitor))
        await run('duplicate', () => duplicate(f,ghostDb,contender,monitor,independentReader))
        await run('concurrent-ingest', () => arrival(f,ghostDb,contender))
        for (const name of prefixCases) await run(name, () => preWriterArrival(f,ghostDb,name))
        await run('pre-close-arrival', () => beforeCloseArrival(f,ghostDb))
        await run('pre-commit-close-arrival', () => preCommitCloseArrival(f,ghostDb))
        await run('final-ghost', () => finalGhost(f,ghostDb))
        await run('skew-close-resume', () => fullCampaign(f,ghostDb,false))
        await run('sole-close-resume', () => fullCampaign(f,ghostDb,true))
        assert.deepEqual(done,required); assert.equal(new Set(done).size,required.length)
        console.log(`EXECUTOR_SUITE_PASS ${f.collation} ${done.length}/${required.length}`)
    } finally { await Promise.all([contender,monitor,independentReader].map(db => db.$disconnect())) }
}
