import { campaignFits, pilotReconcileMs, pilotUsefulMs } from './newsletter-retention-campaign-budget.mjs'
import { campaignDriverCode } from './newsletter-retention-diagnostic.mjs'
import { executeLargePlan, LargeExecutorStopped, type LargeExecutorOptions, type PilotHooks } from './newsletter-retention-large-executor.js'
import { closeBudgetMs, partBudgetMs } from './newsletter-retention-large-journal.js'
import { admitLargeCounts, ATTESTED_HEADER, type LargePlanScope } from './newsletter-retention-large-plan.js'

export type PilotGateReason = 'ok' | 'queue' | 'ingestion' | 'latency' | 'lock_wait' | 'lock_error' | 'telemetry' | 'paused'
export type PilotGate = { ok: boolean; reason: PilotGateReason; waits: number | null; backlog: number | null }
export type PilotOptions = Omit<LargeExecutorOptions, 'maxParts' | 'pilot'> & {
    campaignSha256: string; proxyPins: Pick<LargePlanScope, 'siteId' | 'databaseName' | 'serverUuid'>
    /** From the independent campaign approval, not decoded from the supplied plan. */
    expectedCounts: LargePlanScope['expected']
    authorized?: () => boolean // local, synchronous wall-clock authorization; never a network observation
    gate: () => Promise<PilotGate>; nowMs?: () => number; deadlineMs?: number // absolute on the same monotonic clock
}
export type MeasuredPilotReport = {
    mode: 'pilot'; status: 'completed' | 'halted' | 'partial'; state: 'partial_verified' | 'closed' | 'suspended' | 'unknown'
    reason: PilotGateReason | 'row_budget' | 'time_budget' | 'scope' | 'executor' | 'commit_unknown'
    parts: number; rows: number; partP95Ms: number | null; partMaxMs: number | null; closeMs: number | null
    waits: number | null; backlogStart: number | null; backlogEnd: number | null; backlogNet: number | null
    pauseVerified: boolean; prefixReconciled: boolean; quarantineWriter: boolean
}
export type PilotReport = MeasuredPilotReport | {
    mode:'pilot'; status:'halted'; state:'unknown'; reason:'receipt_unknown'; parts:null; rows:null
    partP95Ms:null; partMaxMs:null; closeMs:null; waits:null; backlogStart:null; backlogEnd:null; backlogNet:null
    pauseVerified:boolean; prefixReconciled:false; quarantineWriter:false
}
const gates = new Set<PilotGateReason>(['ok','queue','ingestion','latency','lock_wait','lock_error','telemetry','paused'])
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const rowBudget = 10_000, gateMs = 10_000, ghostMs = 30_000, disposeMs = 5_000
// Budget the independent part/close readback, a full final proof, partial Ghost
// collection, gates and disposal. A close additionally needs its pre-Ghost RR view.
// This is admission, not a timer that abandons an in-flight writer or COMMIT.
const closeWriteReserve = 1_000 + closeBudgetMs + 2 * 120_000 + 2 * gateMs + disposeMs
const reserveMs = { part: 1_000 + partBudgetMs + 2 * 120_000 + ghostMs + 4 * gateMs + disposeMs,
    close: 120_000 + ghostMs + gateMs + closeWriteReserve, close_write:closeWriteReserve }
async function bounded<T>(ms: number, fn: () => Promise<T>) {
    const start = performance.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const result = await Promise.race([Promise.resolve().then(fn), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('observation unavailable')), ms)
        })])
        // A synchronous collector or a stalled event loop can outrun its timer.
        if (performance.now() - start >= ms) throw new Error('observation unavailable')
        return result
    } finally { clearTimeout(timer) }
}

/** Import only; caller holds the lifecycle lock/one-night claim and owns the
 * independent reader. The executor consumes the dedicated writer. Gate must be
 * a new complete, bounded, read-only observation, not a cached 'green' status:
 * queue/ingestion, send/create latency vs baseline, lock waits and 1205/1213.
 * Backlog is independently observed eligible rows (including arrivals); net is
 * START MINUS END, not rows deleted and not SQS depth. */
