// Parent protocol: no commands, paths, URLs, credentials or plan ids in argv.
// A single canonical receipt, NO stderr; a signal/timeout/dirty EOF is unknown.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { workerBudgetMs } from '../service/newsletter-retention-campaign-budget.mjs'
const fixed = file => fileURLToPath(new URL(file,import.meta.url))
const counts = ['parts','rows'], optional = ['partP95Ms','partMaxMs','closeMs','waits','backlogStart','backlogEnd']
const bools = ['pauseVerified','prefixReconciled','quarantineWriter']
const keys = ['mode','status','state','reason',...counts,...optional,'backlogNet',...bools]
const reasons = ['ok','queue','ingestion','latency','lock_wait','lock_error','telemetry','paused','row_budget','time_budget','scope','executor','commit_unknown']
function check(ok) { if (!ok) throw new Error('pilot_worker_failed') }
export function checkPilotReport(r) {
    const count = n => Number.isSafeInteger(n) && n >= 0
    check(r && Object.keys(r).length === keys.length && keys.every(k => Object.hasOwn(r,k)) && r.mode === 'pilot' && reasons.includes(r.reason) &&
        counts.every(k => count(r[k])) && r.parts <= r.rows && r.rows <= 10_000 && optional.every(k => r[k] === null || count(r[k])) &&
        r.backlogNet === (r.backlogStart === null || r.backlogEnd === null ? null : r.backlogStart-r.backlogEnd) && bools.every(k => typeof r[k] === 'boolean'))
    check((r.status === 'completed' && r.state === 'closed' && r.reason === 'ok') ||
        (r.status === 'partial' && r.state === 'partial_verified' && ['row_budget','time_budget'].includes(r.reason)) ||
        (r.status === 'halted' && ['unknown','closed','suspended'].includes(r.state) && r.reason !== 'ok'))
    check(r.status === 'halted' || (!r.pauseVerified && !r.quarantineWriter && !r.prefixReconciled))
    check(r.rows <= r.parts*100 && (r.partP95Ms === null) === (r.partMaxMs === null) &&
        (r.partMaxMs === null || (r.parts > 0 && r.partP95Ms <= r.partMaxMs)) && (r.status === 'halted' || !r.parts || r.partMaxMs !== null) &&
        (r.closeMs === null || r.state === 'closed') && (r.status === 'halted' || (r.waits === 0 && r.backlogNet !== null)) &&
        (r.reason !== 'lock_wait' || (count(r.waits) && r.waits > 0)))
    return Object.fromEntries(keys.map(k => [k,r[k]]))
}
// System-control refusals are not executor receipts. Use the existing topic
// vocabulary; retain the exact controller reason and worker receipt privately.
export function pilotTopicSummary(s) {
    if (s.reason === 'pilot_night_claimed') return {mode:'apply',status:'skipped',reason:'limit_reached',attempted:0,succeeded:0}
    if (['lock_exists','pause_present','worker_budget_exceeded','control_path_failed'].includes(s.reason)) {
        return {mode:'apply',status:s.status,reason:s.reason,attempted:0,succeeded:0}
    }
    if (s.reason === 'pilot_execution_failed' || (s.status === 'halted' && s.state === 'partial_verified')) {
        return {...s, mode:'pilot',status:'halted',reason:s.reason === 'paused' ? 'paused' : 'executor',
            state:s.state === 'partial_verified' ? 'unknown' : s.state}
    }
    return s
}
export function dispatchPilot({env,day,claimFd,batchFd,nowMs,deadlineMs},spawn = spawnSync) {
    const at = nowMs(), remaining = Math.floor(deadlineMs-at)
    check(Number.isSafeInteger(remaining) && remaining > 0 && remaining <= workerBudgetMs)
    // Linux CLOCK_MONOTONIC is shared across the two processes. Child startup
    // and approval loading consume time; the new process does not reset a budget.
    const until = Number(process.hrtime.bigint()/1_000_000n)+remaining
    const childEnv = {PATH:'/usr/bin:/bin',LANG:'C',NODE_ENV:'production'}
    const copy = ['INVOCATION_ID','RETENTION_LARGE_PILOT','RETENTION_MODE','RETENTION_LIMIT',
        'NUCLEO_SITE_ID','NUCLEO_PROXY_DATABASE_NAME','NUCLEO_PROXY_SERVER_UUID','NUCLEO_GHOST_DATABASE_NAME','NUCLEO_GHOST_SERVER_UUID',
        'AWS_REGION','SQS_REGION','AWS_PROFILE','NEWSLETTER_QUEUE','NEWSLETTER_NOTIFICATION_QUEUE','TRANSACTIONAL_NOTIFICATION_QUEUE',
        'CREDENTIALS_DIRECTORY','AWS_SHARED_CREDENTIALS_FILE']
    for (const k of copy) if (env[k] !== undefined) childEnv[k] = env[k]
    const result = spawn('/opt/nucleo-retention/bin/node',['--disable-warning=ExperimentalWarning','--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
        '--experimental-transform-types','--import',fixed('./retention-pilot-typescript.mjs'),fixed('./retention-large-pilot-worker.ts'),day,String(until)],{
        cwd:'/', env:childEnv, encoding:'utf8', stdio:['ignore','pipe','pipe',claimFd,batchFd], shell:false, maxBuffer:16_384,
        timeout:Math.max(1,Math.floor(workerBudgetMs-at-30_000)), killSignal:'SIGKILL'})
    check(!result.error && !result.signal && result.status === 0 && result.stderr === '')
    const receipt = JSON.parse(result.stdout)
    check(JSON.stringify(receipt)+'\n' === result.stdout)
    return checkPilotReport(receipt)
}
