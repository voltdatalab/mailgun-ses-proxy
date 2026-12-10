import { createHash } from 'node:crypto'
import type { JournalTx } from './newsletter-retention-large-journal.js'
import { campaignDriverCode } from './newsletter-retention-diagnostic.mjs'

const own = (e: unknown, key: string): unknown => e && typeof e === 'object' ? Object.getOwnPropertyDescriptor(e, key)?.value : undefined
const duplicate = (code: unknown) => code === 1062 || code === '1062'
// MariaDB errno; Prisma raw P2010 (legacy meta.code or the v7 adapter cause).
// Never infer ownership from SQLSTATE 23000, P2002/P2010 alone, or error text.
function duplicateHeader(error: unknown) {
    try {
        if (duplicate(own(error, 'errno'))) return true
        if (own(error, 'code') !== 'P2010') return false
        const meta = own(error, 'meta')
        const adapterCause = own(own(meta, 'driverAdapterError'), 'cause')
        return duplicate(own(meta, 'code')) || duplicate(own(adapterCause, 'originalCode'))
    } catch { return false }
}

export type ReservationFailure = 'campaign_reserved' | 'reservation_write_failed'
const failures = new WeakMap<object, ReservationFailure>()
function refusal(reason: ReservationFailure, caught?: unknown) {
    const e = Object.assign(new Error(reason), { code: reason === 'campaign_reserved' ? reason : campaignDriverCode(caught) })
    failures.set(e, reason)
    return e
}
export function reservationFailure(error: unknown) {
    return error && typeof error === 'object' ? failures.get(error) : undefined
}

// Only this header INSERT participates in reservation-error classification.
// A duplicate part/receipt, failed commit or arbitrary adapter exception isn't a claim.
export async function insertCampaignHeader(tx: Pick<JournalTx, '$executeRaw'>, sha: string, siteId: string, batchId: string, body: string, status: 'small_done' | 'open') {
    if ('$connect' in tx) throw refusal('reservation_write_failed') // root Prisma client would autocommit
    let affected: number
    try {
        affected = await tx.$executeRaw`INSERT INTO NewsletterRetentionLargeJournal
            (planSha256, ordinal, siteId, batchId, entrySha256, bodyJson, rowCount, status, createdAtUtc)
            VALUES (${sha}, 0, ${siteId}, ${batchId}, ${sha}, ${body}, 0, ${status}, UTC_TIMESTAMP(3))`
    } catch (e) { throw refusal(duplicateHeader(e) ? 'campaign_reserved' : 'reservation_write_failed', e) }
    if (affected !== 1) throw refusal('reservation_write_failed')
}

// Preflight only. Absence in a snapshot is NEVER a claim. Don't filter status:
// open, suspended, closed, and small-path tombstones all reserve the campaign.
export async function assertCampaignUnclaimed(tx: JournalTx, siteId: string, batchId: string) {
    const rows = await tx.$queryRaw<unknown[]>`SELECT ordinal FROM NewsletterRetentionLargeJournal
        WHERE siteId = ${siteId} AND batchId = ${batchId} LIMIT 1`
    if (!Array.isArray(rows) || rows.length > 1) throw new Error('invalid reservation read')
    if (rows.length === 1) throw refusal('campaign_reserved')
}

// Strict INSERT in the same InnoDB transaction as ALL the small-path deletes.
// A competing seal waits for our outcome on the same unique key, even if its
// plan was computed before this transaction. Never upsert or remove the marker.
type ClaimOrigin = 'small' | 'historical'
function smallMarker(siteId: string, batchId: string, origin: ClaimOrigin) {
    if (origin !== 'small' && origin !== 'historical') throw new Error('invalid campaign claim origin')
    const body = JSON.stringify({ format: 'newsletter-retention/small/v2', siteId, batchId, origin })
    return { body, sha:createHash('sha256').update(body).digest('hex') }
}
export async function claimSmallCampaign(tx: Pick<JournalTx, '$executeRaw'>, siteId: string, batchId: string, origin: ClaimOrigin) {
    const { body, sha } = smallMarker(siteId, batchId, origin)
    await insertCampaignHeader(tx, sha, siteId, batchId, body, 'small_done')
}
export async function verifySmallCampaignClaim(tx: JournalTx, siteId: string, batchId: string, origin: ClaimOrigin) {
    const { body, sha } = smallMarker(siteId, batchId, origin)
    const rows = await tx.$queryRaw<{ status: string; siteId: string; batchId: string; entrySha256: string; bodyJson: string }[]>`
        SELECT status, siteId, batchId, entrySha256, bodyJson FROM NewsletterRetentionLargeJournal
        WHERE planSha256 = ${sha} AND ordinal = 0`
    const [row] = rows
    if (rows.length !== 1 || row.status !== 'small_done' || row.siteId !== siteId || row.batchId !== batchId || row.entrySha256 !== sha || row.bodyJson !== body) {
        throw new Error('small campaign reservation mismatch')
    }
}
