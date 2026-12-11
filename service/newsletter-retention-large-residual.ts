import { Prisma } from '../lib/generated/index.js'
import type { LargePlanScope, SealedPlan } from './newsletter-retention-large-plan.js'

type Tx = Prisma.TransactionClient
type Kind = 'B' | 'M' | 'E' | 'N'
type Table = Kind | 'O' | 'S'
type Body = { parentId: string; table: Kind; rows: string[][] }
type Wire = { idHex: string; ownerHex: string; linkHex: string; oldEnough: number | bigint; collision?: number | bigint }
const name = { B: 'NewsletterBatch', M: 'NewsletterMessages', E: 'NewsletterErrors', N: 'NewsletterNotifications',
    O: 'NewsletterNotificationOrphan', S: 'SystemMails' } as const
const ix = {
    B: { id: 'PRIMARY' },
    M: { id: 'PRIMARY', messageId: 'NewsletterMessages_messageId_key', newsletterBatchId: 'NewsletterMessages_newsletterBatchId_fkey' },
    E: { id: 'PRIMARY', messageId: 'NewsletterErrors_messageId_key', newsletterBatchId: 'NewsletterErrors_newsletterBatchId_fkey' },
    N: { id: 'PRIMARY', messageId: 'NewsletterNotifications_messageId_fkey', notificationId: 'NewsletterNotifications_notificationId_key' },
    O: { messageId: 'idx_newsletter_notification_orphans_message_reconciled_created', notificationId: 'NewsletterNotificationOrphan_notificationId_key' },
    S: { messageId: 'SystemMails_messageId_key' },
} as const
const sql = Prisma.sql
// Identifiers below are code constants (including both accepted site index names), never plan keys.
const ident = (s: string) => Prisma.raw('`' + s + '`')
const hex = (s: string) => Buffer.from(s, 'utf8').toString('hex').toUpperCase()
const coll = Prisma.raw('COLLATE utf8mb4_unicode_ci')
const fromHex = (h: Prisma.Sql) => sql`CONVERT(UNHEX(${h}) USING utf8mb4) ${coll}`
const bind = (s: string) => fromHex(sql`${hex(s)}`)
const keys = (v: string[]) => Prisma.join(v.map(bind))
const table = (t: Table, alias: string, index: string) => sql`${ident(name[t])} AS ${ident(alias)} FORCE INDEX (${ident(index)})`
const sliceSize = 4096
function check(ok: unknown): asserts ok { if (!ok) throw new Error('large campaign residual rejected') }
const header = (plan: SealedPlan): { scope: LargePlanScope; parents: { parentId: string }[] } => JSON.parse(plan.headerJson)
const body = (p: SealedPlan['parts'][number]): Body => JSON.parse(p.bodyJson)
const cutoffSql = (scope: LargePlanScope) => scope.cutoffUtc.slice(0, 23).replace('T', ' ')
function old(kind: Kind, cutoff: string) {
    // DATETIME(3) against canonical UTC wall time, no driver Date/timezone conversion.
    const before = (c: string) => sql`(TO_DAYS(t.${ident(c)}) IS NOT NULL AND t.${ident(c)} >= '1000-01-01' AND t.${ident(c)} < CAST(${cutoff} AS DATETIME(3)))`
    return kind === 'N' ? sql`${before('created')} AND ${before('timestamp')}` : before('created')
}
const links = { B: ['siteId', 'batchId'], M: ['newsletterBatchId', 'messageId'], E: ['newsletterBatchId', 'messageId'], N: ['messageId', 'notificationId'] } as const
const projection = (t: Kind, cutoff: string) => sql`HEX(t.id) AS idHex, HEX(t.${ident(links[t][0])}) AS ownerHex,
    HEX(t.${ident(links[t][1])}) AS linkHex, IF(${old(t, cutoff)}, 1, 0) AS oldEnough`
