import { createHash } from 'node:crypto'
import { admitLargeCounts, type LargePlanScope } from '../service/newsletter-retention-large-plan.js'
import type { FinalGhostSource } from '../service/newsletter-retention-large-journal.js'
function check(ok: unknown): asserts ok { if (!ok) throw new Error('pilot_preseal_refused') }
// Only the separate setup principal can supply this buffer and its independently
// authorized pins. Do not fetch a path or a digest from nightly's state tree.
export function bindPilotManifest<T extends Omit<LargePlanScope,'ghostStateSha256'>>({manifestBytes,scope,ghost}: {manifestBytes:Uint8Array; scope:T; ghost:{pins:FinalGhostSource['pins']}}) {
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
