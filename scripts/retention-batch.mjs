import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, rmdirSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

const tables = ['batches', 'messages', 'errors', 'notifications']
const ghostFields = ['recipients', 'delivered', 'failed', 'opened']
const hash = value => typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/.test(value)
const count = value => Number.isSafeInteger(value) && value >= 0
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
    ['preflight_failed', 'preflight_failed'],
    ['preflight_failed: Ghost parity', 'ghost_parity'],
    ['preflight_failed: database identity or schema', 'database_identity_or_schema'],
    ['preflight_failed: scope, count, age or correlation', 'scope_count_age_or_correlation'],
])
const queueRoles = ['newsletter', 'newsletterNotifications', 'transactionalNotifications']
const gateReasons = new Set([...preflightReasons.values(), 'queue_busy', 'queue_gate', 'recent_batches',
    'database_unavailable', 'queue_config_invalid', 'newsletter_nonempty', 'newsletter_notifications_over_limit',
    ...queueRoles.flatMap(k => [`${k}_unavailable`, `${k}Dlq_unavailable`, `${k}Dlq_nonempty`]),
    'operational_gate_failed', 'ghost_read_failed', 'ghost_unavailable', 'ghost_mismatch', 'count_drift', 'too_recent', 'ambiguous_scope', 'scope_mismatch'])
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

/**
 * Sequential snapshot-file executor; gate must return true and execute must respect
 * its explicit mode (simulate = single-campaign command WITHOUT --apply). No retries.
 * postVerify must collect NEW live Ghost evidence and compare the scoped state hash.
 * report(summary) is awaited once under the lock (except contention/invalid setup).
 * limit is 1..100 (default 10). Return the same summary: status completed|paused|locked|halted, reason, mode, limit,
 * eligible, attempted (includes gate skips), succeeded, skipped (manifest + runtime),
 * skips (reason => count), counts (successful proxy totals), receipts (allowlisted
 * fields + ghostVerified), stoppedCampaignSha256 (null if not campaign-specific).
 * A valid pending receipt survives a failed postcheck but is NOT counted as success.
 * All runners must share lockPath and pausePath. Atomic mkdir is nonblocking, no PID/
 * timeout takeover. Any existing lock (including a crash remnant) means no execution.
 * An uncertain apply creates the pause latch; if that fails the lock is retained.
 * Only remove a stale lock/latch manually AFTER stopping all runners, establishing
 * there is no live owner and independently reconciling any possibly committed scope.
 */
export async function runBatch({ manifest, mode, limit = 10, pausePath, lockPath, execute, gate, postVerify, report }) {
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
        for (const campaign of selected) {
            summary.stoppedCampaignSha256 = campaign.campaignSha256
            if (checkPause()) return
            ++summary.attempted
            try {
                if (await gate(campaign) !== true) { halt('gate_failed'); return }
            } catch (error) {
                const m = message(error), reason = preflightReasons.get(m) ?? (gateReasons.has(m) ? m : null)
                if (!reason) { halt('gate_failed'); return }
                addSkip(summary, reason, 1); continue
            }
            if (checkPause()) return // deliberately no await between this check and dispatch
            let raw
            try {
                applyInvoked ||= mode === 'apply'
                raw = await execute(campaign, mode)
            } catch (error) {
                const m = message(error), reason = preflightReasons.get(m)
                if (reason) { addSkip(summary, reason, 1); continue }
                halt(['commit_unknown', 'delete_failed', 'committed_readback_failed'].includes(m) ? m : 'execution_failed')
                if (mode === 'apply') pauseFurtherApplies()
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
