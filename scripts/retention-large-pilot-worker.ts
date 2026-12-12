// Exact child of retention-pilot-dispatch. No CLI/URL/credential/root overrides.
import { writeSync } from 'node:fs'
import type { PilotReport } from '../service/newsletter-retention-large-pilot.js'
import { pins, proxyOptions } from './retention-routine.mjs'
import { pilotReconcileMs, pilotUsefulMs } from '../service/newsletter-retention-campaign-budget.mjs'
import { freshPilotGate, ghostSource, pilotWindow, workerControl } from './retention-pilot-live.mjs'
import { checkPilotReport } from './retention-pilot-dispatch.mjs'

const ROOT = '/var/lib/nucleo-retention'
function check(ok: unknown): asserts ok { if (!ok) throw new Error('pilot_worker_failed') }
async function main(): Promise<PilotReport> {
    const env = process.env, [day,until] = process.argv.slice(2)
    const nowMs = () => Number(process.hrtime.bigint()/BigInt(1_000_000)), deadlineMs = Number(until)
    check(process.argv.length === 4 && env.RETENTION_LARGE_PILOT === '1' && env.RETENTION_MODE === 'apply' && env.RETENTION_LIMIT === '1' &&
        day === new Date().toISOString().slice(0,10) && String(deadlineMs) === until && Number.isSafeInteger(deadlineMs) && deadlineMs > nowMs() &&
        deadlineMs-nowMs() <= pilotUsefulMs && /^\/run\/credentials\/nucleo-retention-worker@[0-9a-f]{32}-nightly\.service$/.test(env.CREDENTIALS_DIRECTORY ?? ''))
    // Parent independently enforces the outer interval, even if this event
    // loop stalls. A shorter approval also bounds this child's reconciliation.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        return await runClaimedPilot({root:ROOT,env,day,claimFd:3,batchFd:4,nowMs,deadlineMs}, until => {
            timer = setTimeout(() => process.exit(1), Math.max(1,until+pilotReconcileMs-nowMs())).unref()
        })
    } finally { clearTimeout(timer) }
}
// CLI never accepts this context, even a state-root switch. Programmatic
// integration exercises the same factory and lease checks with fixture I/O.
export async function runClaimedPilot({root,env,day,claimFd,batchFd,nowMs,deadlineMs}:{root:string;env:NodeJS.ProcessEnv;day:string;
    claimFd:number;batchFd:number;nowMs:()=>number;deadlineMs:number}, armStop?: (until:number) => void): Promise<PilotReport> {
    check(env.RETENTION_LARGE_PILOT === '1' && env.RETENTION_MODE === 'apply' && env.RETENTION_LIMIT === '1')
    const control = workerControl(root,day,claimFd,batchFd)
    check(!await control.isPaused()); control.start()
    const {loadPilotApproval,readPilotTelemetry} = await import('./retention-pilot-inputs.mjs')
    const config = pins(env), approval = loadPilotApproval({root,env,...config})
    const window = pilotWindow({day,expiresMs:approval.expiresMs,deadlineMs,nowMs})
    armStop?.(window.deadlineMs)
    const [{default:mariadb},{PrismaMariaDb},{PrismaClient},{operationalGate},{runLargePilotNight}] = await Promise.all([
        import('mariadb'),import('@prisma/adapter-mariadb'),import('../lib/generated/index.js'),
        import('./retention-ops.mjs'),import('../service/newsletter-retention-large-pilot.js')])
    const sql = proxyOptions(env), create = () => new PrismaClient({adapter:new PrismaMariaDb({...sql})})
    const ghost = ghostSource(root,{...config.ghost,campaignSha256:approval.campaignSha256,expected:approval.ghostTotals})
    const writer = create(), reader = create(), pool = mariadb.createPool({...sql})
    const gate = freshPilotGate({pool,env,root,approval,control,observe:operationalGate,telemetry:readPilotTelemetry})
    let receipt: PilotReport | undefined
    try {
        check(!await control.isPaused() && nowMs() < window.deadlineMs && window.authorized())
        receipt = await runLargePilotNight({writer,reader,proxyPins:config.proxy,planSha256:approval.planSha256,
            manifestSha256:approval.manifestSha256,campaignSha256:approval.campaignSha256,expectedCounts:approval.counts,
            ghost,control,gate,nowMs,...window})
    } finally {
        // Executor consumes/disposes the dedicated writer, including ambiguity.
        // Never retry a failed writer disconnect; exit this process. No client
        // escapes to another night. Preserve measured receipts on cleanup halt.
        const tasks = [async () => ghost.cleanup(),async () => reader.$disconnect(),async () => pool.end()]
        if (!receipt) tasks.push(async () => writer.$disconnect())
        let timer: ReturnType<typeof setTimeout> | undefined
        const closed = await Promise.race([Promise.allSettled(tasks.map(fn => fn())).then(results => results.every(r => r.status === 'fulfilled')),
            new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false),5000) })]).finally(() => clearTimeout(timer))
        if (!closed || (receipt && receipt.status !== 'halted' && !(window.authorized() && nowMs() < window.deadlineMs))) {
            let paused = false
            try { await control.pause(); paused = await control.isPaused() === true } catch { /* no verified cleanup latch */ }
            check(receipt)
            if (receipt.status !== 'halted') { receipt.status = 'halted'; receipt.reason = 'executor' }
            receipt.pauseVerified = paused
            if (receipt.state === 'partial_verified') receipt.state = 'unknown'
        }
    }
    return receipt
}
if (import.meta.main) {
    process.umask(0o077)
    void main().then(report => {
        writeSync(1,JSON.stringify(checkPilotReport(report))+'\n'); process.exit(0)
    }).catch(() => { writeSync(2,'{"state":"pilot_worker_failed"}\n'); process.exit(1) })
}
