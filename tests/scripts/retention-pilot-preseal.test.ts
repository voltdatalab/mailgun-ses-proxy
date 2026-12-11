import { afterEach, expect, it, vi } from 'vitest'
import type { PrismaClient } from '../../lib/generated/index.js'
import { inspectPilotSeal, recordApprovedPilotSeal } from '../../scripts/retention-pilot-preseal.js'
import { sealAttestedPlan, type LargePlanScope } from '../../service/newsletter-retention-large-plan.js'
import { loadLargeCampaignPlan } from '../../service/newsletter-retention-large-snapshot.js'
import { Model, batchId, created, hash, identity, siteId } from '../service/newsletter-retention-large-journal-model.js'

// Snapshot/SQL parity has its own live-DB hosted suite. Exercise the actual
// journal insertion, uniqueness, independent readback and committed-ACK fence.
vi.mock('../../service/newsletter-retention-large-snapshot.js',() => ({loadLargeCampaignPlan:vi.fn()}))
afterEach(() => vi.resetAllMocks())
function fixture() {
    const w=new Model(), r=new Model(), writer=w as unknown as PrismaClient
    const reader={ $transaction(...args: Parameters<Model['$transaction']>) {
        r.state=structuredClone(w.state); return r.$transaction(...args)
    }} as unknown as PrismaClient
    const B=Array.from({length:5},(_,i)=>({id:'b'+i,siteId,batchId,created}))
    const M=B.map(({id})=>({id:'m'+id,messageId:'ses'+id,newsletterBatchId:id,created,digest:hash(id)}))
    const scope: LargePlanScope = {...identity,siteId,batchId,campaignSha256:hash(batchId),ghostStateSha256:hash('ghost'),manifestSha256:hash('manifest'),
        cutoffUtc:'2025-01-01T00:00:00.000Z',expected:{B:5,M:5,N:0,E:0},partSize:100}
    const plan=sealAttestedPlan(scope,{B,M,N:[],E:[]})
    vi.mocked(loadLargeCampaignPlan).mockResolvedValue(plan)
    const input={proxy:reader,scope,ghost:{path:'not-opened-by-mock',pins:{campaignSha256:scope.campaignSha256,databaseName:'g',serverUuid:'g-id',
        expected:{recipients:5,delivered:0,opened:0,failed:0}}}}
    return {w,r,writer,reader,plan,input}
}
it('inspection has no writes; separate digest authorization regenerates and records only the verified journal',async()=>{
    const {w,r,writer,reader,input,plan}=fixture()
    expect(await inspectPilotSeal(input)).toEqual({state:'candidate_v2',parts:10,planSha256:plan.planSha256})
    expect(w.transactions).toHaveLength(0);expect(r.transactions).toHaveLength(0)
    await expect(recordApprovedPilotSeal(input,reader,plan.planSha256)).rejects.toThrow('pilot_preseal_refused')
    await expect(recordApprovedPilotSeal(input,writer,hash('other approval'))).rejects.toThrow('pilot_preseal_refused')
    expect(w.transactions).toHaveLength(0)
    expect(await recordApprovedPilotSeal(input,writer,plan.planSha256)).toEqual({state:'sealed_v2_verified',parts:10,planSha256:plan.planSha256})
    expect(loadLargeCampaignPlan).toHaveBeenLastCalledWith({...input,priorPlanSha256:plan.planSha256})
    expect(w.state.journal).toHaveLength(11);expect(r.transactions).toHaveLength(1)
    expect(w.transactions.flatMap(t=>t.sql).some(sql=>/^(DELETE|UPDATE)/i.test(sql))).toBe(false)
    await expect(recordApprovedPilotSeal(input,writer,plan.planSha256)).rejects.toThrow();expect(w.state.journal).toHaveLength(11)
})
it('ambiguous journal ACK never triggers an automatic retry or a verification receipt',async()=>{
    const {w,writer,input,plan}=fixture();w.fault='lostAck'
    await expect(recordApprovedPilotSeal(input,writer,plan.planSha256)).rejects.toThrow('do not retry')
    expect(w.transactions).toHaveLength(1);expect(w.state.journal).toHaveLength(11)
})