export async function runLargePilotNight(options: PilotOptions): Promise<MeasuredPilotReport> {
    const { campaignSha256, manifestSha256, gate, nowMs = () => performance.now(), deadlineMs } = options
    const proxy = { ...options.proxyPins }, expected = options.expectedCounts && { ...options.expectedCounts }
    const report: MeasuredPilotReport = { mode:'pilot', status:'halted', state:'unknown', reason:'executor', parts:0, rows:0,
        partP95Ms:null, partMaxMs:null, closeMs:null, waits:null, backlogStart:null, backlogEnd:null, backlogNet:null,
        pauseVerified:false, prefixReconciled:false, quarantineWriter:false }
    let failure: MeasuredPilotReport['reason'] | undefined, budget: 'row_budget' | 'time_budget' | undefined
    let previous = -Infinity, deadline = NaN, started = 0, sampled = false
    const samples: number[] = []
    const fail = (reason: MeasuredPilotReport['reason']): never => { failure ??= reason; throw new Error('pilot refused') }
    function clock() {
        const value = nowMs()
        if (!Number.isFinite(value) || value < 0 || value < previous) fail('telemetry')
        previous = value
        return value
    }
    // Capture the session start before ANY executor work. An invalid clock must
    // still enter the executor's verified PAUSE/suspension path, not escape it.
    try {
        const start = clock()
        if (deadlineMs !== undefined && (!Number.isFinite(deadlineMs) || deadlineMs < 0)) fail('telemetry')
        deadline = Math.min(start + pilotUsefulMs, deadlineMs ?? Infinity)
    } catch { failure = 'telemetry' }
    function useful() {
        if (failure) fail(failure)
        const remaining = deadline - clock()
        if (!(remaining > 0) || (options.authorized && options.authorized() !== true)) fail('executor')
        return remaining
    }
    let recoveryEnd: number | undefined
    function recovery() {
        const at = clock()
        recoveryEnd ??= Math.min(at,deadline) + pilotReconcileMs
        if (!(at < recoveryEnd)) throw new Error('pilot recovery exhausted')
        return recoveryEnd - at
    }
    const hooks: PilotHooks = {
        useful, recovery,
        scope(s, domain) {
            try { admitLargeCounts(s.expected) } catch { fail('scope') }
            if (!(domain === ATTESTED_HEADER && s.partSize === 100 && s.campaignSha256 === campaignSha256 && s.manifestSha256 === manifestSha256
                && s.databaseName === proxy.databaseName && s.serverUuid === proxy.serverUuid && s.siteId === proxy.siteId
                && Object.keys(proxy).length === 3 && (expected && Object.keys(expected).length === 4 && (['B','M','E','N'] as const).every(k => s.expected[k] === expected[k]))
                && !campaignFits({ batches:s.expected.B, messages:s.expected.M, errors:s.expected.E, notifications:s.expected.N }))) fail('scope')
        },
        async gate() {
            const available = useful()
            let reading: PilotGate
            try { reading = await bounded(Math.min(gateMs, available), gate) } catch (error) {
                report.waits = report.backlogEnd = null
                return fail(['1205','1213'].includes(campaignDriverCode(error)) ? 'lock_error' : 'telemetry')
            }
            // Never forward or stringify callback/driver exceptions or unknown reason strings.
            const { waits, backlog, reason, ok } = reading ?? {}
            report.backlogEnd = count(backlog) ? backlog : null
            if (!sampled) { report.backlogStart = report.backlogEnd; sampled = true }
            report.waits = count(waits) ? Math.max(report.waits ?? 0, waits) : null
            if (reason === 'lock_error' && ok === false) fail(reason)
            if (count(waits) && waits > 0) fail('lock_wait')
            if (ok === false && reason === 'lock_wait') fail('telemetry') // no positive wait observation
            if (ok === false && gates.has(reason) && reason !== 'ok') fail(reason)
            if (ok !== true || reason !== 'ok' || !count(waits) || !count(backlog)) fail('telemetry')
            useful()
        },
        admit(kind, rows) {
            const remaining = useful()
            if (report.rows + rows > rowBudget) budget = 'row_budget'
            else if (remaining <= reserveMs[kind]) budget = 'time_budget'
            return !budget
        },
        start() { started = clock() },
        dispatched() {
            // No pre-write observation describes the end of this part/close.
            // Only a new gate endpoint covering the dispatch can restore it.
            report.waits = report.backlogEnd = null
        },
        verified(kind, rows) {
            if (kind === 'part') { report.parts++; report.rows += rows }
            const duration = Math.ceil(clock() - started)
            if (kind === 'part') samples.push(duration)
            else report.closeMs = duration
            useful()
        },
        reconciledPart(rows) { report.parts++; report.rows += rows }, // only #40 full independent residual + receipt reconciliation
        dispose: fn => bounded(disposeMs, fn),
    }
    try {
        const ghost = options.ghost
        const result = await executeLargePlan({ ...options, pilot:hooks, maxParts:Number.MAX_SAFE_INTEGER,
            ghost:{ get pins() { return ghost.pins }, collect:() => bounded(Math.min(ghostMs,useful()), () => ghost.collect()) } })
        const closed = result.state === 'closed'
        report.status = closed ? 'completed' : 'partial'; report.state = closed ? 'closed' : 'partial_verified'
        report.reason = closed ? 'ok' : budget ?? 'executor'
    } catch (error) {
        if (error instanceof LargeExecutorStopped) {
            report.state = error.state; report.pauseVerified = error.paused; report.quarantineWriter = error.quarantineWriter
            report.prefixReconciled = error.reconciled
            report.reason = error.unknownAck ? 'commit_unknown' : failure ?? (error.lockError ? 'lock_error' : error.observedPause ? 'paused' : 'executor')
        }
    }
    samples.sort((a,b) => a-b)
    report.partP95Ms = samples[Math.ceil(samples.length * 0.95)-1] ?? null
    report.partMaxMs = samples.at(-1) ?? null
    if (report.state !== 'closed') report.closeMs = null
    if (report.backlogStart !== null && report.backlogEnd !== null) report.backlogNet = report.backlogStart - report.backlogEnd
    return report
}