function expectBytes(t: Kind, parent: string, row: string[], scope: LargePlanScope) {
    return t === 'B' ? [hex(scope.siteId), hex(scope.batchId)] : t === 'N' ? [hex(row[1]), hex(row[2])] : [hex(parent), hex(row[1])]
}
function verifyRow(r: Wire, expected: string[] | undefined) {
    check(expected && r.ownerHex === expected[0] && r.linkHex === expected[1] && (r.oldEnough === 1 || r.oldEnough === BigInt(1)))
}

type Probe = { t: Table; col: string; index: string; slot: number }
const probe = <T extends Table>(t: T, col: keyof typeof ix[T] & string, slot: number): Probe => ({ t, col, index: ix[t][col] as string, slot })
const collisions = (t: Kind): Probe[] => t === 'B' ? [] : t === 'N' ? [probe('O', 'notificationId', 2)] : [
    probe('S', 'messageId', 1), probe('O', 'messageId', 1), ...(t === 'M' ? [probe('E', 'messageId', 1)] : [probe('M', 'messageId', 1), probe('N', 'messageId', 1)]),
]
const collisionSql = (t: Kind) => {
    const probes = collisions(t)
    return probes.length ? Prisma.join(probes.map(p => sql`EXISTS (SELECT 1 FROM ${table(p.t, 'x', p.index)}
        WHERE x.${ident(p.col)} = t.${ident(p.col)} ${coll})`), ' OR ') : Prisma.raw('0')
}

// Snapshot admission also accepts a historical name for the site index. Pin source MDLs first;
// refuse drift that would change the equality, access path, transactionality or time precision.
async function sourceIndex(tx: Tx) {
    const tables = Object.values(name), names = Prisma.join(tables)
    await tx.$queryRaw(sql`SELECT ${Prisma.join(tables.map(t => sql`${ident(t)}.id`))} FROM ${Prisma.join(tables.map(ident))} LIMIT 0`)
    const cols = await tx.$queryRaw<{ tbl: string; col: string; dtype: string; collationName: string | null; prec: number | bigint | null }[]>(sql`
        SELECT c.TABLE_NAME AS tbl, c.COLUMN_NAME AS col, c.DATA_TYPE AS dtype, c.COLLATION_NAME AS collationName, c.DATETIME_PRECISION AS prec
        FROM information_schema.COLUMNS c JOIN information_schema.TABLES t USING (TABLE_SCHEMA, TABLE_NAME)
        WHERE c.TABLE_SCHEMA = DATABASE() AND t.ENGINE = 'InnoDB' AND t.TABLE_TYPE = 'BASE TABLE' AND c.TABLE_NAME IN (${names})
        AND c.COLUMN_NAME IN ('id','siteId','batchId','newsletterBatchId','messageId','notificationId','created','timestamp')`)
    const stats = await tx.$queryRaw<{ tbl: string; idx: string; col: string; seq: number | bigint; nu: number | bigint; pref: number | null }[]>(sql`
        SELECT TABLE_NAME AS tbl, INDEX_NAME AS idx, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq, NON_UNIQUE AS nu, SUB_PART AS pref
        FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${names}) AND IS_VISIBLE='YES' AND INDEX_TYPE='BTREE'`)
    function indexed(t: Table, index: string, col: string, unique: boolean) {
        const parts = stats.filter(s => s.tbl === name[t] && s.idx === index)
        return (index === ix.O.messageId || parts.length === 1) && parts.some(s => s.col === col && Number(s.seq) === 1 && s.pref === null && (!unique || Number(s.nu) === 0))
    }
    for (const t of Object.keys(name) as Table[]) {
        const fields = [...Object.keys(ix[t]), ...(t === 'B' ? ['siteId','batchId'] : [])]
        for (const col of fields) check(cols.some(c => c.tbl === name[t] && c.col === col && c.dtype === 'varchar' && c.collationName === 'utf8mb4_unicode_ci'))
        for (const [col, index] of Object.entries(ix[t])) check(indexed(t, index, col, index === 'PRIMARY' || index.endsWith('_key')))
        if (t !== 'O' && t !== 'S') for (const col of t === 'N' ? ['created','timestamp'] : ['created']) {
            check(cols.some(c => c.tbl === name[t] && c.col === col && c.dtype === 'datetime' && Number(c.prec) === 3))
        }
    }
    const site = ['NewsletterBatch_siteId_idx','NewsletterBatch_siteId'].find(i => indexed('B', i, 'siteId', false))
    check(site); return site
}

