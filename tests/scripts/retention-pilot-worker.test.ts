import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runRoutine } from '../../scripts/retention-routine.mjs'
import { runClaimedPilot } from '../../scripts/retention-large-pilot-worker.js'

// Real routine, filesystem claims/controls, restricted credential reader, live
// worker assembly, real gate combiner, service and executor. Replace external
// transports/inputs only. A refusal must still reach real service cleanup.
const io=vi.hoisted(()=>({adapters:[] as Record<string,unknown>[],clients:[] as object[],disposed:[] as object[],
    pool:{end:vi.fn(async()=>{})}, observe:vi.fn(async()=>({ok:true})), telemetry:vi.fn(()=>({ok:false,reason:'latency',waits:0,backlog:123})),
    approval:vi.fn((x:{proxy:object})=>({...x,expiresMs:Date.now()+600_000,planSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),campaignSha256:'c'.repeat(64),
        counts:{B:6,M:6,E:0,N:0},ghostTotals:{recipients:6,delivered:0,failed:0,opened:0}}))}))
vi.mock('mariadb',()=>({default:{createPool:vi.fn(()=>io.pool)}}))
vi.mock('@prisma/adapter-mariadb',()=>({PrismaMariaDb:class {constructor(sql:Record<string,unknown>){io.adapters.push(sql)}}}))
vi.mock('../../lib/generated/index.js',async original=>({...await original<typeof import('../../lib/generated/index.js')>(),PrismaClient:class {
    constructor(){io.clients.push(this)} async $disconnect(){io.disposed.push(this)}
    async $transaction(){throw Error('offline reconciliation unavailable')}
}}))
vi.mock('../../scripts/retention-pilot-inputs.mjs',()=>({loadPilotApproval:io.approval,readPilotTelemetry:io.telemetry}))
vi.mock('../../scripts/retention-ops.mjs',()=>({operationalGate:io.observe}))
const clean:string[]=[]
afterEach(()=>{vi.useRealTimers();for(const root of clean.splice(0))rmSync(root,{recursive:true,force:true});vi.clearAllMocks();io.adapters.length=io.clients.length=io.disposed.length=0})
it.each(['clean','latch fails','latch readback fails'])('claimed live worker retains its latency receipt and never replays: %s',async failure=>{
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2025-01-02T03:00:00Z'))
    const root=mkdtempSync(join(tmpdir(),'real-worker-'));clean.push(root)
    const creds=join(root,'credentials');mkdirSync(creds,{mode:0o700});writeFileSync(join(creds,'proxy-password'),'offline-special:@%\n',{mode:0o400})
    const env={RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply',RETENTION_LIMIT:'1',CREDENTIALS_DIRECTORY:creds,NUCLEO_SITE_ID:'site',
        NUCLEO_PROXY_DATABASE_NAME:'p',NUCLEO_PROXY_SERVER_UUID:'11111111-1111-1111-1111-111111111111',
        NUCLEO_GHOST_DATABASE_NAME:'g',NUCLEO_GHOST_SERVER_UUID:'22222222-2222-2222-2222-222222222222',DATABASE_URL:'ignored'}
    const report=vi.fn(async()=>{expect(existsSync(join(root,'RUNNING','BATCH'))).toBe(true)})
    const run=async(ctx: Parameters<typeof runClaimedPilot>[0])=>{
        const arm=vi.fn()
        // Fault after the executor has already returned a known receipt. The first
        // rename prevents opening PAUSE; the second breaks its lease readback.
        const target=failure==='latch fails'?root:join(root,'PILOT-NIGHT-'+ctx.day+'.started'), moved=target+'.moved'
        if(failure!=='clean') io.pool.end.mockImplementationOnce(async()=>{renameSync(target,moved);throw Error('private cleanup failure')})
        const receipt=await runClaimedPilot(ctx,arm).finally(()=>{if(existsSync(moved))renameSync(moved,target)})
        expect(receipt).toMatchObject({status:'halted',reason:'latency',rows:0,parts:0,backlogEnd:123,pauseVerified:failure==='clean'})
        expect(arm).toHaveBeenCalledExactlyOnceWith(600_100) // immutable approval wins over the parent interval
        const claim=join(root,'PILOT-NIGHT-'+ctx.day)
        expect(lstatSync(claim).ino).toBe(lstatSync(claim+'.started').ino)
        await expect(runClaimedPilot(ctx)).rejects.toThrow('pilot_worker_failed') // second child cannot reuse inherited FDs
        return receipt
    }
    const res=await Reflect.apply(runRoutine,undefined,[['nightly'],env,{root,report,now:()=>100,pilotWorker:run}])
    expect(res).toMatchObject({status:'halted',reason:'latency',pauseVerified:true,rows:0,parts:0,partP95Ms:null,closeMs:null,backlogEnd:123,succeeded:0})
    expect(res.pilot.pauseVerified).toBe(failure==='clean') // parent independently verifies its own latch
    expect(report).toHaveBeenCalledOnce();expect(io.approval).toHaveBeenCalledOnce();expect(io.observe).toHaveBeenCalledWith(io.pool,'site',{env})
    expect(io.telemetry).toHaveBeenCalledOnce();expect(io.clients).toHaveLength(2);expect(io.clients[0]).not.toBe(io.clients[1]);expect(io.disposed).toEqual(io.clients)
    expect(io.adapters).toHaveLength(2);for(const opts of io.adapters)expect(opts).toMatchObject({user:'newsletter_retention',host:'127.0.0.1',port:3306,
        password:'offline-special:@%',database:'p',connectionLimit:1,multipleStatements:false,cachingRsaPublicKey:'/etc/nucleo-retention/proxy-rsa-public.pem'})
    expect(io.pool.end).toHaveBeenCalledOnce();expect(existsSync(join(root,'PAUSE'))).toBe(true);expect(existsSync(join(root,'RUNNING'))).toBe(false)
})
