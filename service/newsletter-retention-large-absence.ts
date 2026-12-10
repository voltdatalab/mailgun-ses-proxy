import type { Prisma } from '../lib/generated/index.js'
import type { JournalTx } from './newsletter-retention-large-journal.js'
import type { SealedPlan } from './newsletter-retention-large-plan.js'

export type AbsenceTx = Pick<Prisma.TransactionClient, 'newsletterBatch' | 'newsletterMessages' | 'newsletterErrors' |
    'newsletterNotifications' | 'newsletterNotificationOrphan' | 'systemMails'>

// Called only on a fresh pinned primary read view, after verifying the stored
// seal and *every* receipt there. No DML, broad OR query or payload projection.
export async function proveLargeCampaignAbsent(tx: AbsenceTx & JournalTx, plan: SealedPlan) {
    const { siteId, batchId } = JSON.parse(plan.headerJson).scope
    const select = { id: true } as const
    function absent(row: unknown) { if (row !== null) throw new Error('campaign residual') }
    absent(await tx.newsletterBatch.findFirst({ where: { siteId, batchId }, select }))
    const keys: Record<'N' | 'E' | 'M' | 'B', string[]> = { N: [], E: [], M: [], B: [] }
    const mid: string[] = [], nid: string[] = []
    for (const part of plan.parts) {
        const { table, rows }: { table: keyof typeof keys; rows: string[][] } = JSON.parse(part.bodyJson)
        for (const [id, messageId, notificationId] of rows) {
            keys[table].push(id)
            if (table === 'M' || table === 'E') mid.push(messageId)
            if (table === 'N') nid.push(notificationId)
        }
    }
    async function probe(values: string[], query: (filter: { in: string[] }) => Promise<unknown>) {
        for (let i = 0; i < values.length; i += 500) absent(await query({ in: values.slice(i, i + 500) }))
    }
    await probe(keys.B, id => tx.newsletterBatch.findFirst({ where: { id }, select }))
    await probe(keys.B, newsletterBatchId => tx.newsletterMessages.findFirst({ where: { newsletterBatchId }, select }))
    await probe(keys.B, newsletterBatchId => tx.newsletterErrors.findFirst({ where: { newsletterBatchId }, select }))
    await probe(keys.M, id => tx.newsletterMessages.findFirst({ where: { id }, select }))
    await probe(keys.E, id => tx.newsletterErrors.findFirst({ where: { id }, select }))
    await probe(keys.N, id => tx.newsletterNotifications.findFirst({ where: { id }, select }))
    await probe(nid, notificationId => tx.newsletterNotifications.findFirst({ where: { notificationId }, orderBy: { notificationId: 'asc' }, select }))
    await probe(nid, notificationId => tx.newsletterNotificationOrphan.findFirst({ where: { notificationId }, orderBy: { notificationId: 'asc' }, select }))
    const byMessage = (messageId: { in: string[] }) => ({ where: { messageId }, orderBy: { messageId: 'asc' as const }, select })
    await probe(mid, ids => tx.newsletterMessages.findFirst(byMessage(ids)))
    await probe(mid, ids => tx.newsletterErrors.findFirst(byMessage(ids)))
    await probe(mid, ids => tx.newsletterNotifications.findFirst(byMessage(ids)))
    await probe(mid, ids => tx.newsletterNotificationOrphan.findFirst(byMessage(ids)))
    await probe(mid, ids => tx.systemMails.findFirst(byMessage(ids)))

    // Every named table has been opened (a sealed parent always has a send or
    // error); its shared metadata lock now lasts to the end of this read view.
    // Do not certify absence across mixed engines or incompatible key equality.
    const required: Record<string, string[]> = {
        NewsletterBatch:['id','siteId','batchId'], NewsletterMessages:['id','messageId','newsletterBatchId'],
        NewsletterErrors:['id','messageId','newsletterBatchId'], NewsletterNotifications:['id','messageId','notificationId'],
        NewsletterNotificationOrphan:['messageId','notificationId'], SystemMails:['messageId'],
        NewsletterRetentionLargeJournal:['siteId','batchId'],
    }
    const cols = await tx.$queryRaw<{ tbl: string; col: string; coll: string }[]>`SELECT c.TABLE_NAME AS tbl,
        c.COLUMN_NAME AS col, c.COLLATION_NAME AS coll FROM information_schema.COLUMNS c
        JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
        WHERE c.TABLE_SCHEMA = DATABASE() AND t.ENGINE = 'InnoDB' AND t.TABLE_TYPE = 'BASE TABLE' AND c.DATA_TYPE = 'varchar'
        AND c.TABLE_NAME IN ('NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications',
            'NewsletterNotificationOrphan','SystemMails','NewsletterRetentionLargeJournal')
        AND c.COLUMN_NAME IN ('id','siteId','batchId','messageId','newsletterBatchId','notificationId')`
    const coll = cols.find(c => c.tbl === 'NewsletterRetentionLargeJournal' && c.col === 'siteId')?.coll
    if (!coll?.startsWith('utf8mb4_') || !Object.entries(required).every(([tbl, names]) =>
        names.every(col => cols.some(c => c.tbl === tbl && c.col === col && c.coll === coll)))) throw new Error('incompatible proof schema')
}
