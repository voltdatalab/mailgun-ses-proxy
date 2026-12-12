import { afterEach, expect, it, vi } from 'vitest'
import { renameSync } from 'node:fs'
import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrismaClient } from '../../lib/generated/index.js'
import { resumePausedPilot } from '../../scripts/retention-pilot-resume.js'
import { underResumeLease } from '../../scripts/retention-pilot-resume-lock.mjs'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { assertLargeResidual } from '../../service/newsletter-retention-large-residual.js'
import { applyLargeJournalPart, persistLargePlan, readLargeJournal, suspendLargeJournal } from '../../service/newsletter-retention-large-journal.js'
import { Model, batchId, created, fixture, hash, identity, mark, siteId } from '../service/newsletter-retention-large-journal-model.js'

vi.mock('../../service/newsletter-retention-large-residual.js',()=>({assertLargeResidual:vi.fn()}))
const clean:string[]=[]
afterEach(async()=>{vi.resetAllMocks();await Promise.all(clean.splice(0).map(path=>rm(path,{recursive:true,force:true})))})
async function scenario() {
    const w=new Model(), r=new Model(), root=await mkdtemp(join(tmpdir(),'manual-only-')); clean.push(root)
    const pause=join(root,'PAUSE'); await writeFile(pause,'',{mode:0o600}); const ino=(await stat(pause)).ino
    r.sessionId=BigInt(2); r.now=w.now=new Date(Date.now()-1000)
    const campaignSha256=hash(batchId), totals={recipients:1,delivered:1,opened:0,failed:0}
    const pins={campaignSha256,databaseName:'ghost',serverUuid:'g-id',expected:totals}
    const recipients=[{digest:hash('one recipient'),deliveredAt:created.toISOString(),failedAt:null,openedAt:null}]
    const manifestBytes=Buffer.from(JSON.stringify({version:1,siteId,...identity,createdAtUtc:'2025-04-01T00:00:00.000Z',cutoffUtc:'2025-01-01T00:00:00.000Z',
        skips:[],campaigns:[{campaignSha256,counts:{batches:1,messages:2,errors:0,notifications:0},ghost:totals}]})+'\n')
    const plan=fixture(manifestBytes.toString(),ghostStateSha256(pins,{totals,recipients}),undefined,true)
    const collect=vi.fn(async()=>{
        const path=join(root,'RUNNING','BATCH','ghost-fixture.json'); await writeFile(path,JSON.stringify({version:1,campaignSha256,
            databaseName:pins.databaseName,serverUuid:pins.serverUuid,totals,recipients,readAtUtc:new Date().toISOString()}),{mode:0o600,flag:'wx'});return path
    })
    await persistLargePlan(w,plan); await applyLargeJournalPart(w,plan,1,mark); await suspendLargeJournal(w,plan,0)
    const before=(await readLargeJournal(w,plan.planSha256))!; w.transactions.length=0
    const reader={$transaction(...args:Parameters<Model['$transaction']>) {r.state=structuredClone(w.state);return r.$transaction(...args)}} as unknown as PrismaClient
    const approval={campaignSha256,planSha256:plan.planSha256,manifestSha256:hash(manifestBytes.toString()),proxy:{siteId,...identity},ghost:pins,
        ghostTotals:totals,counts:{B:1,M:2,E:0,N:0},stateVersion:1,committedParts:1,receiptSha256:hash(JSON.stringify(before.receipts))}
    const hooks={afterGuard:()=>{}}
    const run=()=>underResumeLease(root,hash('decision'),async(guard:()=>void)=>{
        try { return await resumePausedPilot({approval,manifestBytes,writer:w as unknown as PrismaClient,reader,ghost:{pins,collect},guard:()=>{hooks.afterGuard();guard()}}) }
        finally { if(collect.mock.calls.length) await rm(join(root,'RUNNING','BATCH','ghost-fixture.json'),{force:true}) }
    })
    return {w,r,root,before,run,hooks,approval,collect,pause,ino,recipients}
}
it('a verified terminal receipt is not a request to reopen or collect Ghost',async()=>{
    const s=await scenario(), [header,...parts]=s.w.state.journal, at=new Date(Date.now()-1000)
    // Build a fully valid closed snapshot; passing a malformed row would only test decoding.
    for (const p of parts) Object.assign(p,{status:'committed',committedAtUtc:created,affectedRows:p.rowCount})
    const receipts=parts.map(p=>({planSha256:p.planSha256,ordinal:p.ordinal,partSha256:p.entrySha256,affectedRows:p.rowCount,committedAtUtc:created.toISOString()}))
    const finalEvidence={receiptSha256:hash(JSON.stringify(receipts)),proxyReadAtUtc:new Date(at.getTime()-1).toISOString(),ghostReadAtUtc:at.toISOString(),
        ghostFileSha256:hash('terminal snapshot'),ghostStateSha256:JSON.parse(header.bodyJson).scope.ghostStateSha256}
    Object.assign(header,{status:'closed',stateVersion:3,committedAtUtc:at,finalEvidenceJson:JSON.stringify(finalEvidence)})
    const closed=await readLargeJournal(s.w,header.planSha256); expect(closed?.state).toBe('closed')
    s.approval.stateVersion=3;s.approval.committedParts=parts.length;s.approval.receiptSha256=finalEvidence.receiptSha256
    const count=s.w.transactions.length;await expect(s.run()).rejects.toThrow();expect(s.w.transactions).toHaveLength(count)
    expect(s.collect).not.toHaveBeenCalled();expect(await readLargeJournal(s.w,header.planSha256)).toEqual(closed)
    expect((await stat(s.pause)).ino).toBe(s.ino)
})
it.each(['ok','lost ack','post-commit drift','stale generation','lost PAUSE','same physical session','Ghost drift','writer drift','post-CAS latch lost','intervening generation'])('single header attempt under PAUSE: %s',async failure=>{
    const s=await scenario(), source=structuredClone(s.w.state.present)
    if(failure==='lost ack') s.w.fault='lostAck'
    if(failure==='stale generation') s.approval.stateVersion=3
    if(failure==='same physical session') s.r.sessionId=s.w.sessionId
    if(failure==='Ghost drift') s.recipients[0].digest=hash('different recipient')
    if(failure==='post-CAS latch lost') s.hooks.afterGuard=()=>{
        if(s.w.transactions.some(t=>t.sql.some(q=>q.startsWith('UPDATE')))) {
            renameSync(s.pause,s.pause+'.moved');s.hooks.afterGuard=()=>{}
        }
    }
    if(failure==='intervening generation') {
        const collect=s.collect.getMockImplementation()!; s.collect.mockImplementation(async()=>{
            const file=await collect();s.w.state.journal[0].stateVersion+=2;return file
        })
    }
    let proofs=0
    vi.mocked(assertLargeResidual).mockImplementation(async()=>{
        proofs++
        if(failure==='lost PAUSE' && proofs===2) await rename(s.pause,s.pause+'.moved')
        if((failure==='post-commit drift' && proofs===3) || (failure==='writer drift' && proofs===2)) throw Error('drift')
    })
    const changed=['ok','lost ack','post-commit drift'].includes(failure)
    if(failure==='ok') expect(await s.run()).toEqual({state:'open_verified',stateVersion:2,committedParts:1,pausePresent:true})
    else await expect(s.run()).rejects.toThrow()
    const sql=s.w.transactions.flatMap(t=>t.sql)
    expect(sql.filter(q=>q.startsWith('UPDATE'))).toHaveLength(changed || failure==='post-CAS latch lost' ? 1:0)
    expect(sql.some(q=>/^(?:DELETE|INSERT|REPLACE)\b/i.test(q))).toBe(false)
    expect(s.w.state.present).toEqual(source); expect(s.w.state.journal[0]).toMatchObject({status:changed?'open':'suspended',stateVersion:changed?2:failure==='intervening generation'?3:1})
    if(changed) {expect(proofs).toBe(3);expect(s.r.transactions).toHaveLength(2);expect(s.w.transactions).toHaveLength(1)}
    const n=s.w.transactions.length; await expect(s.run()).rejects.toThrow();expect(s.w.transactions).toHaveLength(n)
    if(failure==='lost PAUSE' || failure==='post-CAS latch lost') {await expect(stat(s.pause)).rejects.toThrow();expect((await stat(s.pause+'.moved')).ino).toBe(s.ino)}
    else {expect((await stat(s.pause)).ino).toBe(s.ino);expect(await readFile(s.pause,'utf8')).toBe('')}
})
