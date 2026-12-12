import { sealedMatch } from './newsletter-retention-large-proof.js'
import { Prisma } from '../lib/generated/index.js'
import type { JournalTx } from './newsletter-retention-large-journal.js'
import type { SealedPlan } from './newsletter-retention-large-plan.js'

export type AbsenceTx = Pick<JournalTx, '$queryRaw'>
const required = {
    NewsletterBatch:['id','siteId','batchId'], NewsletterMessages:['id','messageId','newsletterBatchId'],
    NewsletterErrors:['id','messageId','newsletterBatchId'], NewsletterNotifications:['id','messageId','notificationId'],
    NewsletterNotificationOrphan:['messageId','notificationId'], SystemMails:['messageId'],
    NewsletterRetentionLargeJournal:['siteId','batchId'],
} as const
const ident = (name: string) => Prisma.raw('`' + name + '`')

// Even straight ASCII parameters can inherit a different connection collation.
// Compare the *bound* value in the verified indexed column collation: any SQL
// alias counts as a residual, never as satisfactory byte-identical ownership.
// Consistent nonlocking reads on both reader and close writer. FOR SHARE on the textual batch predicate
// could next-key lock the entire site (no siteId,batchId index). Locking only
// retained keys would still miss a new parent and could hold tens of thousands
// of gaps until COMMIT. Chunking the IN lists would not release those locks.
export async function proveLargeCampaignAbsent(tx: AbsenceTx, plan: SealedPlan) {
    const { siteId, batchId } = JSON.parse(plan.headerJson).scope
    const tables = Object.keys(required) as (keyof typeof required)[]
    // Pin metadata before resolving the name used in COLLATE. Use only a granted column.
    await tx.$queryRaw`SELECT ${Prisma.join(tables.map(t => Prisma.sql`${ident(t)}.${ident(required[t][0])}`))}
        FROM ${Prisma.join(tables.map(ident))} LIMIT 0`
    const cols = await tx.$queryRaw<{ tbl: string; col: string; coll: string }[]>`SELECT c.TABLE_NAME AS tbl,
        c.COLUMN_NAME AS col, c.COLLATION_NAME AS coll FROM information_schema.COLUMNS c
        JOIN information_schema.TABLES t ON BINARY t.TABLE_SCHEMA = BINARY c.TABLE_SCHEMA AND BINARY t.TABLE_NAME = BINARY c.TABLE_NAME
        WHERE BINARY c.TABLE_SCHEMA = BINARY DATABASE() AND BINARY t.ENGINE = BINARY 'InnoDB' AND BINARY t.TABLE_TYPE = BINARY 'BASE TABLE' AND BINARY c.DATA_TYPE = BINARY 'varchar'
        AND BINARY c.TABLE_NAME IN ('NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications',
            'NewsletterNotificationOrphan','SystemMails','NewsletterRetentionLargeJournal')
        AND BINARY c.COLUMN_NAME IN ('id','siteId','batchId','messageId','newsletterBatchId','notificationId')`
    const coll = cols.find(c => c.tbl === 'NewsletterRetentionLargeJournal' && c.col === 'siteId')?.coll
    if (!coll || !/^utf8mb4_[a-z0-9_]+$/.test(coll) || !tables.every(tbl => required[tbl].every(col =>
        cols.some(c => c.tbl === tbl && c.col === col && c.coll === coll)))) throw new Error('incompatible proof schema')
    const bind = (key: string) => Prisma.sql`CONVERT(UNHEX(${Buffer.from(key, 'utf8').toString('hex')}) USING utf8mb4) COLLATE ${ident(coll)}`
    async function absent(table: keyof typeof required, predicate: Prisma.Sql) {
        const rows = await tx.$queryRaw<unknown[]>`SELECT id FROM ${ident(table)} WHERE ${predicate} LIMIT 1`
        if (!Array.isArray(rows)) throw new Error('invalid absence observation')
        sealedMatch(rows.length === 0)
    }
    await absent('NewsletterBatch', Prisma.sql`siteId = ${bind(siteId)} AND batchId = ${bind(batchId)}`)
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
    async function probe(table: keyof typeof required, col: string, values: string[]) {
        for (let i = 0; i < values.length; i += 500) {
            await absent(table, Prisma.sql`${ident(col)} IN (${Prisma.join(values.slice(i, i + 500).map(bind))})`)
        }
    }
    await probe('NewsletterBatch','id',keys.B)
    await probe('NewsletterMessages','newsletterBatchId',keys.B)
    await probe('NewsletterErrors','newsletterBatchId',keys.B)
    await probe('NewsletterMessages','id',keys.M)
    await probe('NewsletterErrors','id',keys.E)
    await probe('NewsletterNotifications','id',keys.N)
    for (const table of ['NewsletterNotifications','NewsletterNotificationOrphan'] as const) await probe(table,'notificationId',nid)
    for (const table of ['NewsletterMessages','NewsletterErrors','NewsletterNotifications','NewsletterNotificationOrphan','SystemMails'] as const) {
        await probe(table,'messageId',mid)
    }
}
