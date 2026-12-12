import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptySmallLane } from './fixtures/retention-small-lane.mjs'
import { runRoutine } from '../../scripts/retention-routine.mjs'
import { dispatchPilot, pilotTopicSummary } from '../../scripts/retention-pilot-dispatch.mjs'
import { reportParts } from '../../scripts/retention-ops.mjs'
import { runClaimedPilot } from '../../scripts/retention-large-pilot-worker.js'

// Real routine, filesystem claims/controls, restricted credential reader, live
// worker assembly, real gate combiner, service and executor. Replace external
// transports/inputs only. A refusal must still reach real service cleanup.
const io=vi.hoisted(()=>({adapters:[] as Record<string,unknown>[],clients:[] as object[],disposed:[] as object[],
    pool:{end:vi.fn(async()=>{})}, factory:vi.fn(), observe:vi.fn(async()=>({ok:false,reason:'lock_wait',waits:2})), recheck:vi.fn(()=>true), close:vi.fn(),
    approval:vi.fn((x:{proxy:object})=>({...x,expiresMs:Date.now()+600_000,planSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),campaignSha256:'c'.repeat(64),
        counts:{B:6,M:6,E:0,N:0},ghostTotals:{recipients:6,delivered:0,failed:0,opened:0}}))}))
vi.mock('mariadb',()=>({default:{createPool:vi.fn(()=>io.pool)}}))
vi.mock('@prisma/adapter-mariadb',()=>({PrismaMariaDb:class {constructor(sql:Record<string,unknown>){io.adapters.push(sql)}}}))
vi.mock('../../lib/generated/index.js',async original=>({...await original<typeof import('../../lib/generated/index.js')>(),PrismaClient:class {
    constructor(){io.clients.push(this)} async $disconnect(){io.disposed.push(this)}
    async $transaction(){throw Error('offline reconciliation unavailable')}
}}))
vi.mock('../../scripts/retention-pilot-inputs.mjs',()=>({loadPilotApproval:io.approval,recheckPilotApproval:io.recheck}))
vi.mock('../../scripts/retention-ops.mjs',async original=>({...await original<typeof import('../../scripts/retention-ops.mjs')>(),createPilotObserver:(...args:unknown[])=>{io.factory(...args);return {observe:io.observe,close:io.close}}}))
const clean:string[]=[]
afterEach(()=>{vi.useRealTimers();for(const root of clean.splice(0))rmSync(root,{recursive:true,force:true});vi.clearAllMocks();io.adapters.length=io.clients.length=io.disposed.length=0})
it.each(['clean','cleanup fails','invalid approval','expired approval'])('claimed live worker proves no DML and never replays: %s',async failure=>{
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2025-01-02T03:00:00Z'))
    const root=mkdtempSync(join(tmpdir(),'real-worker-'));clean.push(root)
    const creds=join(root,'credentials');mkdirSync(creds,{mode:0o700});writeFileSync(join(creds,'proxy-password'),'offline-special:@%\n',{mode:0o400})
    const env={RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply',RETENTION_LIMIT:'1',CREDENTIALS_DIRECTORY:creds,NUCLEO_SITE_ID:'site',
        NUCLEO_PROXY_DATABASE_NAME:'p',NUCLEO_PROXY_SERVER_UUID:'11111111-1111-1111-1111-111111111111',
        NUCLEO_GHOST_DATABASE_NAME:'g',NUCLEO_GHOST_SERVER_UUID:'22222222-2222-2222-2222-222222222222',DATABASE_URL:'ignored'}
    const report=vi.fn(async()=>{expect(existsSync(join(root,'RUNNING','BATCH'))).toBe(true)})
    const invalid = failure === 'invalid approval' || failure === 'expired approval'
    const reason = invalid ? 'approval_invalid' : 'lock_wait'
    const run=async(ctx: Parameters<typeof runClaimedPilot>[0])=>{
        const arm=vi.fn()
        // A cleanup fault after a proven no-write refusal cannot manufacture
        // write uncertainty, a PAUSE, or authorization for a second dispatch.
        if(failure==='invalid approval') io.approval.mockImplementationOnce(()=>{throw Error('private approval')})
        if(failure==='expired approval') {
            const valid=io.approval.getMockImplementation()!
            io.approval.mockImplementationOnce(x=>({...valid(x),expiresMs:Date.now()}))
        }
        if(failure==='cleanup fails') io.pool.end.mockImplementationOnce(async()=>{throw Error('private cleanup failure')})
        const receipt=await runClaimedPilot(ctx,arm)
        expect(receipt).toMatchObject({status:'skipped',reason,rows:0,parts:0,waits:invalid?null:2,writeDispatched:false,pauseVerified:false})
        if(invalid) expect(arm).not.toHaveBeenCalled()
        else expect(arm).toHaveBeenCalledExactlyOnceWith(600_100) // immutable approval wins over the parent interval
        const claim=join(root,'PILOT-NIGHT-'+ctx.day)
        expect(lstatSync(claim).ino).toBe(lstatSync(claim+'.started').ino)
        await expect(runClaimedPilot(ctx)).rejects.toThrow('pilot_worker_failed') // second child cannot reuse inherited FDs
        // Only replace the child transport; consume the actual worker's canonical wire receipt.
        return Reflect.apply(dispatchPilot,undefined,[ctx,()=>({status:0,signal:null,stderr:'',stdout:JSON.stringify(receipt)+'\n'})])
    }
    const res=await Reflect.apply(runRoutine,undefined,[['nightly'],env,{...emptySmallLane(root,env),root,report,now:()=>100,pilotWorker:run}])
    expect(res).toMatchObject({status:'skipped',reason,writeDispatched:false,pauseVerified:false,rows:0,parts:0,partP95Ms:null,closeMs:null,waits:invalid?null:2,succeeded:0})
    const [text] = reportParts(pilotTopicSummary(res))
    expect(text).toContain(`status=skipped state=not_started reason=${reason} parts=0 rows=0`)
    expect(text).not.toContain('private'); expect(text).toContain('writeDispatched=false')
    expect(res.small.status).toBe('completed')
    expect(report).toHaveBeenCalledTimes(2);expect(io.approval).toHaveBeenCalledOnce()
    expect(existsSync(join(root,'PAUSE'))).toBe(false);expect(existsSync(join(root,'RUNNING'))).toBe(false)
    if(invalid){expect(io.clients).toHaveLength(0);expect(io.observe).not.toHaveBeenCalled();return}
    expect(io.factory).toHaveBeenCalledWith(io.pool,expect.objectContaining({siteId:'site'}),{env})
    expect(io.recheck).toHaveBeenCalledOnce();expect(io.observe).toHaveBeenCalledOnce();expect(io.close).toHaveBeenCalledOnce();expect(io.clients).toHaveLength(2);expect(io.clients[0]).not.toBe(io.clients[1]);expect(io.disposed).toEqual(io.clients)
    expect(io.adapters).toHaveLength(2);for(const opts of io.adapters)expect(opts).toMatchObject({user:'newsletter_retention',host:'127.0.0.1',port:3306,
        password:'offline-special:@%',database:'p',connectionLimit:1,multipleStatements:false,cachingRsaPublicKey:'/etc/nucleo-retention/proxy-rsa-public.pem'})
    expect(io.pool.end).toHaveBeenCalledOnce()
})