// A committed row is not merely absent from its former owner: its PK and recovery keys must
// not have reappeared *anywhere*. Drive index lookups from a bounded table of bound ASCII hex
// keys. No JSON projection/coercion, packet-sized campaign predicate, or round trip per probe.
async function absentCommitted(tx: Tx, t: Kind, rows: string[][]) {
    const probes = [probe(t, 'id', 0), ...collisions(t)]
    if (t === 'N') probes.push(probe('N', 'notificationId', 2))
    if (t === 'M' || t === 'E') probes.push(probe(t, 'messageId', 1))
    if (t === 'M') probes.push(probe('N', 'messageId', 1))
    const slots = [...new Set(probes.map(p => p.slot))]
    const columns = Prisma.join(slots.map(i => ident('k' + i)))
    // <= 1024 tuples and <= 2 * 768 original key bytes per tuple.
    for (let i = 0; i < rows.length; i += 1024) {
        const values = Prisma.join(rows.slice(i, i + 1024).map(r => sql`ROW(${Prisma.join(slots.map(j => sql`CONVERT(${hex(r[j])} USING ascii)`))})`))
        const matches = probes.map(p => sql`EXISTS (SELECT 1 FROM retained AS k STRAIGHT_JOIN ${table(p.t, 'x', p.index)}
            ON x.${ident(p.col)} = ${fromHex(sql`k.${ident('k' + p.slot)}`)})`)
        check(!(await tx.$queryRaw<unknown[]>(sql`WITH retained (${columns}) AS (VALUES ${values}) SELECT 1 AS drift WHERE ${Prisma.join(matches, ' OR ')}`)).length)
    }
}

/** Caller provides the verified seal, contiguous receipt prefix and one pinned RR read view.
 * No locking SELECTs here: do not next-key lock the tenant or the rest of the campaign. */
