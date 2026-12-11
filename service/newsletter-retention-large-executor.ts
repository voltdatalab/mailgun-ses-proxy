import { channel } from 'node:diagnostics_channel'
import type { Prisma, PrismaClient } from '../lib/generated/index.js'
import { readGhostSnapshotFile } from './newsletter-retention-ghost-snapshot.js'
import { ghostStateSha256 } from './newsletter-retention-ghost-state.mjs'
import { applyLargeJournalPart, closeLargeJournal, JournalCommitUnknown, assertLargePartJournalTx, pinLargeJournalPlan, readLargeJournalTx, suspendLargeJournal,
    type FinalGhostSource, type JournalDatabase, type JournalSnapshot } from './newsletter-retention-large-journal.js'
import { admitLargeCounts, ATTESTED_HEADER } from './newsletter-retention-large-plan.js'
import { assertLargeResidual, prepareLargeParts } from './newsletter-retention-large-residual.js'

export type LargeExecutorOptions = {
    writer: PrismaClient; reader: PrismaClient; planSha256: string; manifestSha256: string; ghost: FinalGhostSource
    control: { isPaused: () => Promise<boolean>; pause: () => Promise<void> }; maxParts: number
}
export type LargeExecutorResult = { state: 'partial' | 'closed'; committedThisRun: number; committedParts: number }
type Tx = Prisma.TransactionClient
// Optional process-local timing boundary. Publish no campaign keys, data or receipt contents.
export const partReadbackComplete = channel('newsletter-retention.large.part-readback-complete')
const readBudget = { isolationLevel: 'RepeatableRead' as const, maxWait: 2_000, timeout: 118_000 }
function check(ok: unknown): asserts ok { if (!ok) throw new Error('large executor refused') }
function oldCutoff(s: JournalSnapshot, now: Date) {
    check(now instanceof Date && Date.parse(JSON.parse(s.plan.headerJson).scope.cutoffUtc) <= now.getTime() - 90 * 86_400_000)
}
// Caller already holds the journal's MDL via the snapshot or LIMIT 0 open. Never
// certify an atomic receipt across a nontransactional journal or a changed
// key charset. Match metadata identifiers and the actual shape byte-for-byte.
async function journalStorage(tx: Tx) {
    const rows = await tx.$queryRaw<{ col: string; coll: string; engine: string }[]>`SELECT c.COLUMN_NAME AS col,
        c.COLLATION_NAME AS coll, t.ENGINE AS engine FROM information_schema.COLUMNS c
        JOIN information_schema.TABLES t ON BINARY t.TABLE_SCHEMA = BINARY c.TABLE_SCHEMA AND BINARY t.TABLE_NAME = BINARY c.TABLE_NAME
        WHERE BINARY c.TABLE_SCHEMA = BINARY DATABASE() AND BINARY c.TABLE_NAME = BINARY 'NewsletterRetentionLargeJournal'
        AND BINARY c.COLUMN_NAME IN ('planSha256','entrySha256','status','siteId','batchId') AND BINARY t.TABLE_TYPE = BINARY 'BASE TABLE'`
    const columns = ['planSha256','entrySha256','status','siteId','batchId']
    check(rows.length === columns.length && columns.every((col,i) => rows.some(r => r.col === col && r.engine === 'InnoDB'
        && r.coll === (i < 3 ? 'ascii_bin' : 'utf8mb4_unicode_ci'))))
}
// Only the wait is bounded. An outstanding pause may still latch later (safe);
// a timed-out isPaused() is never evidence that work can continue.
async function boundedControl<T>(invoke: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([Promise.resolve().then(invoke), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('pause control unavailable')), 500)
        })])
    } finally { clearTimeout(timer) }
}
const digest = (v: string) => typeof v === 'string' && v.length === 64 && !/[^0-9a-f]/.test(v)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Import-only. Both clients must be independent, dedicated to this invocation,
 * and never shared with application work. The writer must own its adapter pool
 * (not an externally managed pool surviving disconnect). We consume the writer;
 * the caller must dispose the dedicated reader and its pool after readback.
 * Both lanes set session limits, which are not rolled back by InnoDB.
 * Do not reset early: the limit must cover every lock through COMMIT. */
