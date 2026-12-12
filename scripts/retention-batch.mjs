import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, rmdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { campaignFailure } from '../service/newsletter-retention-diagnostic.mjs'
import { campaignFits, childTimeoutMs, pilotControllerTailMs, pilotReconcileMs, pilotUsefulMs, workerBudgetMs } from '../service/newsletter-retention-campaign-budget.mjs'

const tables = ['batches', 'messages', 'errors', 'notifications']
const ghostFields = ['recipients', 'delivered', 'failed', 'opened']
const hash = value => typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/.test(value)
const count = value => Number.isSafeInteger(value) && value >= 0
// Ghost child (35s), then concurrent live gates (5s DB acquisition + 45s socket;
// SQS shares a single 12s signal), plus local work and scheduling headroom.
const gateReserveMs = 95_000, postVerifyReserveMs = 35_000
function dispatchReserveMs(counts, apply, receiptCount) {
    // Leave 30s for pre-Node systemd setup/slack. Telegram sends sequential
    // 10s parts: allow two for metadata plus one per seven receipts (each
    // allowlisted receipt line is < 500 of the 4000 chars/part), and 10s cleanup.
    const tailMs = 30_000 + 20_000 + Math.ceil((receiptCount + 1) / 7) * 10_000 + 10_000
    return childTimeoutMs(counts, apply) + (apply ? postVerifyReserveMs : 0) + tailMs
}
function requireThat(ok) { if (!ok) throw new Error('invalid_input') }
function fields(obj, keys) {
    requireThat(obj && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k)))
    const result = Object.fromEntries(keys.map(k => [k, obj[k]]))
    requireThat(Object.values(result).every(count))
    return Object.freeze(result)
}
function campaignsFrom(rows) {
    requireThat(Array.isArray(rows))
    const seen = new Set()
    const campaigns = Array.from(rows, row => {
        const { campaignSha256 } = row
        requireThat(hash(campaignSha256) && !seen.has(campaignSha256))
        seen.add(campaignSha256)
        const counts = fields(row.counts, tables)
        requireThat(counts.batches > 0 && count(counts.messages + counts.errors))
        return Object.freeze({ campaignSha256, counts, ghost: fields(row.ghost, ghostFields) })
    })
    return campaigns.sort((a, b) => (a.counts.messages + a.counts.errors) - (b.counts.messages + b.counts.errors) ||
        a.counts.notifications - b.counts.notifications || (a.campaignSha256 < b.campaignSha256 ? -1 : 1))
}

// Only these exact executor errors are known to precede *any* DML. Never classify
// driver output, stderr substrings, arbitrary error codes, or post-read errors as skips.
const preflightReasons = new Map([
    ['campaign_budget_exceeded', 'campaign_budget_exceeded'],
    ['preflight_failed', 'preflight_failed'],
    ['preflight_failed: Ghost parity', 'ghost_parity'],
    ['preflight_failed: database identity or schema', 'database_identity_or_schema'],
    ['preflight_failed: scope, count, age or correlation', 'scope_count_age_or_correlation'],
])
const queueRoles = ['newsletter', 'newsletterNotifications', 'transactionalNotifications']
const sharedGateReasons = new Set(['queue_busy', 'queue_gate', 'recent_batches',
    'database_unavailable', 'lock_error', 'queue_config_invalid', 'newsletter_nonempty', 'newsletter_notifications_over_limit',
    ...queueRoles.flatMap(k => [`${k}_unavailable`, `${k}Dlq_unavailable`, `${k}Dlq_nonempty`]),
    'operational_gate_failed'])
const gateReasons = new Set([...preflightReasons.values(), ...sharedGateReasons, 'ghost_read_failed', 'ghost_unavailable', 'ghost_mismatch', 'count_drift', 'too_recent', 'ambiguous_scope', 'scope_mismatch'])
const manifestReasons = new Set(['not_eligible', 'out_of_scope', 'ambiguous', 'orphan', 'unmatched', 'oversize',
    'too_recent', 'ambiguous_scope', 'ghost_unavailable', 'ghost_mismatch', 'deferred'])
const message = error => error instanceof Error ? error.message : error
function addSkip(summary, reason, n) {
    const total = summary.skipped + n
    requireThat(count(total))
    summary.skipped = total
    summary.skips[reason] = (summary.skips[reason] ?? 0) + n
}