export async function assertLargeResidual(tx: Tx, plan: SealedPlan, committedParts: number): Promise<void> {
    check(Number.isSafeInteger(committedParts) && committedParts >= 0 && committedParts <= plan.parts.length)
    const { scope, parents } = header(plan), cutoff = cutoffSql(scope)
    const pending = { B: new Map<string,string[]>(), M: new Map<string,string[]>(), E: new Map<string,string[]>(), N: new Map<string,string[]>() }
    const counts = new Map(parents.map(p => [p.parentId, { M: 0, E: 0 }]))
    const eventCounts = new Map<string, number>(), removed: Record<Kind, string[][]> = { B: [], M: [], E: [], N: [] }
    for (const p of plan.parts) {
        const { table: t, parentId, rows } = body(p)
        if (p.ordinal <= committedParts) { removed[t].push(...rows); continue }
        if (t === 'M' || t === 'E') counts.get(parentId)![t] += rows.length
        for (const row of rows) {
            pending[t].set(hex(row[0]), expectBytes(t, parentId, row, scope))
            if (t === 'N') { const mid = hex(row[1]); eventCounts.set(mid, (eventCounts.get(mid) ?? 0) + 1) }
        }
    }
    function accept(t: Kind, r: Wire) {
        // Live collision probes used the actual row's keys. They are evidence about the
        // original recovery keys only after this byte-exact comparison succeeds.
        verifyRow(r, pending[t].get(r.idHex)); check((r.collision === 0 || r.collision === BigInt(0)) && pending[t].delete(r.idHex))
    }
    const site = await sourceIndex(tx), batch = table('B', 't', site)
    check(!(await tx.$queryRaw<unknown[]>(sql`SELECT 1 FROM ${batch} WHERE t.siteId = ${bind(scope.siteId)} LIMIT 1 OFFSET 100000`)).length)
    for (const r of await tx.$queryRaw<Wire[]>(sql`SELECT ${projection('B', cutoff)}, 0 AS collision FROM ${batch}
        WHERE t.siteId = ${bind(scope.siteId)} AND t.batchId = ${bind(scope.batchId)} LIMIT ${pending.B.size + 1}`)) accept('B', r)
    check(!pending.B.size)
    for (const { parentId } of parents) {
        // Scan every retained parent, even when B is gone. InnoDB appends the PK to each FK
        // index: one equality range, no global PK walk or OFFSET pagination.
        const messages: Wire[] = []
        for (const t of ['M','E'] as const) {
            let cursor: string | undefined, remaining = counts.get(parentId)![t]
            for (;;) {
                const limit = Math.min(sliceSize, remaining + 1)
                const after: Prisma.Sql = cursor === undefined ? Prisma.empty : sql`AND t.id > ${fromHex(sql`${cursor}`)}`
                const page: Wire[] = await tx.$queryRaw(sql`SELECT ${projection(t, cutoff)}, (${collisionSql(t)}) AS collision
                    FROM ${table(t, 't', ix[t].newsletterBatchId)} WHERE t.newsletterBatchId = ${bind(parentId)} ${after} ORDER BY t.id LIMIT ${limit}`)
                check(page.length <= remaining)
                for (const r of page) { accept(t, r); if (t === 'M') messages.push(r) }
                remaining -= page.length
                if (page.length < limit) { check(!remaining); break }
                cursor = page[page.length - 1].idHex
            }
        }
        // Page contiguous ranges of the parent's message FK index in its actual DB order.
        // Project notifications by JOIN, not by serial round trips for each page of message IDs.
        let i = 0
        while (i < messages.length) {
            const start = i; let expected = 0
            do { expected += eventCounts.get(messages[i++].linkHex) ?? 0 }
            while (i < messages.length && expected + (eventCounts.get(messages[i].linkHex) ?? 0) <= sliceSize)
            const low = start ? sql`AND m.id > ${fromHex(sql`${messages[start-1].idHex}`)}` : Prisma.empty
            const high = i < messages.length ? sql`AND m.id <= ${fromHex(sql`${messages[i-1].idHex}`)}` : Prisma.empty
            // Exceptionally hot single message: seek the notification FK's implicit PK suffix.
            const hot = expected > sliceSize
            let cursor: string | undefined
            for (;;) {
                const after: Prisma.Sql = cursor === undefined ? Prisma.empty : sql`AND t.id > ${fromHex(sql`${cursor}`)}`
                const access: Prisma.Sql = hot ? sql`FROM ${table('N','t',ix.N.messageId)} WHERE t.messageId = ${fromHex(sql`${messages[start].linkHex}`)} ${after} ORDER BY t.id` :
                    sql`FROM ${table('M','m',ix.M.newsletterBatchId)} STRAIGHT_JOIN ${table('N','t',ix.N.messageId)} ON t.messageId = m.messageId ${coll}
                        WHERE m.newsletterBatchId = ${bind(parentId)} ${low} ${high}`
                const limit = hot ? Math.min(sliceSize, expected + 1) : expected + 1
                const page: Wire[] = await tx.$queryRaw(sql`SELECT ${projection('N', cutoff)}, (${collisionSql('N')}) AS collision ${access} LIMIT ${limit}`)
                check(page.length <= expected)
                for (const r of page) accept('N', r)
                expected -= page.length
                if (page.length < limit) { check(!expected); break }
                cursor = page[page.length - 1].idHex
            }
        }
    }
    for (const t of ['B','M','E','N'] as const) { check(!pending[t].size); await absentCommitted(tx, t, removed[t]) }
}

