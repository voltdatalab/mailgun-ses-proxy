// Exact child of retention-pilot-dispatch. No CLI/URL/credential/root overrides.
import { writeSync } from 'node:fs'
import type { PilotReport } from '../service/newsletter-retention-large-pilot.js'
import { pins, proxyOptions } from './retention-routine.mjs'
import { pilotReconcileMs, pilotUsefulMs } from '../service/newsletter-retention-campaign-budget.mjs'
import { freshPilotGate, ghostSource, PilotApprovalInvalid, pilotWindow, workerControl } from './retention-pilot-live.mjs'
import { checkPilotReport } from './retention-pilot-dispatch.mjs'

const ROOT = '/var/lib/nucleo-retention'
function check(ok: unknown): asserts ok { if (!ok) throw new Error('pilot_worker_failed') }
async function main(): Promise<PilotReport> {
    const env = process.env, [day,until] = process.argv.slice(2)
    const nowMs = () => Number(process.hrtime.bigint()) / 1_000_000, deadlineMs = Number(until)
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
    // Replay/invalid claim is not proof that another worker never wrote.
    try { control.start() } catch { throw new Error('pilot_worker_failed') }
    const skipped = (reason: 'executor' | 'paused' | 'approval_invalid'): PilotReport => ({ mode:'pilot',status:'skipped',state:'not_started',reason,
        parts:0,rows:0,writeDispatched:false,partWriterMaxMs:null,partP95Ms:null,partMaxMs:null,closeMs:null,
        waits:null,backlogStart:null,backlogEnd:null,backlogNet:null,pauseVerified:false,prefixReconciled:false,quarantineWriter:false })
    const tasks: (() => Promise<void>)[] = []
    let receipt: PilotReport | undefined, handedOff = false, window: ReturnType<typeof pilotWindow> | undefined
    try {
        if (await control.isPaused()) return skipped('paused')
        const {loadPilotApproval,recheckPilotApproval} = await import('./retention-pilot-inputs.mjs')
        const config = pins(env)
        let approval: ReturnType<typeof loadPilotApproval>
        try { approval = loadPilotApproval({root,env,...config,day}) } catch { return skipped('approval_invalid') }
        window = pilotWindow({day,expiresMs:approval.expiresMs,deadlineMs,nowMs})
        armStop?.(window.deadlineMs)
        const [{default:mariadb},{PrismaMariaDb},{PrismaClient},{createPilotObserver},{runLargePilotNight}] = await Promise.all([
            import('mariadb'),import('@prisma/adapter-mariadb'),import('../lib/generated/index.js'),
            import('./retention-ops.mjs'),import('../service/newsletter-retention-large-pilot.js')])
        const sql = proxyOptions(env), create = () => new PrismaClient({adapter:new PrismaMariaDb({...sql})})
        const ghost = ghostSource(root,{...config.ghost,campaignSha256:approval.campaignSha256,expected:approval.ghostTotals})
        tasks.push(async () => ghost.cleanup())
        const writer = create(); tasks.push(async () => { if (!handedOff) await writer.$disconnect() })
        const reader = create(); tasks.push(async () => reader.$disconnect())
        const pool = mariadb.createPool({...sql}); tasks.push(async () => { await pool.end() })
        const observer = createPilotObserver(pool,approval.proxy,{env}); tasks.unshift(async () => observer.close())
        const gate = freshPilotGate({root,approval,control,recheck:recheckPilotApproval,observe:observer.observe})
        if (!window.authorized()) throw new PilotApprovalInvalid()
        check(nowMs() < window.deadlineMs)
        handedOff = true // only the executor can attest to no dispatch after this point
        receipt = await runLargePilotNight({writer,reader,proxyPins:config.proxy,planSha256:approval.planSha256,
            manifestSha256:approval.manifestSha256,campaignSha256:approval.campaignSha256,expectedCounts:approval.counts,
            ghost,control,gate,nowMs,...window,recheckBeforeWrite:() => recheckPilotApproval({root,approval})})
    } catch (error) {
        if (handedOff) throw new Error('pilot_worker_failed') // no trustworthy receipt: launcher latches, never retries
        receipt = skipped(error instanceof PilotApprovalInvalid ? 'approval_invalid' : 'executor')
    } finally {
        let timer: ReturnType<typeof setTimeout> | undefined
        const closed = await Promise.race([Promise.allSettled(tasks.map(fn => fn())).then(results => results.every(r => r.status === 'fulfilled')),
            new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false),5000) })]).finally(() => clearTimeout(timer))
        const success = receipt && (receipt.status === 'completed' || receipt.status === 'partial')
        const expired = success && window && !window.authorized()
        if (receipt && (!closed || (success && (expired || !window || !(nowMs() < window.deadlineMs))))) {
            if (receipt.writeDispatched === false) {
                if (receipt.status !== 'skipped') receipt = skipped(expired ? 'approval_invalid' : 'executor')
            } else {
                let paused = false
                try { await control.pause(); paused = await control.isPaused() === true } catch { /* no verified cleanup latch */ }
                if (receipt.status !== 'halted') { receipt.status = 'halted'; receipt.reason = expired ? 'approval_invalid' : 'executor' }
                receipt.pauseVerified = paused
                if (receipt.state === 'partial_verified') receipt.state = 'unknown'
            }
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