// Controls must use canonical absolute paths on the same trusted local Linux filesystem
// across all workers. Ancestors must be real directories owned by root/the euid.
// Reject publicly replaceable components; allow sticky root-owned temp roots and
// directories shielded by an owner-only ancestor. The immediate parent must be 0700.
// The controller UID and root are trusted not to rename paths or remove a live lock.
function bindControl(path) {
    requireThat(process.platform === 'linux' && typeof path === 'string' && path === resolve(path) && dirname(path) !== '/')
    const uid = process.geteuid(), flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    let fd = openSync('/', flags), privateTree = false
    try {
        for (const part of dirname(path).split('/').filter(Boolean)) {
            const next = openSync(`/proc/self/fd/${fd}/${part}`, flags)
            closeSync(fd); fd = next
            const s = fstatSync(fd)
            requireThat(s.uid === uid || s.uid === 0)
            requireThat(privateTree || !(s.mode & 0o022) || (s.uid === 0 && (s.mode & 0o1000)))
            privateTree ||= !(s.mode & 0o077)
        }
        const s = fstatSync(fd)
        requireThat(s.uid === uid && (s.mode & 0o7777) === 0o700)
        return { fd, target: `/proc/self/fd/${fd}/${basename(path)}` }
    } catch (error) { closeSync(fd); throw error }
}
function paused(path) {
    try { lstatSync(path); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
}
function latch(path) {
    try { closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
}
function receiptFrom(raw, campaign, mode) {
    const expected = mode === 'simulate' ? 'preflight_ok' : 'committed_proxy_verified_ghost_pending'
    const {state, ghostSnapshotSha256, ghostStateSha256} = raw
    requireThat(state === expected && hash(ghostSnapshotSha256) && hash(ghostStateSha256))
    requireThat(!Object.hasOwn(raw, 'campaignSha256') || raw.campaignSha256 === campaign.campaignSha256)
    const counts = fields(raw.counts, tables)
    requireThat(tables.every(k => counts[k] === campaign.counts[k]))
    return Object.freeze({ campaignSha256: campaign.campaignSha256, state, counts, ghostSnapshotSha256, ghostStateSha256 })
}

// Separate from the legacy executor: never infer a pilot from a manifest row.
// A claim is an empty permanent 0600 inode. File + parent are synced BEFORE
// dispatch. No PID/age takeover, no deletion on errors or on clean partials.
export async function runPilotBatch({root, execute, report, retainRunning = () => {}, now = () => performance.now(), utcNow = Date.now, night, smallSkips = {}, smallPreflightLock = false, smallApplyInvoked = false, checkLifecycle = () => {}}) {
    const summary = {mode:'pilot', limit:1, status:'halted', state:'unknown', reason:'control_path_failed', attempted:0, succeeded:0,
        parts:0,rows:0,writeDispatched:false,partWriterMaxMs:null,partP95Ms:null,partMaxMs:null,closeMs:null,waits:null,backlogStart:null,backlogEnd:null,backlogNet:null,
        pauseVerified:false,prefixReconciled:false,quarantineWriter:false}
    const work = join(root,'RUNNING'), lock = join(work,'BATCH')
    let lc, pc, claimFd, claimPath, batchFd, owns = false, retain = false
    const matchesFd = (file,fd) => { const s = lstatSync(file), bound = fstatSync(fd); return s.dev === bound.dev && s.ino === bound.ino }
    function ownedEmptyLock() {
        return matchesFd(lc.target,batchFd) && readdirSync(`/proc/self/fd/${batchFd}`).length === 0 &&
            readdirSync(`/proc/self/fd/${lc.fd}`).every(k => k === 'BATCH')
    }
    const pause = () => { try { latch(pc.target); fsyncSync(pc.fd) } catch { retain = true; throw new Error('control_path_failed') } }
    function stop(status, reason) { summary.status = status; summary.reason = reason }
    async function run() {
        checkLifecycle()
        lc = bindControl(lock); pc = bindControl(join(root,'PAUSE'))
        try { mkdirSync(lc.target,{mode:0o700}); owns = true }
        catch (e) { if (e.code !== 'EEXIST') throw e; return stop('locked','lock_exists') }
        batchFd = openSync(lc.target,constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW)
        if (paused(pc.target)) return stop('paused','pause_present')
        if (smallPreflightLock || Object.keys(smallSkips).some(r => sharedGateReasons.has(r))) return stop('skipped','small_gate_blocked')
        const at = now(), wall = utcNow(), day = new Date(wall).toISOString().slice(0,10)
        if (night !== undefined && day !== night) return stop('halted','worker_budget_exceeded')
        // Never spend a second day's quota under yesterday's fence. Leave tail
        // for disconnect, protocol delivery, topic report and systemd teardown.
        const tail = pilotReconcileMs + pilotControllerTailMs
        const deadlineMs = Math.floor(Math.min(workerBudgetMs-tail, at+pilotUsefulMs, at+(Date.parse(day+'T00:00:00Z')+86_400_000-wall)-tail))
        if (!Number.isFinite(at) || at < 0 || deadlineMs <= at) return stop('halted','worker_budget_exceeded')
        claimPath = `/proc/self/fd/${pc.fd}/PILOT-NIGHT-${day}`
        try { claimFd = openSync(claimPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600) }
        catch (e) { if (e.code !== 'EEXIST') throw e; return stop('halted','pilot_night_claimed') }
        fsyncSync(claimFd); fsyncSync(pc.fd)
        const control = {isPaused:async () => paused(pc.target), pause:async () => pause()}
        const {checkPilotReport,pilotNotLaunched} = await import('./retention-pilot-dispatch.mjs')
        if (await control.isPaused()) return stop('paused','pause_present')
        if (!(now() < deadlineMs) || new Date(utcNow()).toISOString().slice(0,10) !== day) return stop('halted','worker_budget_exceeded')
        checkLifecycle()
        summary.attempted = 1
        summary.parts = summary.rows = summary.writeDispatched = null // cannot infer effects without the worker's canonical receipt
        let pilot
        try { pilot = await execute({control,nowMs:now,deadlineMs,day,claimFd,batchFd}) } catch (error) {
            if (error !== pilotNotLaunched) throw error
            summary.attempted = summary.parts = summary.rows = 0
            summary.writeDispatched = false
            return stop('skipped','worker_not_launched') // claim remains spent
        }
        // The fixed worker's receipt is a strict projection, including the
        // service result on a verified stop. Never forward a raw exception.
        const checked = checkPilotReport(pilot)
        // A worker halt/unknown ACK is not a no-write attestation. Controller
        // summaries may be halted later, but do not trust such a child receipt.
        requireThat(checked.writeDispatched !== false || checked.status === 'skipped' || checked.status === 'completed' ||
            (checked.status === 'partial' && checked.reason === 'time_budget'))
        summary.pilot = checked // immutable worker evidence, even if a later cleanup or report fails
        Object.assign(summary,summary.pilot)
        checkLifecycle(); requireThat(matchesFd(claimPath,claimFd) && ownedEmptyLock())
        // A canonical, verified no-write refusal is final even if its ACK arrives late.
        if (summary.status === 'skipped') return
        if (summary.status !== 'halted' && !(now() < deadlineMs && new Date(utcNow()).toISOString().slice(0,10) === day)) {
            stop('halted','executor')
            if (summary.state === 'partial_verified') summary.state = 'unknown'
        }
        if (summary.status === 'halted' && summary.writeDispatched !== false) pause()
        if (paused(pc.target)) {
            summary.pauseVerified = true
            if (summary.status !== 'halted') stop('halted','paused')
        }
        if (summary.status === 'completed') summary.succeeded = 1
    }
    try {
        try { await run() } catch {
            stop('halted',summary.pilot?.status === 'halted' ? summary.pilot.reason : summary.attempted ? 'pilot_execution_failed' : 'control_path_failed')
            summary.pauseVerified = false // a prior worker observation isn't verification of the controller's latch
            if (summary.writeDispatched === false) retain = true // unsafe controls, but a known no-write cannot create PAUSE
            else if (owns && !retain) try { pause(); summary.pauseVerified = paused(pc.target) } catch { /* retain BATCH */ }
        }
        try { await report(structuredClone(summary)) } catch {
            // A lost topic acknowledgement is not evidence of a write. Fence
            // a small apply or a possible pilot write (true or unknown).
            if (owns && (smallApplyInvoked || summary.writeDispatched !== false)) try { pause() } catch { /* retain BATCH */ }
            throw new Error('report_failed')
        }
        return summary
    } finally {
        try {
            if (owns && (retain || batchFd === undefined || !ownedEmptyLock())) retainRunning()
            else if (owns) rmdirSync(lc.target)
        } catch { retainRunning(); throw new Error('unsafe_state') }
        finally { for (const fd of [batchFd,claimFd,pc?.fd,lc?.fd]) if (fd !== undefined) closeSync(fd) }
    }
}

/**
 * Sequential snapshot-file executor; gate must return true and execute must respect
 * its explicit mode (simulate = single-campaign command WITHOUT --apply). No retries.
 * postVerify must collect NEW live Ghost evidence and compare the scoped state hash.
 * report(summary) is awaited once under the lock (except contention/invalid setup).
 * limit is 1..100 (default 10). Return the same summary: status completed|paused|locked|halted, reason, mode, limit,
 * eligible, attempted (entered gate, includes gate skips), succeeded, skipped (manifest + runtime),
 * skips (reason => count), counts (successful proxy totals), receipts (allowlisted
 * fields + ghostVerified), stoppedCampaignSha256 (null if not campaign-specific).
 * A valid pending receipt survives a failed postcheck but is NOT counted as success.
 * All runners must share lockPath and pausePath. Atomic mkdir is nonblocking, no PID/
 * timeout takeover. Any existing lock (including a crash remnant) means no execution.
 * An uncertain apply creates the pause latch; if that fails the lock is retained.
 * Only remove a stale lock/latch manually AFTER stopping all runners, establishing
 * there is no live owner and independently reconciling any possibly committed scope.
 * deadlineMs is absolute in the performance.now() clock domain (zero = Node
 * startup), never a new 50-minute window at batch entry. A successful gate
 * that prepared resources must supply discardPrepared for refusal at dispatch.
 */
export async function runBatch({ manifest, mode, limit = 10, pausePath, lockPath, execute, gate, postVerify, report,
    deadlineMs = workerBudgetMs, now = () => performance.now(), discardPrepared = () => {}, onPreflightLock = () => {} }) {
    const summary = { mode: ['simulate', 'apply'].includes(mode) ? mode : null, limit: count(limit) ? limit : null,
        status: 'halted', reason: 'invalid_input', eligible: 0, attempted: 0, succeeded: 0, skipped: 0,
        skips: {}, counts: Object.fromEntries(tables.map(k => [k, 0])), receipts: [], stoppedCampaignSha256: null }
    let ownsLock = false, retainLock = false, applyInvoked = false, lockControl, pauseControl
    const halt = reason => { summary.status = 'halted'; summary.reason = reason }
    function pauseFurtherApplies() {
        try { latch(pauseControl.target) } catch { retainLock = true }
    }
    async function run() {
        requireThat(summary.mode && count(limit) && limit >= 1 && limit <= 100 && typeof report === 'function' &&
            Number.isFinite(deadlineMs) && deadlineMs >= 0 && typeof now === 'function' && typeof discardPrepared === 'function' &&
            typeof execute === 'function' && typeof gate === 'function' && (mode !== 'apply' || typeof postVerify === 'function'))
        const campaigns = campaignsFrom(manifest.campaigns)
        summary.eligible = campaigns.length
        requireThat(Array.isArray(manifest.skips))
        for (const { reason, count: n } of manifest.skips) {
            requireThat(typeof reason === 'string' && count(n))
            addSkip(summary, manifestReasons.has(reason) ? reason : 'other_manifest_skip', n)
        }
        // Ensure all possible aggregate additions are safe before invoking any callback.
        requireThat(count(summary.skipped + campaigns.length))
        const selected = campaigns.slice(0, limit)
        requireThat(tables.every(k => count(selected.reduce((n, c) => n + c.counts[k], 0))))
        summary.reason = 'control_path_failed'
        requireThat(lockPath !== pausePath)
        lockControl = bindControl(lockPath); pauseControl = bindControl(pausePath)
        try { mkdirSync(lockControl.target, { mode: 0o700 }); ownsLock = true } catch (error) {
            if (error.code !== 'EEXIST') throw error
            summary.status = 'locked'; summary.reason = 'lock_exists'; return
        }
        function checkPause() {
            if (!paused(pauseControl.target)) return false
            summary.status = 'paused'; summary.reason = 'pause_present'; return true
        }
        if (checkPause()) return
        const apply = mode === 'apply'
        function hasTime(required) {
            const at = now()
            return Number.isFinite(at) && at >= 0 && Math.min(deadlineMs, workerBudgetMs) - at >= required
        }
        for (const campaign of selected) {
            summary.stoppedCampaignSha256 = campaign.campaignSha256
            if (checkPause()) return
            if (apply && !campaignFits(campaign.counts)) { addSkip(summary, 'campaign_budget_exceeded', 1); continue }
            const reserve = dispatchReserveMs(campaign.counts, apply, summary.receipts.length)
            if (!hasTime(gateReserveMs + reserve)) { addSkip(summary, 'worker_budget_exceeded', 1); continue }
            ++summary.attempted
            try {
                if (await gate(campaign) !== true) { halt('gate_failed'); return }
            } catch (error) {
                const m = message(error), reason = preflightReasons.get(m) ?? (gateReasons.has(m) ? m : null)
                if (!reason) { halt('gate_failed'); return }
                addSkip(summary, reason, 1); continue
            }
            // No await on the dispatch path after these fresh PAUSE/time checks.
            // Only a successful gate can leave an owned snapshot for us to discard.
            const pauseAfterGate = checkPause()
            if (pauseAfterGate || !hasTime(reserve)) {
                try { await discardPrepared() } catch { halt('snapshot_cleanup_failed'); return }
                if (pauseAfterGate) return
                addSkip(summary, 'worker_budget_exceeded', 1); continue
            }
            let raw
            try {
                applyInvoked ||= mode === 'apply'
                raw = await execute(campaign, mode)
            } catch (error) {
                const failure = campaignFailure(error, campaign.counts.batches, apply), m = failure?.state, reason = preflightReasons.get(m)
                if (reason) {
                    // Preserve the legacy skip; only the pilot handoff consumes this shared red.
                    if (['1205','1213'].includes(failure.diagnostic?.code)) onPreflightLock()
                    addSkip(summary, reason, 1); continue
                }
                // Single-campaign refusal, not a receipt: no deletes, post-read or
                // successful counts. campaignFailure requires a mode-matched diagnostic.
                if (m === 'campaign_reserved') {
                    addSkip(summary, m, 1); continue
                }
                halt(['reservation_read_failed', 'reservation_write_failed', 'commit_unknown', 'delete_failed', 'committed_readback_failed'].includes(m) ? m : 'execution_failed')
                if (failure?.diagnostic) summary.diagnostic = failure.diagnostic // private journal; topic uses a separate projection
                // Even simulation cannot establish ownership when the journal is unreadable.
                if (apply || m === 'reservation_read_failed') pauseFurtherApplies()
                return
            }
            let receipt
            try { receipt = receiptFrom(raw, campaign, mode) } catch {
                halt('invalid_receipt'); if (mode === 'apply') pauseFurtherApplies(); return
            }
            const entry = { ...receipt, ghostVerified: false }
            summary.receipts.push(entry)
            if (mode === 'apply') {
                try { entry.ghostVerified = await postVerify(campaign, receipt) === true } catch { /* no raw errors */ }
                if (!entry.ghostVerified) { halt('ghost_readback_failed'); pauseFurtherApplies(); return }
            }
            ++summary.succeeded
            for (const k of tables) summary.counts[k] += campaign.counts[k]
        }
        summary.stoppedCampaignSha256 = null
        summary.status = 'completed'; summary.reason = null
    }
    try {
        try { await run() } catch { halt(summary.reason ?? 'batch_failed'); if (applyInvoked) pauseFurtherApplies() }
        if (typeof report === 'function') {
            try { await report(structuredClone(summary)) } catch {
                if (applyInvoked) pauseFurtherApplies()
                throw new Error('report_failed')
            }
        }
        return summary
    } finally {
        try {
            if (ownsLock && !retainLock) rmdirSync(lockControl.target)
        } catch { throw new Error('lock_release_failed') } finally {
            if (lockControl) closeSync(lockControl.fd)
            if (pauseControl) closeSync(pauseControl.fd)
        }
    }
}