async function lockRows(tx: Tx, t: Kind, scope: LargePlanScope, parent: string, rows: string[][], byMessage = false, shared = false) {
    const items = new Map(rows.map(r => [hex(r[0]), expectBytes(t, parent, r, scope)]))
    const column = byMessage ? 'messageId' : 'id', index = byMessage ? ix.M.messageId : 'PRIMARY'
    const result = await tx.$queryRaw<Wire[]>(sql`SELECT ${projection(t, cutoffSql(scope))} FROM ${table(t,'t',index)}
        WHERE t.${ident(column)} IN (${keys(rows.map(r => r[byMessage ? 1 : 0]))}) ${shared ? Prisma.raw('FOR SHARE') : Prisma.raw('FOR UPDATE')}`)
    check(result.length === rows.length)
    for (const r of result) { verifyRow(r, items.get(r.idHex)); check(items.delete(r.idHex)) }
    check(!items.size)
}
async function lockAbsent(tx: Tx, p: Probe, values: string[]) {
    // Current locking read, not the existing RR snapshot. The equality ranges protect missing
    // children too. InnoDB may lock an adjacent physical gap for a missing key; none of these
    // predicates ranges over a tenant. FOR SHARE needs only SELECT on orphan/SystemMails.
    const found = await tx.$queryRaw<unknown[]>(sql`SELECT 1 AS drift FROM ${table(p.t, 'x', p.index)}
        WHERE x.${ident(p.col)} IN (${keys([...new Set(values)])}) LIMIT 1 FOR SHARE`)
    check(!found.length)
}

/** In the same RR transaction as assertLargeResidual, before recording this part's receipt.
 * The scope scan is deliberately not a write lock. Re-establish ownership using current reads
 * and keep the selected identities, relationships and empty child ranges locked through DML. */
export async function deleteLargePart(tx: Tx, plan: SealedPlan, ordinal: number): Promise<number> {
    check(Number.isSafeInteger(ordinal) && ordinal > 0 && ordinal <= plan.parts.length)
    const { scope } = header(plan), p = plan.parts[ordinal - 1], { table: t, parentId, rows } = body(p)
    check(p.ordinal === ordinal && rows.length === p.rowCount && rows.length > 0 && rows.length <= 500)
    await lockRows(tx, 'B', scope, parentId, [[parentId]], false, t !== 'B')
    if (t === 'N') {
        const needed = new Set(rows.map(r => r[1])), owners: string[][] = []
        for (const part of plan.parts) {
            const b = body(part)
            if (b.table === 'M' && b.parentId === parentId) for (const row of b.rows) if (needed.delete(row[1])) owners.push(row)
            if (!needed.size) break
        }
        check(!needed.size)
        await lockRows(tx, 'M', scope, parentId, owners, true, true)
        for (const c of collisions('M')) await lockAbsent(tx, c, owners.map(r => r[c.slot]))
    }
    if (t !== 'B') await lockRows(tx, t, scope, parentId, rows)
    for (const c of collisions(t)) await lockAbsent(tx, c, rows.map(r => r[c.slot]))
    // Never rely on affectedRows to report a cascade. Hold the parent lock first, then check
    // child FK ranges with a CURRENT read even if the deployed FK action is RESTRICT.
    if (t === 'M') await lockAbsent(tx, probe('N','messageId',1), rows.map(r => r[1]))
    if (t === 'B') for (const child of ['M','E'] as const) await lockAbsent(tx, probe(child,'newsletterBatchId',0), [parentId])
    const owner = t === 'B' ? sql`t.siteId = ${bind(scope.siteId)} AND t.batchId = ${bind(scope.batchId)}` :
        t === 'N' ? sql`t.messageId IN (${keys([...new Set(rows.map(r => r[1]))])})` : sql`t.newsletterBatchId = ${bind(parentId)}`
    // Locked PKs have already passed the full byte comparison. Force the same bounded PK
    // selection in DELETE, not a joined tenant/FK scan whose incidental rows would be locked.
    const affected = await tx.$executeRaw(sql`DELETE t FROM ${table(t,'t','PRIMARY')} WHERE t.id IN (${keys(rows.map(r => r[0]))}) AND ${owner} AND ${old(t, cutoffSql(scope))}`)
    check(affected === p.rowCount); return affected
}
