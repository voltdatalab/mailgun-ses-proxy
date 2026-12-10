import { createHash } from 'node:crypto'
import type { JournalTx } from './newsletter-retention-large-journal.js'

// Preflight only. Absence in a snapshot is NEVER a claim. Don't filter status:
// open, suspended, closed, and small-path tombstones all reserve the campaign.
export async function assertCampaignUnclaimed(tx: JournalTx, siteId: string, batchId: string) {
    const rows = await tx.$queryRaw<unknown[]>`SELECT ordinal FROM NewsletterRetentionLargeJournal
        WHERE siteId = ${siteId} AND batchId = ${batchId} LIMIT 1`
    if (rows.length !== 0) throw new Error('campaign already reserved')
}

// Strict INSERT in the same InnoDB transaction as ALL the small-path deletes.
// A competing seal waits for our outcome on the same unique key, even if its
// plan was computed before this transaction. Never upsert or remove the marker.
function smallMarker(siteId: string, batchId: string) {
    const body = JSON.stringify(['newsletter-retention/small/v1', siteId, batchId])
    return { body, sha:createHash('sha256').update(body).digest('hex') }
}
export async function claimSmallCampaign(tx: JournalTx, siteId: string, batchId: string) {
    const { body, sha } = smallMarker(siteId, batchId)
    if (await tx.$executeRaw`INSERT INTO NewsletterRetentionLargeJournal
        (planSha256, ordinal, siteId, batchId, entrySha256, bodyJson, rowCount, status, createdAtUtc)
        VALUES (${sha}, 0, ${siteId}, ${batchId}, ${sha}, ${body}, 0, 'small_done', UTC_TIMESTAMP(3))` !== 1) {
        throw new Error('small campaign reservation failed')
    }
}
export async function verifySmallCampaignClaim(tx: JournalTx, siteId: string, batchId: string) {
    const { body, sha } = smallMarker(siteId, batchId)
    const rows = await tx.$queryRaw<{ status: string; siteId: string; batchId: string; entrySha256: string; bodyJson: string }[]>`
        SELECT status, siteId, batchId, entrySha256, bodyJson FROM NewsletterRetentionLargeJournal
        WHERE planSha256 = ${sha} AND ordinal = 0`
    const [row] = rows
    if (rows.length !== 1 || row.status !== 'small_done' || row.siteId !== siteId || row.batchId !== batchId || row.entrySha256 !== sha || row.bodyJson !== body) {
        throw new Error('small campaign reservation mismatch')
    }
}
