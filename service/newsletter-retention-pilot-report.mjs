// Data-only schema shared by the child protocol and the allowlisted topic renderer.
const counts = ['parts','rows'], optional = ['partP95Ms','partMaxMs','partWriterMaxMs','closeMs','waits','backlogStart','backlogEnd']
const bools = ['pauseVerified','prefixReconciled','quarantineWriter']
const keys = ['mode','status','state','reason',...counts,...optional,'backlogNet','writeDispatched',...bools]
const proofReasons = ['approval_invalid','plan_suspended','ghost_mismatch','sealed_residual_drift']
const reasons = [...proofReasons,'ok','queue','ingestion','lock_wait','lock_error','gate_unavailable','delete_slow','paused','row_budget','time_budget','scope','executor','commit_unknown']
function check(ok) { if (!ok) throw new Error('pilot_worker_failed') }
export function checkPilotReport(r) {
    const count = n => Number.isSafeInteger(n) && n >= 0
    check(r && Object.keys(r).length === keys.length && keys.every(k => Object.hasOwn(r,k)) && r.mode === 'pilot')
    if (r.reason === 'receipt_unknown') {
        check(r.status === 'halted' && r.state === 'unknown' && [...counts,...optional,'backlogNet'].every(k => r[k] === null) &&
            r.writeDispatched === null && typeof r.pauseVerified === 'boolean' && r.prefixReconciled === false && r.quarantineWriter === false)
        return Object.fromEntries(keys.map(k => [k,r[k]]))
    }
    const known = count(r.parts) && count(r.rows) && r.parts <= r.rows && r.rows <= 10_000 && r.rows <= r.parts*100
    const uncertain = r.parts === null && r.rows === null && r.status === 'halted' && r.writeDispatched && !r.prefixReconciled
    check(reasons.includes(r.reason) && (known || uncertain) && optional.every(k => r[k] === null || count(r[k])) &&
        ['backlogStart','backlogEnd','backlogNet'].every(k => r[k] === null) &&
        typeof r.writeDispatched === 'boolean' && bools.every(k => typeof r[k] === 'boolean'))
    const skipped = r.status === 'skipped' && r.state === 'not_started' && !r.writeDispatched &&
        [...proofReasons,'queue','ingestion','lock_wait','lock_error','gate_unavailable','paused','scope','executor'].includes(r.reason) &&
        !r.pauseVerified && !r.prefixReconciled
    check(skipped || (r.status === 'completed' && r.state === 'closed' && r.reason === 'ok') ||
        (r.status === 'partial' && r.state === 'partial_verified' && ['row_budget','time_budget'].includes(r.reason)) ||
        (r.status === 'halted' && ['unknown','closed','suspended'].includes(r.state) && !['ok','row_budget','time_budget'].includes(r.reason)))
    check(skipped || r.status === 'halted' || (!r.pauseVerified && !r.quarantineWriter && !r.prefixReconciled && r.waits === 0))
    check(r.writeDispatched || (r.parts === 0 && r.rows === 0 && ['partMaxMs','partP95Ms','partWriterMaxMs','closeMs'].every(k => r[k] === null)))
    check((r.partP95Ms === null) === (r.partMaxMs === null) &&
        (r.partMaxMs === null || ((uncertain || r.parts > 0) && r.partP95Ms <= r.partMaxMs)) &&
        (r.status === 'halted' || !r.parts || (r.partMaxMs !== null && r.partWriterMaxMs !== null)) &&
        (r.partWriterMaxMs === null || r.status === 'halted' || (r.parts > 0 && r.partWriterMaxMs <= 2000 && r.partWriterMaxMs <= r.partMaxMs)) &&
        (r.reason !== 'delete_slow' || (r.partWriterMaxMs > 2000 && r.parts > 0)) &&
        (r.closeMs === null || r.state === 'closed') && (r.reason !== 'lock_wait' || (count(r.waits) && r.waits > 0)))
    return Object.fromEntries(keys.map(k => [k,r[k]]))
}

export function projectPilotReport(summary) {
    // Topic summaries include controller-only fields; ignore them, never stringify them.
    return checkPilotReport(Object.fromEntries(keys.map(k => [k,
        bools.includes(k) && !Object.hasOwn(summary,k) ? false : summary[k]])))
}