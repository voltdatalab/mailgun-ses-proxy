// Deliberately import-only. The nightly worker NEVER imports this module.
// A separately reviewed, exclusive setup controller supplies the pinned clients,
// protected scope and a freshly published Ghost file. No argv/env, discovery,
// connection construction, timers, PAUSE clearing, executor, or source DML.
import { createHash } from 'node:crypto'
import type { PrismaClient } from '../lib/generated/index.js'
import { loadLargeCampaignPlan, type LargeSnapshotInput } from '../service/newsletter-retention-large-snapshot.js'
import { persistLargePlan, readLargeJournal } from '../service/newsletter-retention-large-journal.js'
import { admitLargeCounts, ATTESTED_HEADER, verifyPlanHeader } from '../service/newsletter-retention-large-plan.js'
import { campaignFits } from '../service/newsletter-retention-campaign-budget.mjs'

type Input = Omit<LargeSnapshotInput,'priorPlanSha256'|'manifestCreatedAtUtc'> & { manifestBytes: Uint8Array }
function check(ok: unknown): asserts ok { if (!ok) throw new Error('pilot_preseal_refused') }
// Only the separate setup principal can supply this buffer and its independently
// authorized pins. Do not fetch a path or a digest from nightly's state tree.
function bindManifest({manifestBytes,scope,ghost}: Input) {
    try {
        check(manifestBytes instanceof Uint8Array && manifestBytes.length > 0 && manifestBytes.length <= 16384)
        const bytes = Buffer.from(manifestBytes)
        const manifestSha256 = createHash('sha256').update(bytes).digest('hex')
        check(manifestSha256 === scope.manifestSha256)
        const m = JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes))
        // Round trip rejects duplicate keys, alternate encodings and trailing documents.
        check(bytes.equals(Buffer.from(JSON.stringify(m)+'\n')))
        const keys = (v: object, names: string[]) => v && typeof v === 'object' && !Array.isArray(v) &&
            Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v,k))
        check(keys(m,['version','siteId','databaseName','serverUuid','createdAtUtc','cutoffUtc','campaigns','skips']) &&
            m.version === 1 && m.siteId === scope.siteId && m.databaseName === scope.databaseName && m.serverUuid === scope.serverUuid &&
            Array.isArray(m.campaigns) && m.campaigns.length === 1 && Array.isArray(m.skips) && !m.skips.length)
        check(typeof m.createdAtUtc === 'string' && new Date(m.createdAtUtc).toISOString() === m.createdAtUtc &&
            new Date(Date.parse(m.createdAtUtc)-90*86400_000).toISOString() === m.cutoffUtc && m.cutoffUtc === scope.cutoffUtc)
        const [c] = m.campaigns, counts = c.counts, fields = ['recipients','delivered','failed','opened'] as const
        check(keys(c,['campaignSha256','counts','ghost']) && c.campaignSha256 === scope.campaignSha256 &&
            createHash('sha256').update(scope.batchId,'utf8').digest('hex') === c.campaignSha256 &&
            keys(counts,['batches','messages','errors','notifications']) && keys(c.ghost,[...fields]))
        const expected = {B:counts.batches,M:counts.messages,E:counts.errors,N:counts.notifications}
        for (const k of ['B','M','E','N'] as const) check(Number.isSafeInteger(expected[k]) && expected[k] >= 0 && expected[k] === scope.expected[k])
        admitLargeCounts(expected)
        check(c.ghost.recipients > 0 && c.ghost.recipients <= Math.min(20_000,expected.M+expected.E))
        for (const k of fields) check(Number.isSafeInteger(c.ghost[k]) && c.ghost[k] >= 0 &&
            c.ghost[k] <= c.ghost.recipients && c.ghost[k] === ghost.pins.expected[k])
        return {scope:{...scope,manifestSha256,expected},manifestCreatedAtUtc:m.createdAtUtc as string}
    } catch { throw new Error('pilot_preseal_refused') }
}
async function snapshot(i: Input, priorPlanSha256?: string) {
    const {scope,manifestCreatedAtUtc} = bindManifest(i), {ghost} = i, {B,M,E,N} = scope.expected
    check(scope.partSize === 100 && !campaignFits({batches:B,messages:M,errors:E,notifications:N}) &&
        scope.campaignSha256 === ghost.pins.campaignSha256 &&
        (scope.databaseName !== ghost.pins.databaseName || scope.serverUuid.toLowerCase() !== ghost.pins.serverUuid.toLowerCase()))
    const plan = await loadLargeCampaignPlan({proxy:i.proxy,scope,ghost,priorPlanSha256,manifestCreatedAtUtc})
    check(verifyPlanHeader(plan.planSha256,plan.headerJson).domain === ATTESTED_HEADER)
    return plan
}
// First approval is read-only. Expose a commitment and aggregate, never bodyJson,
// parent keys, recipient digests, or event data. No writer parameter on this API.
export async function inspectPilotSeal(input: Input) {
    const plan = await snapshot(input)
    return {state:'candidate_v2' as const,planSha256:plan.planSha256,parts:plan.parts.length}
}
// Separate approval of the exact digest is mandatory; this call regenerates the
// full seal, then inserts only journal rows. No retries on conflict or lost ACK.
export async function recordApprovedPilotSeal(input: Input, writer: PrismaClient, approvedPlanSha256: string) {
    check(input.proxy !== writer && typeof approvedPlanSha256 === 'string' && approvedPlanSha256.length === 64 && !/[^0-9a-f]/.test(approvedPlanSha256))
    const plan = await snapshot(input,approvedPlanSha256)
    check(plan.planSha256 === approvedPlanSha256)
    await persistLargePlan(writer,plan)
    const observed = await readLargeJournal(input.proxy,approvedPlanSha256)
    check(observed?.state === 'open' && observed.stateVersion === 0 && observed.nextOrdinal === 1 && observed.receipts.length === 0 &&
        observed.finalEvidence === null && observed.plan.headerJson === plan.headerJson && observed.plan.parts.length === plan.parts.length)
    return {state:'sealed_v2_verified' as const,planSha256:approvedPlanSha256,parts:plan.parts.length}
}