export async function executeLargePlan({ writer, reader, planSha256, manifestSha256, ghost: source, control, maxParts }: LargeExecutorOptions): Promise<LargeExecutorResult> {
    let last: JournalSnapshot | undefined, beforeWrite: JournalSnapshot | undefined, committedThisRun = 0, disposing = false
    const writerIds = new Set<string>(), readerIds = new Set<string>()
    const active = async () => check(await boundedControl(() => control.isPaused()) === false)
    // Prisma sets the requested isolation before BEGIN. Also refuse a non-RR
    // session default; the default alone would not prove this transaction's isolation.
    function lane(db: PrismaClient, writing: boolean, stopping = false): JournalDatabase<Tx> {
        return { async $transaction(fn, options) {
            check(writer !== reader && options.isolationLevel === 'RepeatableRead')
            let entered = false, finished = false
            const result = await db.$transaction(async tx => {
                check(!entered && !('$connect' in tx)); entered = true
                // An interactive transaction deadline does not cancel a blocked server
                // statement. Bound MDL on every lane (including post-ACK readback),
                // and InnoDB record waits on writers, before opening any table.
                if (writing) await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = 1, SESSION lock_wait_timeout = 1`
                else await tx.$executeRaw`SET SESSION lock_wait_timeout = 1`
                const rows = await tx.$queryRaw<{ sessionId: bigint; lockSeconds: number | bigint; mdlSeconds: number | bigint; isolationLevel: string; readOnly: number | bigint; nowUtc: Date }[]>`
                    SELECT CONNECTION_ID() AS sessionId, @@session.innodb_lock_wait_timeout AS lockSeconds, @@session.lock_wait_timeout AS mdlSeconds,
                        @@session.transaction_isolation AS isolationLevel, @@global.read_only AS readOnly, UTC_TIMESTAMP(3) AS nowUtc`
                const s = rows[0], id = String(s?.sessionId)
                check(rows.length === 1 && /^[1-9]\d*$/.test(id) && (s.readOnly === 0 || s.readOnly === BigInt(0)) && s.isolationLevel === 'REPEATABLE-READ'
                    && (s.mdlSeconds === 1 || s.mdlSeconds === BigInt(1)) && (!writing || s.lockSeconds === 1 || s.lockSeconds === BigInt(1)) && !(writing ? readerIds : writerIds).has(id))
                const seen = writing ? writerIds : readerIds
                seen.add(id)
                if (writing) {
                    if (!stopping) { check(last); oldCutoff(last, s.nowUtc); await active() }
                    // Retain MDL through commit, including the stop/close writes.
                    await tx.$queryRaw`SELECT ordinal FROM NewsletterRetentionLargeJournal LIMIT 0`
                    await journalStorage(tx)
                }
                const out = await fn(tx)
                finished = true
                return out
            }, options)
            check(finished)
            return result
        } }
    }
    const primary = lane(reader, false), writes = lane(writer, true)
    async function view(mode: 'progress' | 'stop' | 'reconcile') {
        return primary.$transaction(async tx => {
            const s = await readLargeJournalTx(tx, planSha256)
            check(s && s.plan.planSha256 === planSha256)
            await journalStorage(tx)
            last = s // trusted seal/identity available even when the residual proof fails
            if (mode !== 'stop') {
                const header = JSON.parse(s.plan.headerJson)
                admitLargeCounts(header.scope.expected) // legacy seals remain inspectable, not executable above the tested ceiling
                check(header.domain === ATTESTED_HEADER && header.scope.manifestSha256 === manifestSha256 && (mode === 'reconcile' || s.state !== 'suspended'))
                await assertLargeResidual(tx, s.plan, s.receipts.length)
            }
            const times = await tx.$queryRaw<{ nowUtc: Date }[]>`SELECT UTC_TIMESTAMP(3) AS nowUtc`
            check(times.length === 1 && times[0].nowUtc instanceof Date && Number.isFinite(times[0].nowUtc.getTime()))
            if (mode !== 'stop') oldCutoff(s, times[0].nowUtc)
            return { snapshot: s, at: times[0].nowUtc }
        }, readBudget)
    }
    function match(s: JournalSnapshot, expected: JournalSnapshot) {
        check(s.state === expected.state && s.stateVersion === expected.stateVersion && same(s.receipts, expected.receipts)
            && same(s.finalEvidence, expected.finalEvidence)) // each snapshot independently verifies the entire pinned seal
    }
    async function run(): Promise<LargeExecutorResult> {
        check(digest(planSha256) && digest(manifestSha256) && Number.isSafeInteger(maxParts) && maxParts > 0)
        const ghost = { pins: structuredClone(source.pins), collect: source.collect.bind(source) }
        await active()
        let point = await view('progress'), s = point.snapshot
        const plan = pinLargeJournalPlan(s.plan), scope = JSON.parse(plan.headerJson).scope
        async function freshGhost(after: Date) {
            check(ghost.pins.campaignSha256 === scope.campaignSha256)
            const file = await readGhostSnapshotFile(await ghost.collect(), ghost.pins)
            check(Date.parse(file.readAtUtc) > after.getTime() && ghostStateSha256(ghost.pins, file.snapshot) === scope.ghostStateSha256)
        }
        await freshGhost(point.at); await active()
        if (s.state === 'closed') {
            // No mutation or new closure for a terminal receipt. Still pin both
            // physical sources and verify current data/Ghost, not just status.
            await writes.$transaction(async tx => {
                const stored = await readLargeJournalTx(tx, planSha256); check(stored); match(stored, s)
            }, readBudget)
        } else {
            const local = prepareLargeParts(plan)
            let sinceCheckpoint = 0
            while (s.nextOrdinal !== null && committedThisRun < maxParts) {
                const ordinal = s.nextOrdinal
                beforeWrite = s
                const result = await applyLargeJournalPart(writes, plan, ordinal, async tx => {
                    const affected = await local.remove(tx, ordinal, active)
                    await active()
                    return affected
                }, s)
                // A receipt found during a race is evidence, never authority to advance.
                check(result.outcome === 'committed')
                const receipts = [...s.receipts, result.receipt]
                const nextOrdinal = plan.parts[ordinal]?.ordinal ?? null
                const expected: JournalSnapshot = { ...s, plan, receipts, nextOrdinal }
                committedThisRun++; sinceCheckpoint++
                // The writer/readback check membership of the current parent's live
                // M/E/N ranges, not the parity of unrelated rows or detached keys
                // from earlier parts. New campaign parents, remote or detached-key
                // collisions and non-target parity drift first visible after a global
                // RR view may coexist with <=8 sealed commits, never across a parent
                // boundary, resume, successful partial return or close. Membership
                // reads do not reserve ingestion; the next independent view catches
                // arrivals concurrent with DML. Current target/owner/collision and
                // no-cascade locks protect the actual DELETE through COMMIT.
                const checkpoint = nextOrdinal === null || (committedThisRun < maxParts && (sinceCheckpoint === 8 || local.endsParent(ordinal)))
                if (checkpoint) {
                    point = await view('progress') // includes exact absence of this and every earlier part
                    match(point.snapshot, expected); sinceCheckpoint = 0
                } else {
                    point = await primary.$transaction(async tx => {
                        await assertLargePartJournalTx(tx, plan, expected)
                        await journalStorage(tx)
                        await local.readback(tx, ordinal)
                        const clock = await tx.$queryRaw<{ nowUtc: Date }[]>`SELECT UTC_TIMESTAMP(3) AS nowUtc`
                        check(clock.length === 1); oldCutoff(expected, clock[0].nowUtc)
                        return { snapshot:expected, at:clock[0].nowUtc }
                    }, readBudget)
                    last = point.snapshot
                }
                s = point.snapshot
                await active()
                if (partReadbackComplete.hasSubscribers) partReadbackComplete.publish({ ordinal, checkpoint })
            }
            if (s.nextOrdinal === null) {
                beforeWrite = s
                const evidence = await closeLargeJournal(writes, primary, plan, ghost, s)
                s = { ...s, state: 'closed', stateVersion: s.stateVersion + 1, finalEvidence: evidence }
            } else await freshGhost(point.at)
        }
        const final = await view('progress'); match(final.snapshot, s); await active()
        return { state: s.state === 'closed' ? 'closed' : 'partial', committedThisRun, committedParts: s.receipts.length }
    }
    try {
        const result = await run()
        disposing = true; await writer.$disconnect()
        return result
    } catch (failure) {
        // An unknown ACK (including a close) is *not* a rollback. Latch first,
        // then read on the independent primary solely to fence the current
        // open generation. No part/close retry, no automatic resume or unpause.
        let paused = false, suspension = 'suspension unverified'
        try { await boundedControl(() => control.pause()) } catch { /* unknown latch ACK: check the control itself */ }
        try { paused = await boundedControl(() => control.isPaused()) === true } catch { /* still try the independent DB fence */ }
        try {
            let current = last
            try { current = (await view('stop')).snapshot } catch { /* try only the last trusted CAS, if any */ }
            check(current)
            if (current.state === 'open') {
                await suspendLargeJournal(lane(writer, true, true), current.plan, current.stateVersion)
                const after = (await view('stop')).snapshot
                check(after.state === 'suspended' && after.stateVersion === current.stateVersion + 1)
                suspension = 'suspended'
            } else {
                const after = (await view('stop')).snapshot
                match(after, current)
                suspension = current.state === 'closed' ? 'already closed' : 'suspended'
            }
        } catch { /* do not retry an uncertain suspension or claim it succeeded */ }
        let reconciliation = ''
        if (failure instanceof JournalCommitUnknown) {
            // Evidence only. A matching receipt and residual do not clear PAUSE
            // or turn the ambiguous return into a successful part/close.
            try {
                const actual = (await view('reconcile')).snapshot
                check(beforeWrite && failure.planSha256 === planSha256)
                const n = beforeWrite.receipts.length, delta = actual.receipts.length - n
                check(same(actual.receipts.slice(0, n), beforeWrite.receipts) && (failure.ordinal === 0 ? delta === 0
                    : failure.ordinal === n + 1 && (delta === 0 || delta === 1)))
                reconciliation = 'primary prefix verified; '
            }
            catch { reconciliation = 'primary prefix unverified; ' }
        }
        let disposed = false
        if (!disposing) try { await writer.$disconnect(); disposed = true } catch { /* quarantine this run-specific client */ }
        const ack = failure instanceof JournalCommitUnknown ? 'commit outcome unknown; ' : ''
        throw new Error(`large executor stopped: ${ack}${paused ? 'PAUSE verified' : 'PAUSE unverified'}; ${suspension}; ${reconciliation}${disposed ? '' : 'quarantine writer; '}operator reconciliation required; do not retry`)
    }
}
