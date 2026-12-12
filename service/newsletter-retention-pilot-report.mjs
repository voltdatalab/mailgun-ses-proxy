// Data-only schema shared by the child protocol and the allowlisted topic renderer.
const counts = ['parts','rows'], optional = ['partP95Ms','partMaxMs','closeMs','waits','backlogStart','backlogEnd']
const bools = ['pauseVerified','prefixReconciled','quarantineWriter']
const keys = ['mode','status','state','reason',...counts,...optional,'backlogNet',...bools]
const reasons = ['ok','queue','ingestion','latency','lock_wait','lock_error','telemetry','paused','row_budget','time_budget','scope','executor','commit_unknown']
function check(ok) { if (!ok) throw new Error('pilot_worker_failed') }
export function checkPilotReport(r) {
    const count = n => Number.isSafeInteger(n) && n >= 0
    check(r && Object.keys(r).length === keys.length && keys.every(k => Object.hasOwn(r,k)) && r.mode === 'pilot')
    if (r.reason === 'receipt_unknown') {
        check(r.status === 'halted' && r.state === 'unknown' && [...counts,...optional,'backlogNet'].every(k => r[k] === null) &&
            typeof r.pauseVerified === 'boolean' && r.prefixReconciled === false && r.quarantineWriter === false)
        return Object.fromEntries(keys.map(k => [k,r[k]]))
    }
    check(reasons.includes(r.reason) && counts.every(k => count(r[k])) && r.parts <= r.rows && r.rows <= 10_000 && optional.every(k => r[k] === null || count(r[k])) &&
        r.backlogNet === (r.backlogStart === null || r.backlogEnd === null ? null : r.backlogStart-r.backlogEnd) && bools.every(k => typeof r[k] === 'boolean'))
    check((r.status === 'completed' && r.state === 'closed' && r.reason === 'ok') ||
        (r.status === 'partial' && r.state === 'partial_verified' && ['row_budget','time_budget'].includes(r.reason)) ||
        (r.status === 'halted' && ['unknown','closed','suspended'].includes(r.state) && !['ok','row_budget','time_budget'].includes(r.reason)))
    check(r.status === 'halted' || (!r.pauseVerified && !r.quarantineWriter && !r.prefixReconciled))
    check(r.rows <= r.parts*100 && (r.partP95Ms === null) === (r.partMaxMs === null) &&
        (r.partMaxMs === null || (r.parts > 0 && r.partP95Ms <= r.partMaxMs)) && (r.status === 'halted' || !r.parts || r.partMaxMs !== null) &&
        (r.closeMs === null || r.state === 'closed') && (r.status === 'halted' || (r.waits === 0 && r.backlogNet !== null)) &&
        (r.reason !== 'lock_wait' || (count(r.waits) && r.waits > 0)))
    return Object.fromEntries(keys.map(k => [k,r[k]]))
}

export function projectPilotReport(summary) {
    // Topic summaries include controller-only fields; ignore them, never stringify them.
    return checkPilotReport(Object.fromEntries(keys.map(k => [k,
        bools.includes(k) && !Object.hasOwn(summary,k) ? false : summary[k]])))
}
