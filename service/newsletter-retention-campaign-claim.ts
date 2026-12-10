import { createHash } from 'node:crypto'
import type { JournalTx } from './newsletter-retention-large-journal.js'
import { campaignDriverCode } from './newsletter-retention-diagnostic.mjs'

// Only inspect the raw header INSERT's known MariaDB/Prisma errno slots.
// A missing optional field is fine; a present malformed or conflicting one isn't.
const absent = Symbol('absent')
function own(value: unknown, key: string): unknown {
    if (value === absent) return absent
    if (!value || typeof value !== 'object') throw new Error('invalid driver object')
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor) return absent
    if (!('value' in descriptor)) throw new Error('invalid driver field')
    return descriptor.value
}
function headerErrno(error: unknown) {
    try {
        const candidates = [own(error, 'errno')]
        if (own(error, 'code') === 'P2010') {
            const meta = own(error, 'meta')
            candidates.push(own(meta, 'code'), own(own(own(meta, 'driverAdapterError'), 'cause'), 'originalCode'))
        }
        const supplied = candidates.filter(v => v !== absent)
        if (supplied.length) return ([1062, 1213] as const).find(n => supplied.every(v => v === n || v === String(n)))
    } catch { /* malformed or revoked proxy */ }
}

export type ReservationFailure = 'campaign_reserved' | 'reservation_write_failed'
type HeaderFailure = ReservationFailure | 'header_deadlock'
const failures = new WeakMap<object, HeaderFailure>()
function refusal(outcome: HeaderFailure, caught?: unknown) {
    const reason = outcome === 'header_deadlock' ? 'reservation_write_failed' : outcome
    const e = Object.assign(new Error(reason), { code: reason === 'campaign_reserved' ? reason : campaignDriverCode(caught) })
    failures.set(e, outcome)
    return e
}
export function headerFailure(error: unknown) {
    return error !== null && typeof error === 'object' ? failures.get(error) : undefined
}
export function reservationFailure(error: unknown) {
    const outcome = headerFailure(error)
    return outcome === 'header_deadlock' ? 'reservation_write_failed' : outcome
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
    } catch (e) {
        const errno = headerErrno(e)
        throw refusal(errno === 1062 ? 'campaign_reserved' : errno === 1213 ? 'header_deadlock' : 'reservation_write_failed', e)
    }
    if (affected !== 1) throw refusal('reservation_write_failed')
}

// Preflight only. Absence in a snapshot is NEVER a claim. Don't filter status:
// open, suspended, closed, and small-path tombstones all reserve the campaign.
export async function isCampaignReserved(tx: JournalTx, siteId: string, batchId: string) {
    const rows = await tx.$queryRaw<{ ordinal: number }[]>`SELECT ordinal FROM NewsletterRetentionLargeJournal
        WHERE siteId = ${siteId} AND batchId = ${batchId} LIMIT 1`
    if (!Array.isArray(rows) || rows.length > 1 || (rows.length === 1 && rows[0]?.ordinal !== 0)) throw new Error('invalid reservation read')
    return rows.length === 1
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
