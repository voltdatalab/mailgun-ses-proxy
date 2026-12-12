import { channel } from 'node:diagnostics_channel'
import type { Prisma, PrismaClient } from '../lib/generated/index.js'
import { readGhostSnapshotFile } from './newsletter-retention-ghost-snapshot.js'
import { ghostStateSha256 } from './newsletter-retention-ghost-state.mjs'
import { applyLargeJournalPart, closeLargeJournal, journalStorage, JournalCommitUnknown, JournalPlanSuspended, assertLargePartJournalTx, pinLargeJournalPlan, readLargeJournalTx, suspendLargeJournal,
    type FinalGhostSource, type JournalDatabase, type JournalSnapshot } from './newsletter-retention-large-journal.js'
import { campaignDriverCode } from './newsletter-retention-diagnostic.mjs'
import { admitLargeCounts, ATTESTED_HEADER, type LargePlanScope } from './newsletter-retention-large-plan.js'
import { SealedResidualDrift } from './newsletter-retention-large-proof.js'
import { assertLargeResidual, prepareLargeParts } from './newsletter-retention-large-residual.js'

// Invocation-local policy. Under a writer lock: only bounded local lease/PAUSE and clock checks.
export type PilotHooks = {
    scope(scope: Required<LargePlanScope>, domain: string): void
    refuse(reason: 'plan_suspended' | 'ghost_mismatch' | 'sealed_residual_drift'): never
    gate(): Promise<void>
    admit(kind: 'part' | 'close' | 'close_write', rows: number): boolean
    start(kind: 'part' | 'close'): void
    partWriterStarted(): void
    dispatched(): void
    partAcknowledged(): void
    verified(kind: 'part' | 'close', rows: number): void
    reconciledPart(rows: number): void
    dispose(disconnect: () => Promise<void>): Promise<void>
    useful(): number // remaining monotonic time; throws outside the authorized phase
    recovery(): number // bounded stop-only interval; never consulted by normal lanes
}
export class LargeExecutorStopped extends Error {
    constructor(message: string, readonly paused: boolean, readonly state: 'closed' | 'suspended' | 'unknown' | 'not_started',
        readonly unknownAck: boolean, readonly lockError: boolean, readonly observedPause: boolean,
        readonly quarantineWriter: boolean, readonly reconciled: boolean, readonly uncertainPart = false) { super(message) }
}
export type LargeExecutorOptions = {
    writer: PrismaClient; reader: PrismaClient; planSha256: string; manifestSha256: string; ghost: FinalGhostSource
    control: { isPaused: () => Promise<boolean>; pause: () => Promise<void> }; maxParts: number; pilot?: PilotHooks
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
export async function executeLargePlan({ writer, reader, planSha256, manifestSha256, ghost: source, control, maxParts, pilot }: LargeExecutorOptions): Promise<LargeExecutorResult> {
    let last: JournalSnapshot | undefined, beforeWrite: JournalSnapshot | undefined, committedThisRun = 0, disposing = false
    const writerIds = new Set<string>(), readerIds = new Set<string>()
    const preDmlStop = new Error('admission exhausted')
    let dispatched = false, disposed = false
    let confirmed: JournalSnapshot | undefined, unverifiedAck: JournalSnapshot | undefined
    let unknownWrite: JournalCommitUnknown | undefined
    function budgetOnly(error: unknown, ordinal: number) {
        if (error === preDmlStop) return
        // Bind ambiguity to this write call, never a lookalike or a historical
        // JournalCommitUnknown thrown later by collection, readback or cleanup.
        if (error instanceof JournalCommitUnknown && error.planSha256 === planSha256 && error.ordinal === ordinal) unknownWrite = error
        throw error
    }
    let lockError = false, observedPause = false, handlingFailure = false
    const active = async () => {
        const paused = await boundedControl(() => control.isPaused())
        if (paused === true) observedPause = true
        check(paused === false)
    }
    const dispatchDml = () => { pilot?.dispatched(); dispatched = true }
    const disconnect = () => pilot ? pilot.dispose(() => writer.$disconnect()) : writer.$disconnect()
    // Prisma sets the requested isolation before BEGIN. Also refuse a non-RR
    // session default; the default alone would not prove this transaction's isolation.
    function lane(db: PrismaClient, writing: boolean, stopping = false, kind?: 'part' | 'close'): JournalDatabase<Tx> {
        return { async $transaction(fn, options) {
            // Do not race an abandoned transaction promise. Shorten Prisma's
            // acquisition + transaction limits before BEGIN; the independent
            // process deadline is the final bound for uninterruptible I/O.
            const remainingMs = pilot && (handlingFailure ? pilot.recovery : pilot.useful)
            if (remainingMs) {
                const remaining = Math.floor(remainingMs())
                check(remaining >= 2)
                const maxWait = Math.min(options.maxWait, Math.max(1,Math.floor(remaining/2)))
                options = {...options,maxWait,timeout:Math.min(options.timeout,remaining-maxWait)}
            }
            check(writer !== reader && options.isolationLevel === 'RepeatableRead')
            let entered = false, finished = false
            // Timing includes acquisition, writer guards, DML and COMMIT ACK.
            // This is NOT a write attempt until the final pre-DML guard passes.
            if (kind === 'part') pilot?.partWriterStarted()
            const result = await db.$transaction(async tx => {
                check(!entered && !('$connect' in tx)); entered = true
                remainingMs?.()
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
                const out = await fn(tx).catch((error: unknown) => {
                    // Observe the failed proof inside this transaction, before journal
                    // sanitization; stop-only views must not override the original cause.
                    if (pilot && !handlingFailure) {
                        if (error instanceof SealedResidualDrift) pilot.refuse('sealed_residual_drift')
                        if (error instanceof JournalPlanSuspended) pilot.refuse('plan_suspended')
                    }
                    throw error
                })
                finished = true
                return out
            }, options).catch((error: unknown) => {
                // Observe the actual transaction rejection before journal sanitization.
                if (pilot && !stopping && !handlingFailure && ['1205','1213'].includes(campaignDriverCode(error))) lockError = true
                throw error
            })
            check(finished)
            if (kind === 'part') pilot?.partAcknowledged() // COMMIT OK, before any independent readback
            if (handlingFailure) remainingMs?.() // never certify an overdue reconciliation/ACK
            return result
        } }
    }
    const primary = lane(reader, false), writes = lane(writer, true)
    async function view(mode: 'progress' | 'stop' | 'reconcile') {
        return primary.$transaction(async tx => {
            const s = await readLargeJournalTx(tx, planSha256)
            check(s && s.plan.planSha256 === planSha256)
            await journalStorage(tx)
            const header = JSON.parse(s.plan.headerJson)
            // Never use a mismatched seal as a fallback for a pilot suspension CAS.
            pilot?.scope(header.scope, header.domain)
            last = s // trusted seal/identity available even when the residual proof fails
            if (mode !== 'stop') {
                admitLargeCounts(header.scope.expected) // legacy seals remain inspectable, not executable above the tested ceiling
                if (mode === 'progress' && s.state === 'suspended') pilot?.refuse('plan_suspended')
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
        await active(); await pilot?.gate()
        let point = await view('progress'), s = point.snapshot
        confirmed = s
        const plan = pinLargeJournalPlan(s.plan), scope = JSON.parse(plan.headerJson).scope
        const ghostMismatch = () => pilot?.refuse('ghost_mismatch')
        async function freshGhost(after: Date) {
            check(ghost.pins.campaignSha256 === scope.campaignSha256)
            const file = await readGhostSnapshotFile(await ghost.collect(), ghost.pins, undefined, {after,onTotalsMismatch:ghostMismatch})
            check(Date.parse(file.readAtUtc) > after.getTime())
            if (ghostStateSha256(ghost.pins, file.snapshot) !== scope.ghostStateSha256) {
                ghostMismatch(); throw new Error('large executor refused')
            }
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
            let sinceCheckpoint = 0, budgetStop = false
            while (s.nextOrdinal !== null && committedThisRun < maxParts) {
                const ordinal = s.nextOrdinal
                beforeWrite = s
                const rows = plan.parts[ordinal - 1].rowCount
                await pilot?.gate() // AFTER Ghost/preflight and immediately before dispatch
                if (pilot && !pilot.admit('part', rows)) { budgetStop = true; break }
                pilot?.start('part')
                let result
                try {
                    result = await applyLargeJournalPart(lane(writer,true,false,'part'), plan, ordinal, async tx => {
                        const affected = await local.remove(tx, ordinal, async () => {
                            await active()
                            if (pilot && !pilot.admit('part', rows)) throw preDmlStop
                            dispatchDml() // immediately before the sealed DELETE
                        })
                        await active()
                        return affected
                    }, s, preDmlStop)
                } catch (error) {
                    budgetOnly(error, ordinal)
                    budgetStop = true; break
                }
                // A receipt found during a race is evidence, never authority to advance.
                check(result.outcome === 'committed')
                const receipts = [...s.receipts, result.receipt]
                const nextOrdinal = plan.parts[ordinal]?.ordinal ?? null
                const expected: JournalSnapshot = { ...s, plan, receipts, nextOrdinal }
                unverifiedAck = expected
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
                confirmed = s = point.snapshot
                unverifiedAck = undefined
                pilot?.verified('part', result.receipt.affectedRows)
                await active(); await pilot?.gate()
                if (!pilot && partReadbackComplete.hasSubscribers) partReadbackComplete.publish({ ordinal, checkpoint })
            }
            if (s.nextOrdinal === null && !budgetStop && (!pilot || pilot.admit('close', 0))) {
                beforeWrite = s
                const beforeDml = async () => {
                    await active() // local PAUSE and night-claim inode check, after the writer's absence proof
                    if (pilot && !pilot.admit('close_write', 0)) throw preDmlStop
                }
                pilot?.start('close')
                try {
                    const evidence = await closeLargeJournal(lane(writer,true,false,'close'), primary, plan, ghost, s, {
                        onGhostMismatch:ghostMismatch,
                        beforeDispatch: async () => { await pilot?.gate(); await beforeDml() },
                        beforeDml:async () => { await beforeDml(); dispatchDml() }, stop:preDmlStop,
                    })
                    s = { ...s, state: 'closed', stateVersion: s.stateVersion + 1, finalEvidence: evidence }
                    confirmed = s
                    pilot?.verified('close', 0)
                } catch (error) { budgetOnly(error, 0) }
            }
            if (s.state !== 'closed') await freshGhost(point.at)
        }
        const final = await view('progress'); match(final.snapshot, s); await active()
        return { state: s.state === 'closed' ? 'closed' : 'partial', committedThisRun, committedParts: s.receipts.length }
    }
    let verifiedClosed = false
    try {
        const result = await run()
        verifiedClosed = result.state === 'closed' // final independent proof, before cleanup; closure is terminal
        disposing = true; await disconnect()
        disposed = true; disposing = false
        // The last gate also covers the final independent full proof and pool cleanup.
        if (pilot) { await pilot.gate(); await active(); pilot.useful() }
        return result
    } catch (failure) {
        if (pilot && !dispatched && !unknownWrite) {
            // No DELETE or close UPDATE was ever dispatched this night.
            // A previous night's receipt prefix is not a write this night.
            if (!disposed && !disposing) try { await disconnect(); disposed = true } catch { /* discard dedicated client */ }
            throw new LargeExecutorStopped('pilot not started', false, 'not_started', false, lockError, observedPause, !disposed, false)
        }
        handlingFailure = true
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
                if (disposed) disposed = false // a post-disposal gate can require one fresh suspension transaction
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
        const ambiguous = failure === unknownWrite ? unknownWrite : undefined
        let uncertainPart = Boolean(unverifiedAck || (ambiguous && ambiguous.ordinal > 0))
        if (ambiguous || (pilot && dispatched)) {
            // Evidence only. A matching prefix and residual do not authorize a retry.
            try {
                const actual = (await view('reconcile')).snapshot
                if (ambiguous) {
                    check(beforeWrite && ambiguous.planSha256 === planSha256)
                    const n = beforeWrite.receipts.length, delta = actual.receipts.length - n
                    check(same(actual.receipts.slice(0, n), beforeWrite.receipts) && (ambiguous.ordinal === 0 ? delta === 0
                        : ambiguous.ordinal === n + 1 && (delta === 0 || delta === 1)))
                    if (delta === 1) pilot?.reconciledPart(actual.receipts[n].affectedRows)
                } else {
                    const expected = unverifiedAck ?? confirmed
                    check(expected && same(actual.receipts, expected.receipts))
                    if (unverifiedAck) pilot?.reconciledPart(unverifiedAck.receipts.at(-1)!.affectedRows)
                }
                uncertainPart = false
                reconciliation = 'primary prefix verified; '
            } catch { reconciliation = 'primary prefix unverified; ' }
        }
        if (!disposed && !disposing) try { await disconnect(); disposed = true } catch { /* quarantine this run-specific client */ }
        const ack = unknownWrite ? 'commit outcome unknown; ' : ''
        throw new LargeExecutorStopped(`large executor stopped: ${ack}${paused ? 'PAUSE verified' : 'PAUSE unverified'}; ${suspension}; ${reconciliation}${disposed ? '' : 'quarantine writer; '}operator reconciliation required; do not retry`,
            paused, suspension === 'already closed' ? 'closed' : suspension === 'suspended' ? 'suspended' : verifiedClosed ? 'closed' : 'unknown',
            Boolean(unknownWrite), lockError, observedPause, !disposed, reconciliation === 'primary prefix verified; ', uncertainPart)
    }
}