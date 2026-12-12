// Deliberately import-only. The nightly worker NEVER imports this module.
// A separately reviewed, exclusive setup controller supplies the pinned clients,
// protected scope and a freshly published Ghost file. No argv/env, discovery,
// connection construction, timers, PAUSE clearing, executor, or source DML.
import { bindPilotManifest } from './retention-pilot-manifest.js'
import type { PrismaClient } from '../lib/generated/index.js'
import { loadLargeCampaignPlan, type LargeSnapshotInput } from '../service/newsletter-retention-large-snapshot.js'
import { persistLargePlan, readLargeJournal } from '../service/newsletter-retention-large-journal.js'
import { ATTESTED_HEADER, verifyPlanHeader } from '../service/newsletter-retention-large-plan.js'
import { campaignFits } from '../service/newsletter-retention-campaign-budget.mjs'

type Input = Omit<LargeSnapshotInput,'priorPlanSha256'|'manifestCreatedAtUtc'> & { manifestBytes: Uint8Array }
function check(ok: unknown): asserts ok { if (!ok) throw new Error('pilot_preseal_refused') }
async function snapshot(i: Input, priorPlanSha256?: string) {
    const {scope,manifestCreatedAtUtc} = bindPilotManifest(i), {ghost} = i, {B,M,E,N} = scope.expected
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
