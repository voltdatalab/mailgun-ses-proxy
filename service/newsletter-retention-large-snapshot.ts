import { createHash } from 'node:crypto'
import type { JournalDatabase } from './newsletter-retention-large-journal.js'
import { Prisma } from '../lib/generated/index.js'
import { readGhostSnapshotFile } from './newsletter-retention-ghost-snapshot.js'
import { ghostStateSha256 } from './newsletter-retention-ghost-state.mjs'
import { admitLargeCounts, normalizePartSize, sealAttestedPlan, type LargePlanScope } from './newsletter-retention-large-plan.js'

type Tx = Pick<Prisma.TransactionClient, '$queryRaw'>
type GhostPins = Parameters<typeof readGhostSnapshotFile>[1]
type Ghost = Awaited<ReturnType<typeof readGhostSnapshotFile>>['snapshot']
export type LargeSnapshotInput = {
    proxy: JournalDatabase<Prisma.TransactionClient>
    scope: LargePlanScope
    ghost: { path: string; pins: GhostPins }
    /** Only preparation uses a fresh manifest; nightly resumes the fixed journal. */
    manifestCreatedAtUtc?: string
    /** On replay, compare against this independently retained seal, not just counts. */
    priorPlanSha256?: string
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const digest = (s: unknown): s is string => typeof s === 'string' && s.length === 64 && !/[^0-9a-f]/.test(s)
function check(ok: unknown): asserts ok { if (!ok) throw new Error('large campaign snapshot rejected') }
function utc(s: string) {
    check(typeof s === 'string' && s.length === 24)
    const d = new Date(s)
    check(Number.isFinite(d.getTime()) && d.toISOString() === s)
    return d
}
const pageSize = 512, keyLimit = 128
const tables = ['NewsletterBatch', 'NewsletterMessages', 'NewsletterErrors', 'NewsletterNotifications',
    'NewsletterNotificationOrphan', 'SystemMails'] as const
type Table = typeof tables[number]
// Only fixed identifiers and the validated I_S collation name go through raw().
// Scope, cursors and every IN key remain binds.
const ident = (name: string) => Prisma.raw('`' + name + '`')
const tableList = Prisma.join([...tables])
const datetime = (col: 'created' | 'timestamp') => Prisma.sql`DATE_FORMAT(${ident(col)}, '%Y-%m-%dT%H:%i:%s.%fZ')`
function oldDate(wire: string, cutoff: Date) {
    // Do not let the adapter's local timezone or JS date normalization reinterpret a DATETIME.
    check(typeof wire === 'string' && wire.length === 27 && /^[1-9]\d{3}-/.test(wire) && wire.endsWith('000Z'))
    const d = utc(wire.slice(0, 23) + 'Z'); check(d < cutoff); return d
}
const batchSiteIndexes = ['NewsletterBatch_siteId', 'NewsletterBatch_siteId_idx'] as const
const index = {
    NewsletterBatch: {}, // The siteId index is selected from batchSiteIndexes per transaction.
    NewsletterMessages: { newsletterBatchId: 'NewsletterMessages_newsletterBatchId_fkey', messageId: 'NewsletterMessages_messageId_key' },
    NewsletterErrors: { newsletterBatchId: 'NewsletterErrors_newsletterBatchId_fkey', messageId: 'NewsletterErrors_messageId_key' },
    NewsletterNotifications: { messageId: 'NewsletterNotifications_messageId_fkey', notificationId: 'NewsletterNotifications_notificationId_key' },
    NewsletterNotificationOrphan: { messageId: 'idx_newsletter_notification_orphans_message_reconciled_created', notificationId: 'NewsletterNotificationOrphan_notificationId_key' },
    SystemMails: { messageId: 'SystemMails_messageId_key' },
} as const
const access = <T extends Table>(table: T, key: keyof typeof index[T]) =>
    Prisma.sql`${ident(table)} FORCE INDEX (${ident(index[table][key] as string)})`

async function verifySource(tx: Tx, scope: LargePlanScope, cutoff: Date) {
    const identity = await tx.$queryRaw<{ dbHex: string; uuid: string; version: string; vendor: string; zone: string; systemZone: string; nowUtc: string }[]>`
        SELECT HEX(CONVERT(DATABASE() USING utf8mb4)) AS dbHex, @@server_uuid AS uuid, VERSION() AS version, @@version_comment AS vendor,
        @@session.time_zone AS zone, @@system_time_zone AS systemZone,
        DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.%fZ') AS nowUtc`
    const [s] = identity
    check(identity.length === 1 && decodeHex(s.dbHex) === scope.databaseName && s.uuid === scope.serverUuid &&
        /^8\.\d+\.\d+(?:$|-)/.test(s.version) && /^MySQL (?:Community|Enterprise) Server\b/.test(s.vendor))
    check(['+00:00','UTC','Etc/UTC'].includes(s.zone) || (s.zone === 'SYSTEM' && ['UTC','Etc/UTC'].includes(s.systemZone)))
    check(s.nowUtc.length === 27 && s.nowUtc.endsWith('000Z'))
    const now = utc(s.nowUtc.slice(0, 23) + 'Z')
    check(cutoff.getTime() <= now.getTime() - 90 * 86400_000)
    // Open all named source tables before inspecting their non-MVCC metadata. Ordinary SELECT
    // retains shared metadata locks for this transaction; no row locks or table-lock commands.
    // Refer to a granted column on each table; SystemMails has column-level SELECT only.
    const ids = tables.map(t => Prisma.sql`${ident(t)}.\`id\``)
    await tx.$queryRaw(Prisma.sql`SELECT ${Prisma.join(ids, ', ')} FROM ${Prisma.join(tables.map(ident), ', ')} LIMIT 0`)
    const engines = await tx.$queryRaw<{ name: string; engine: string; kind: string }[]>(Prisma.sql`
        SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_TYPE AS kind FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${tableList})`)
    check(engines.length === tables.length && tables.every(t => engines.some(r => r.name === t && r.engine === 'InnoDB' && r.kind === 'BASE TABLE')))
    // A name alone does not establish an index's filtering/uniqueness semantics. For
    // paged reads use the single-column secondary index (InnoDB appends the primary id).
    const stats = await tx.$queryRaw<{ tbl: string; idx: string; col: string | null; seq: number | bigint; nu: number | bigint; prefixLen: number | null; direction: string | null }[]>(Prisma.sql`
        SELECT TABLE_NAME AS tbl, INDEX_NAME AS idx, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq, NON_UNIQUE AS nu, SUB_PART AS prefixLen, COLLATION AS direction
        FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${tableList})
        AND IS_VISIBLE = 'YES' AND INDEX_TYPE = 'BTREE'`)
    const batchIndex = batchSiteIndexes.find(name => {
        const parts = stats.filter(r => r.tbl === 'NewsletterBatch' && r.idx === name)
        return parts.length === 1 && parts[0].col === 'siteId' && Number(parts[0].seq) === 1 &&
            Number(parts[0].nu) === 1 && parts[0].prefixLen === null && parts[0].direction === 'A'
    })
    check(batchIndex)
    for (const t of tables) {
        for (const [col, idx] of Object.entries({ id: 'PRIMARY', ...index[t] })) {
            const parts = stats.filter(r => r.tbl === t && r.idx === idx)
            check(parts.some(r => r.col === col && Number(r.seq) === 1 && r.prefixLen === null))
            if (idx !== index.NewsletterNotificationOrphan.messageId) check(parts.length === 1)
            if (idx === 'PRIMARY' || idx.endsWith('_key')) check(parts.every(r => Number(r.nu) === 0))
        }
    }
    // Keep comparisons compatible across all correlation/probe columns. In particular,
    // a binary orphan index must not hide an alias which equals a message in its own table.
    const columns = await tx.$queryRaw<{ tbl: string; col: string; dtype: string; precisionMs: number | bigint | null; coll: string | null }[]>(Prisma.sql`
        SELECT TABLE_NAME AS tbl, COLUMN_NAME AS col, DATA_TYPE AS dtype, DATETIME_PRECISION AS precisionMs, COLLATION_NAME AS coll
        FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${tableList})
        AND COLUMN_NAME IN ('id','siteId','batchId','newsletterBatchId','messageId','notificationId','created','timestamp')`)
    const coll = columns.find(c => c.tbl === 'NewsletterBatch' && c.col === 'id')?.coll
    check(typeof coll === 'string' && /^utf8mb4_[a-z0-9_]+$/.test(coll))
    for (const t of tables) {
        for (const col of ['id', ...Object.keys(index[t]), ...(t === 'NewsletterBatch' ? ['siteId', 'batchId'] : [])]) {
            check(columns.some(c => c.tbl === t && c.col === col && c.dtype === 'varchar' && c.coll === coll))
        }
        if (['NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications'].includes(t)) {
            for (const col of t === 'NewsletterNotifications' ? ['created', 'timestamp'] : ['created']) {
                check(columns.some(c => c.tbl === t && c.col === col && c.dtype === 'datetime' && Number(c.precisionMs) === 3))
            }
        }
    }
    return { now, batchIndex, coll }
}

type Wire = { id: string; created: string }
type Parent = Wire & { siteId: string; batchId: string }
type Child = Wire & { newsletterBatchId: string; messageId: string; digest: string }
type Event = Wire & { notificationId: string; messageId: string; timestamp: string; type: string }
// Transport keys as ASCII hex so even a latin1 result connection cannot turn a
// recovery key into '?'. Never ORDER BY these aliases: cursors use the source index collation.
const parentKeys = ['id','siteId','batchId'] as const, childKeys = ['id','newsletterBatchId','messageId'] as const
const eventKeys = ['id','messageId','notificationId','type'] as const
const hexColumns = (cols: readonly string[]) => Prisma.join(cols.map(c => {
    // Unlike the actual keys, event type does not participate in indexed joins
    // and is not required by verifySource to have a utf8mb4 backing column.
    const text = c === 'type' ? Prisma.sql`CONVERT(\`type\` USING utf8mb4)` : ident(c)
    return Prisma.sql`HEX(${text}) AS ${ident(c + 'Hex')}`
}))
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
function decodeHex(value: unknown) {
    check(typeof value === 'string' && value.length <= 2 * 768 && value.length % 2 === 0 && !/[^0-9A-F]/.test(value))
    return utf8.decode(Buffer.from(value, 'hex'))
}
// On the reverse path send non-ASCII keys as ASCII hex. Keep the indexed column
// bare and the reconstructed bound value in the verified *column* collation so
// SQL still finds aliases, which the byte-exact JS ownership check must refuse.
const bindKey = (s: string, coll: string) => /^[\x20-\x7e]*$/.test(s) ? s :
    Prisma.sql`CONVERT(UNHEX(${Buffer.from(s, 'utf8').toString('hex')}) USING utf8mb4) COLLATE ${ident(coll)}`
const key = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 764
function* slices<T>(keys: T[]) { for (let i = 0; i < keys.length; i += keyLimit) yield keys.slice(i, i + keyLimit) }
// Page the filtering index, not an OFFSET or a global PK walk. No age or event-type
// predicate: extra, young, and collation-only matches must be observed and refused.
async function pages<R extends Wire>(tx: Tx, expected: number, groups: Iterable<string[]>, cols: readonly string[],
    sql: (keys: string[], last: R | undefined, limit: number) => Prisma.Sql, validate: (r: R, keys: Set<string>) => void) {
    const rows: R[] = [], seen = new Set<string>()
    for (const group of groups) {
        const keys = new Set(group)
        let last: R | undefined
        for (;;) {
            const limit = Math.min(pageSize, expected - rows.length + 1)
            const page = await tx.$queryRaw<Record<string, unknown>[]>(sql(group, last, limit))
            check(page.length <= limit && rows.length + page.length <= expected)
            for (const wire of page) {
                for (const c of cols) { wire[c] = decodeHex(wire[c + 'Hex']); delete wire[c + 'Hex'] }
                const row = wire as R
                check(key(row.id) && !seen.has(row.id)); seen.add(row.id)
                validate(row, keys); rows.push(row)
            }
            if (page.length < limit) break
            last = rows[rows.length - 1]
        }
    }
    check(rows.length === expected); return rows
}
const after = <K extends 'newsletterBatchId' | 'messageId'>(col: K, last: ({ id: string } & Record<K,string>) | undefined, coll: string) =>
    last ? Prisma.sql`AND (${ident(col)} > ${bindKey(last[col], coll)} OR (${ident(col)} = ${bindKey(last[col], coll)} AND id > ${bindKey(last.id, coll)}))` : Prisma.empty
async function absent<T extends Table>(tx: Tx, coll: string, table: T, col: keyof typeof index[T] & string, keys: string[]) {
    for (const group of slices(keys)) {
        const rows = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 FROM ${access(table, col)} WHERE ${ident(col)} IN (${Prisma.join(group.map(k => bindKey(k, coll)))}) LIMIT 1`)
        check(rows.length === 0)
    }
}
async function selectAndSeal(tx: Tx, scope: LargePlanScope, cutoff: Date, ghost: Ghost, batchIndex: typeof batchSiteIndexes[number], coll: string) {
    // The existing schema has a leading siteId index but no (siteId, batchId)
    // index. Bound the worst-case tenant scan in this same read view. Only a
    // constant leaves this covering probe; no unrelated campaign key is projected.
    const batchAccess = Prisma.sql`\`NewsletterBatch\` FORCE INDEX (${ident(batchIndex)})`
    const excess = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 AS excess FROM ${batchAccess}
        WHERE siteId = ${bindKey(scope.siteId, coll)} LIMIT 1 OFFSET 100000`)
    check(excess.length === 0)
    const parents = await pages<Parent>(tx, scope.expected.B, [[scope.siteId]], parentKeys, (_, last, limit) => Prisma.sql`
        SELECT ${hexColumns(parentKeys)}, ${datetime('created')} AS created FROM ${batchAccess}
        WHERE siteId = ${bindKey(scope.siteId, coll)} AND batchId = ${bindKey(scope.batchId, coll)} ${last ? Prisma.sql`AND id > ${bindKey(last.id, coll)}` : Prisma.empty}
        ORDER BY id LIMIT ${limit}`, r => check(r.siteId === scope.siteId && r.batchId === scope.batchId))
    const B = parents.map(r => ({ ...r, created: oldDate(r.created, cutoff) }))
    const parentIds = B.map(r => r.id)
    const children = (table: 'NewsletterMessages' | 'NewsletterErrors', expected: number) => pages<Child>(tx, expected,
        slices(parentIds), childKeys, (keys, last, limit) => Prisma.sql`SELECT ${hexColumns(childKeys)},
        SHA2(LOWER(TRIM(toEmail)), 256) AS digest, ${datetime('created')} AS created FROM ${access(table, 'newsletterBatchId')}
        WHERE newsletterBatchId IN (${Prisma.join(keys.map(k => bindKey(k, coll)))}) ${after('newsletterBatchId', last, coll)} ORDER BY newsletterBatchId, id LIMIT ${limit}`,
        (r, keys) => check(keys.has(r.newsletterBatchId) && key(r.messageId) && digest(r.digest) && r.digest !== emptyDigest))
    const messages = await children('NewsletterMessages', scope.expected.M), errors = await children('NewsletterErrors', scope.expected.E)
    const project = (r: Child) => ({ id: r.id, newsletterBatchId: r.newsletterBatchId, messageId: r.messageId, digest: r.digest, created: oldDate(r.created, cutoff) })
    const M = messages.map(project), E = errors.map(project)
    const mids = M.map(r => r.messageId), eids = E.map(r => r.messageId), ids = [...mids, ...eids]
    check(new Set(ids).size === ids.length)
    await absent(tx, coll, 'NewsletterMessages', 'messageId', eids)
    await absent(tx, coll, 'NewsletterErrors', 'messageId', mids)
    await absent(tx, coll, 'SystemMails', 'messageId', ids)
    await absent(tx, coll, 'NewsletterNotificationOrphan', 'messageId', ids)
    await absent(tx, coll, 'NewsletterNotifications', 'messageId', eids)
    const events = await pages<Event>(tx, scope.expected.N, slices(mids), eventKeys, (keys, last, limit) => Prisma.sql`
        SELECT ${hexColumns(eventKeys)}, ${datetime('timestamp')} AS timestamp, ${datetime('created')} AS created
        FROM ${access('NewsletterNotifications', 'messageId')} WHERE messageId IN (${Prisma.join(keys.map(k => bindKey(k, coll)))}) ${after('messageId', last, coll)}
        ORDER BY messageId, id LIMIT ${limit}`, (r, keys) => check(keys.has(r.messageId) && key(r.notificationId) && key(r.type)))
    const N = events.map(r => ({ id: r.id, notificationId: r.notificationId, messageId: r.messageId, type: r.type,
        created: oldDate(r.created, cutoff), timestamp: oldDate(r.timestamp, cutoff) }))
    const nids = N.map(r => r.notificationId); check(new Set(nids).size === nids.length)
    await absent(tx, coll, 'NewsletterNotificationOrphan', 'notificationId', nids)

    // #34 recipient parity: distinct recipient membership plus both final-state times at
    // common (second) precision. Neither repeated opens nor provider-only history is a veto.
    const recipient = new Map([...messages, ...errors].map(r => [r.messageId, r.digest]))
    const outcomes = new Map(Array.from(recipient.values(), d => [d, { delivered: null, failed: null } as Record<'delivered' | 'failed', string | null>]))
    for (const [i, event] of events.entries()) {
        if (event.type !== 'delivered' && event.type !== 'failed') continue
        const state = outcomes.get(recipient.get(event.messageId)!)!, second = N[i].timestamp.toISOString().slice(0, 19)
        check(state[event.type] === null || state[event.type] === second); state[event.type] = second
    }
    check(ghost.recipients.length === outcomes.size)
    for (const g of ghost.recipients) {
        const state = outcomes.get(g.digest)
        check(state && state.delivered === (g.deliveredAt?.slice(0, 19) ?? null) && state.failed === (g.failedAt?.slice(0, 19) ?? null))
    }
    return sealAttestedPlan(scope, { B, M, E, N })
}
const emptyDigest = sha('')

// The caller supplies independent scope/manifest and Ghost pins, NOT a list of candidate
// rows. Replaying a fixed cutoff on an unchanged source yields the same seal; consumers
// must compare the complete seal to their trusted prior seal, never just the four counts.
export async function loadLargeCampaignPlan({ proxy, scope: supplied, ghost: suppliedGhost, priorPlanSha256, manifestCreatedAtUtc }: LargeSnapshotInput) {
    try {
        const scope = structuredClone(supplied), ghost = structuredClone(suppliedGhost)
        scope.partSize = normalizePartSize(scope.partSize)
        check(key(scope.siteId) && key(scope.batchId) && key(scope.databaseName) && key(scope.serverUuid))
        check(sha(scope.batchId) === scope.campaignSha256 && digest(scope.manifestSha256) && digest(scope.ghostStateSha256))
        admitLargeCounts(scope.expected)
        check(ghost.pins.campaignSha256 === scope.campaignSha256)
        check(priorPlanSha256 === undefined || digest(priorPlanSha256))
        const cutoff = utc(scope.cutoffUtc)
        return await proxy.$transaction(async tx => {
            const { now, batchIndex, coll } = await verifySource(tx, scope, cutoff)
            if (manifestCreatedAtUtc !== undefined) {
                const age = now.getTime() - utc(manifestCreatedAtUtc).getTime()
                check(age >= 0 && age < 86400_000)
            }
            const { snapshot } = await readGhostSnapshotFile(ghost.path, ghost.pins, now)
            check(ghostStateSha256(ghost.pins, snapshot) === scope.ghostStateSha256)
            const plan = await selectAndSeal(tx, scope, cutoff, snapshot, batchIndex, coll)
            check(priorPlanSha256 === undefined || plan.planSha256 === priorPlanSha256)
            return plan
        }, { isolationLevel: 'RepeatableRead', maxWait: 5_000, timeout: 120_000 })
    } catch { // No driver messages, keys, recipient digests, raw SQL or file paths in a refusal.
        throw new Error('large campaign snapshot rejected')
    }
}
