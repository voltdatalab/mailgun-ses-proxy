import { createHash } from 'node:crypto'

// For comparing two independently collected snapshots. Unlike the exact file
// digest, this deliberately excludes collection time, row order and whitespace.
export function ghostStateSha256({ campaignSha256, databaseName, serverUuid }, { recipients, totals }) {
    const rows = recipients.map(r => [r.digest, r.deliveredAt, r.failedAt, r.openedAt])
    rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    return createHash('sha256').update(JSON.stringify(['ghost-state-v1', campaignSha256, databaseName, serverUuid,
        [totals.recipients, totals.delivered, totals.failed, totals.opened], rows])).digest('hex')
}