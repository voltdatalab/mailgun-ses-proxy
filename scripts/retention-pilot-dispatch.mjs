// Parent protocol: no commands, paths, URLs, credentials or plan ids in argv.
// A single canonical receipt, NO stderr; a signal/timeout/dirty EOF is unknown.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pilotControllerTailMs, pilotReconcileMs, pilotUsefulMs, workerBudgetMs } from '../service/newsletter-retention-campaign-budget.mjs'
import { checkPilotReport, projectPilotReport } from '../service/newsletter-retention-pilot-report.mjs'
export { checkPilotReport }
const fixed = file => fileURLToPath(new URL(file,import.meta.url))
function check(ok) { if (!ok) throw new Error('pilot_worker_failed') }
// This marker is local to the parent; neither worker stdout nor errno text can supply it.
export const pilotNotLaunched = Symbol('pilot not launched')
// Controller refusals never have a worker receipt or measured telemetry.
// Preserve their pilot identity and exact reason, without inventing a legacy apply.
export function pilotTopicSummary(s) {
    if (['pilot_night_claimed','lock_exists','pause_present','worker_budget_exceeded','control_path_failed','worker_not_launched','small_gate_blocked'].includes(s.reason)) {
        check(s.attempted === 0 && s.succeeded === 0 && !s.pilot)
        return {mode:'pilot',status:s.status,reason:s.reason,attempted:0,succeeded:0}
    }
    if (s.reason === 'pilot_execution_failed' || (s.status === 'halted' && s.state === 'partial_verified')) {
        return projectPilotReport({...s, mode:'pilot',status:'halted',reason:s.reason === 'paused' ? 'paused' : !s.pilot ? 'receipt_unknown' : 'executor',
            state:['partial_verified','not_started'].includes(s.state) ? 'unknown' : s.state})
    }
    return projectPilotReport(s)
}
export function dispatchPilot({env,day,claimFd,batchFd,nowMs,deadlineMs},spawn = spawnSync) {
    const childEnv = {PATH:'/usr/bin:/bin',LANG:'C',NODE_ENV:'production'}
    const copy = ['INVOCATION_ID','RETENTION_LARGE_PILOT','RETENTION_MODE','RETENTION_LIMIT',
        'NUCLEO_SITE_ID','NUCLEO_PROXY_DATABASE_NAME','NUCLEO_PROXY_SERVER_UUID','NUCLEO_GHOST_DATABASE_NAME','NUCLEO_GHOST_SERVER_UUID',
        'AWS_REGION','SQS_REGION','AWS_PROFILE','NEWSLETTER_QUEUE','NEWSLETTER_NOTIFICATION_QUEUE','TRANSACTIONAL_NOTIFICATION_QUEUE',
        'CREDENTIALS_DIRECTORY','AWS_SHARED_CREDENTIALS_FILE']
    for (const k of copy) if (env[k] !== undefined) childEnv[k] = env[k]
    const sharedNow = Number(process.hrtime.bigint()/1_000_000n)
    const at = nowMs(), remaining = Math.floor(deadlineMs-at)
    if (!(Number.isSafeInteger(remaining) && remaining > 0 && remaining <= pilotUsefulMs &&
        deadlineMs + pilotReconcileMs + pilotControllerTailMs <= workerBudgetMs)) throw pilotNotLaunched
    // Linux CLOCK_MONOTONIC is shared across the two processes. Child startup
    // and approval loading consume time; the new process does not reset a budget.
    const until = sharedNow+remaining
    const result = spawn('/opt/nucleo-retention/bin/node',['--disable-warning=ExperimentalWarning','--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
        '--experimental-transform-types','--import',fixed('./retention-pilot-typescript.mjs'),fixed('./retention-large-pilot-worker.ts'),day,String(until)],{
        cwd:'/', env:childEnv, encoding:'utf8', stdio:['ignore','pipe','pipe',claimFd,batchFd], shell:false, maxBuffer:16_384,
        timeout:remaining+pilotReconcileMs, killSignal:'SIGKILL'})
    // Only the OS's failure to exec the fixed binary proves no launch. A timeout,
    // signal, arbitrary thrown error or dirty/missing receipt cannot prove zero.
    if (result.pid === 0 && result.status === null && result.signal === null && ['ENOENT','EACCES','ENOEXEC'].includes(result.error?.code)) throw pilotNotLaunched
    check(!result.error && !result.signal && result.status === 0 && result.stderr === '')
    let receipt
    try { receipt = JSON.parse(result.stdout) } catch { throw new Error('pilot_worker_failed') }
    check(JSON.stringify(receipt)+'\n' === result.stdout)
    return checkPilotReport(receipt)
}
