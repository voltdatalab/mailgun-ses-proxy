import { sealedMatch } from './newsletter-retention-large-proof.js'
import { createHash } from 'node:crypto'
import { Prisma } from '../lib/generated/index.js'
import { ATTESTED_HEADER, partStateHash, type LargePlanScope, type SealedPlan } from './newsletter-retention-large-plan.js'

type Tx = Prisma.TransactionClient
type Kind = 'B' | 'M' | 'E' | 'N'
type Table = Kind | 'O' | 'S'
type Body = { parentId: string; table: Kind; rows: string[][]; stateSha256: string }
type Wire = { idHex: string; ownerHex: string; linkHex: string; oldEnough: number | bigint; collision?: number | bigint; digest: string; typeHex: string; eventTime: string }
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
function header(plan: SealedPlan): { scope: LargePlanScope; parents: { parentId: string }[] } {
    const h = JSON.parse(plan.headerJson); check(h.domain === ATTESTED_HEADER); return h
}
const body = (p: SealedPlan['parts'][number]): Body => JSON.parse(p.bodyJson)
const cutoffSql = (scope: LargePlanScope) => scope.cutoffUtc.slice(0, 23).replace('T', ' ')
function old(kind: Kind, cutoff: string) {
    // DATETIME(3) against canonical UTC wall time, no driver Date/timezone conversion.
    const before = (c: string) => sql`(TO_DAYS(t.${ident(c)}) IS NOT NULL AND t.${ident(c)} >= '1000-01-01' AND t.${ident(c)} < CAST(${cutoff} AS DATETIME(3)))`
    return kind === 'N' ? sql`${before('created')} AND ${before('timestamp')}` : before('created')
}
const links = { B: ['siteId', 'batchId'], M: ['newsletterBatchId', 'messageId'], E: ['newsletterBatchId', 'messageId'], N: ['messageId', 'notificationId'] } as const
// Match the snapshot's SQL normalization, UTF-8 bytes and full DATETIME(3), even
// over a latin1 result connection. Recipient addresses never leave the server.
const parity = (t: Kind) => t === 'B' ? Prisma.empty : t === 'N' ?
    sql`, HEX(CONVERT(t.type USING utf8mb4)) AS typeHex, DATE_FORMAT(t.timestamp, '%Y-%m-%dT%H:%i:%s.%fZ') AS eventTime` :
    sql`, SHA2(LOWER(TRIM(t.toEmail)), 256) AS digest`
const projection = (t: Kind, cutoff: string) => sql`HEX(t.id) AS idHex, HEX(t.${ident(links[t][0])}) AS ownerHex,
    HEX(t.${ident(links[t][1])}) AS linkHex, IF(${old(t, cutoff)}, 1, 0) AS oldEnough${parity(t)}`
function expectBytes(t: Kind, parent: string, row: string[], scope: LargePlanScope) {
    return t === 'B' ? [hex(scope.siteId), hex(scope.batchId)] : t === 'N' ? [hex(row[1]), hex(row[2])] : [hex(parent), hex(row[1])]
}
function projected(t: Kind, r: Wire) {
    check(r && typeof r.idHex === 'string' && typeof r.ownerHex === 'string' && typeof r.linkHex === 'string' &&
        (r.oldEnough === 0 || r.oldEnough === 1 || r.oldEnough === BigInt(0) || r.oldEnough === BigInt(1)))
    if (t === 'M' || t === 'E') check(typeof r.digest === 'string' && r.digest.length === 64)
    if (t === 'N') check(typeof r.typeHex === 'string' && typeof r.eventTime === 'string')
}
function verifyRow(r: Wire, expected: string[] | undefined) {
    sealedMatch(expected && r.ownerHex === expected[0] && r.linkHex === expected[1] && (r.oldEnough === 1 || r.oldEnough === BigInt(1)))
}

function stateOf(t: Kind, r: Wire, owners: Map<string,string>) {
    if (t !== 'N') return [r.digest]
    const recipient = owners.get(r.ownerHex); check(recipient !== undefined)
    return [recipient, r.typeHex, r.eventTime]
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
        const found = await tx.$queryRaw<unknown[]>(sql`WITH retained (${columns}) AS (VALUES ${values}) SELECT 1 AS drift WHERE ${Prisma.join(matches, ' OR ')}`)
        check(Array.isArray(found)); sealedMatch(!found.length)
    }
}

/** Caller provides the verified seal, contiguous receipt prefix and one pinned RR read view.
 * No locking SELECTs here: do not next-key lock the tenant or the rest of the campaign. */
export async function assertLargeResidual(tx: Tx, plan: SealedPlan, committedParts: number): Promise<void> {
    check(Number.isSafeInteger(committedParts) && committedParts >= 0 && committedParts <= plan.parts.length)
    const { scope, parents } = header(plan), cutoff = cutoffSql(scope)
    type Proof = { parentId: string; ordinal: number; expected: string; states: string[][]; remaining: number }
    type Slot = { links: string[]; proof: Proof; i: number }
    const pending = { B: new Map<string,Slot>(), M: new Map<string,Slot>(), E: new Map<string,Slot>(), N: new Map<string,Slot>() }
    const owners = new Map<string,string>()
    const counts = new Map(parents.map(p => [p.parentId, { M: 0, E: 0 }]))
    const eventCounts = new Map<string, number>(), removed: Record<Kind, string[][]> = { B: [], M: [], E: [], N: [] }
    for (const p of plan.parts) {
        const { table: t, parentId, rows, stateSha256 } = body(p)
        if (p.ordinal <= committedParts) { removed[t].push(...rows); continue }
        if (t === 'M' || t === 'E') counts.get(parentId)![t] += rows.length
        const proof: Proof = { parentId, ordinal: p.ordinal, expected: stateSha256, states: [], remaining: rows.length }
        for (const [i,row] of rows.entries()) {
            pending[t].set(hex(row[0]), { links: expectBytes(t, parentId, row, scope), proof, i })
            if (t === 'N') { const mid = hex(row[1]); eventCounts.set(mid, (eventCounts.get(mid) ?? 0) + 1) }
        }
    }
    function accept(t: Kind, r: Wire) {
        // Live collision probes used the actual row's keys. They are evidence about the
        // original recovery keys only after this byte-exact comparison succeeds.
        projected(t,r)
        check(r.collision === 0 || r.collision === 1 || r.collision === BigInt(0) || r.collision === BigInt(1))
        const slot = pending[t].get(r.idHex); sealedMatch(slot); verifyRow(r, slot.links)
        sealedMatch((r.collision === 0 || r.collision === BigInt(0)) && pending[t].delete(r.idHex))
        if (t === 'M') owners.set(r.linkHex, r.digest)
        const proof = slot.proof
        if (t !== 'B') proof.states[slot.i] = stateOf(t, r, owners)
        // DB pages and PK-ordered parts need not align. Once all slots of this
        // part were matched exactly once, verify it and release its transient state.
        if (--proof.remaining === 0) sealedMatch(partStateHash(t, proof.parentId, proof.ordinal, proof.states) === proof.expected)
    }
    const site = await sourceIndex(tx), batch = table('B', 't', site)
    check(!(await tx.$queryRaw<unknown[]>(sql`SELECT 1 FROM ${batch} WHERE t.siteId = ${bind(scope.siteId)} LIMIT 1 OFFSET 100000`)).length)
    for (const r of await tx.$queryRaw<Wire[]>(sql`SELECT ${projection('B', cutoff)}, 0 AS collision FROM ${batch}
        WHERE t.siteId = ${bind(scope.siteId)} AND t.batchId = ${bind(scope.batchId)} LIMIT ${pending.B.size + 1}`)) accept('B', r)
    sealedMatch(!pending.B.size)
    for (const { parentId } of parents) {
        // Scan every retained parent, even when B is gone. InnoDB appends the PK to each FK
        // index: one equality range, no global PK walk or OFFSET pagination.
        owners.clear()
        const messages: Wire[] = []
        for (const t of ['M','E'] as const) {
            let cursor: string | undefined, remaining = counts.get(parentId)![t]
            for (;;) {
                const limit = Math.min(sliceSize, remaining + 1)
                const after: Prisma.Sql = cursor === undefined ? Prisma.empty : sql`AND t.id > ${fromHex(sql`${cursor}`)}`
                const page: Wire[] = await tx.$queryRaw(sql`SELECT ${projection(t, cutoff)}, (${collisionSql(t)}) AS collision
                    FROM ${table(t, 't', ix[t].newsletterBatchId)} WHERE t.newsletterBatchId = ${bind(parentId)} ${after} ORDER BY t.id LIMIT ${limit}`)
                sealedMatch(page.length <= remaining)
                for (const r of page) { accept(t, r); if (t === 'M') messages.push(r) }
                remaining -= page.length
                if (page.length < limit) { sealedMatch(!remaining); break }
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
                sealedMatch(page.length <= expected)
                for (const r of page) accept('N', r)
                expected -= page.length
                if (page.length < limit) { sealedMatch(!expected); break }
                cursor = page[page.length - 1].idHex
            }
        }
    }
    for (const t of ['B','M','E','N'] as const) sealedMatch(!pending[t].size)
    for (const t of ['B','M','E','N'] as const) await absentCommitted(tx, t, removed[t])
}

async function lockRows(tx: Tx, t: Kind, scope: LargePlanScope, parent: string, rows: string[][], byMessage = false, shared = false) {
    const items = new Map(rows.map(r => [hex(r[0]), expectBytes(t, parent, r, scope)]))
    const column = byMessage ? 'messageId' : 'id', index = byMessage ? ix.M.messageId : 'PRIMARY'
    const result = await tx.$queryRaw<Wire[]>(sql`SELECT ${projection(t, cutoffSql(scope))} FROM ${table(t,'t',index)}
        WHERE t.${ident(column)} IN (${keys(rows.map(r => r[byMessage ? 1 : 0]))}) ${shared ? Prisma.raw('FOR SHARE') : Prisma.raw('FOR UPDATE')}`)
    check(Array.isArray(result)); sealedMatch(result.length === rows.length)
    for (const r of result) { projected(t,r); verifyRow(r, items.get(r.idHex)); check(items.delete(r.idHex)) }
    check(!items.size)
    return result
}
async function lockAbsent(tx: Tx, p: Probe, values: string[]) {
    // Current locking read, not the existing RR snapshot. The equality ranges protect missing
    // children too. InnoDB may lock an adjacent physical gap for a missing key; none of these
    // predicates ranges over a tenant. FOR SHARE needs only SELECT on orphan/SystemMails.
    const found = await tx.$queryRaw<unknown[]>(sql`SELECT 1 AS drift FROM ${table(p.t, 'x', p.index)}
        WHERE x.${ident(p.col)} IN (${keys([...new Set(values)])}) LIMIT 1 FOR SHARE`)
    check(Array.isArray(found)); sealedMatch(!found.length)
}

type Fingerprint = { count: number; hash: string | null }
type Membership = Record<'M' | 'E' | 'N', Fingerprint>
const emptyMember: Fingerprint = { count: 0, hash: null }

// A count alone accepts an equal-count substitution. Read only parent membership
// keys (not rawEvent, timestamps, parity, contents, or recipient addresses).
// InnoDB FK indexes cover child PK + FK; the join needs messageId from M, not
// any clustered N lookup. LIMIT is inside the derived table, before grouping.
// A fixed-width leaf commits to BOTH byte strings with an unambiguous separator.
// Binary PK order matches the seal; truncation or ignored SET_VAR cannot match
// the expected hash. At most 60,001 * 32 bytes for the one current parent.
async function parentMembership(tx: Tx, parent: string, expected: Membership) {
    for (const t of ['M','E','N'] as const) {
        const want = expected[t]
        const access = t === 'N' ? sql`FROM ${table('M','m',ix.M.newsletterBatchId)} STRAIGHT_JOIN ${table('N','t',ix.N.messageId)}
            ON t.messageId = m.messageId ${coll} WHERE m.newsletterBatchId = ${bind(parent)}` :
            sql`FROM ${table(t,'t',ix[t].newsletterBatchId)} WHERE t.newsletterBatchId = ${bind(parent)}`
        const result = await tx.$queryRaw<{ n: number | bigint; cap: number | bigint; keysSha: string | null }[]>(sql`
            SELECT /*+ SET_VAR(group_concat_max_len=2000000) */ COUNT(*) AS n, @@session.group_concat_max_len AS cap,
                SHA2(GROUP_CONCAT(UNHEX(SHA2(CONCAT(HEX(k.id), ':', HEX(k.ownerKey)), 256)) ORDER BY BINARY k.id DESC SEPARATOR ''), 256) AS keysSha
            FROM (SELECT t.id, t.${ident(links[t][0])} AS ownerKey ${access} LIMIT ${want.count + 1}) AS k`)
        check(result.length === 1)
        const {n,keysSha,cap} = result[0]
        check(typeof n === 'bigint' || Number.isSafeInteger(n))
        sealedMatch(n === want.count || n === BigInt(want.count))
        if (keysSha !== want.hash) {
            // A missing/truncated aggregate is not an observed membership change.
            check(want.count > 0 && typeof keysSha === 'string' && /^[a-f0-9]{64}$/.test(keysSha) && Number(cap) >= want.count * 32)
            sealedMatch(false)
        }
    }
}

/** Compile only from the caller's verified seal, once OUTSIDE the writer. Parts
 * are PK-ordered and contiguous by parent/table. Build the SHA of every remaining
 * suffix in one reverse pass (copy hash state, don't rehash whole suffixes). */
export function prepareLargeParts(plan: SealedPlan) {
    const { scope } = header(plan), parts = plan.parts.map(body)
    const owners = new Map<string, { parentId: string; row: string[] }>()
    const before: Membership[] = [], after: Membership[] = []
    const newHashes = () => ({ M:createHash('sha256'), E:createHash('sha256'), N:createHash('sha256') })
    let hashes = newHashes(), current: Membership = { M:emptyMember, E:emptyMember, N:emptyMember }
    for (let i = parts.length - 1; i >= 0; i--) {
        const { parentId, table: t, rows } = parts[i]
        if (t === 'B') { hashes = newHashes(); current = { M:emptyMember, E:emptyMember, N:emptyMember } }
        after[i] = current
        if (t !== 'B') {
            for (let k = rows.length - 1; k >= 0; k--) {
                const row = rows[k], owner = t === 'N' ? row[1] : parentId
                hashes[t].update(createHash('sha256').update(hex(row[0]) + ':' + hex(owner), 'ascii').digest())
                if (t === 'M') owners.set(row[1], { parentId, row })
            }
            current = { ...current, [t]: { count:current[t].count + rows.length, hash:hashes[t].copy().digest('hex') } }
        }
        before[i] = current
    }
    function part(ordinal: number) {
        const p = plan.parts[ordinal - 1], b = parts[ordinal - 1]
        check(Number.isSafeInteger(ordinal) && p && p.ordinal === ordinal && b.rows.length === p.rowCount && p.rowCount > 0 && p.rowCount <= 500)
        return b
    }
    return {
        endsParent: (ordinal: number) => part(ordinal).table === 'B',
        async readback(tx: Tx, ordinal: number) {
            const { table: t, parentId, rows } = part(ordinal)
            await sourceIndex(tx)
            await absentCommitted(tx, t, rows)
            await parentMembership(tx, parentId, after[ordinal - 1])
        },
        async remove(tx: Tx, ordinal: number, beforeDelete?: () => Promise<void>) {
            const b = part(ordinal)
            await sourceIndex(tx) // re-open ALL source MDLs and verify live metadata each part
            await parentMembership(tx, b.parentId, before[ordinal - 1])
            return deleteLocked(tx, scope, b, ordinal, owners, beforeDelete)
        },
    }
}

async function deleteLocked(tx: Tx, scope: LargePlanScope, { table: t, parentId, rows, stateSha256 }: Body, ordinal: number,
    ownerIndex: Map<string, { parentId: string; row: string[] }>, beforeDelete?: () => Promise<void>) {
    const recipients = new Map<string,string>()
    await lockRows(tx, 'B', scope, parentId, [[parentId]], false, t !== 'B')
    if (t === 'N') {
        const owners = [...new Set(rows.map(r => r[1]))].map(id => {
            const entry = ownerIndex.get(id); check(entry && entry.parentId === parentId); return entry.row
        })
        for (const m of await lockRows(tx, 'M', scope, parentId, owners, true, true)) recipients.set(m.linkHex, m.digest)
        for (const c of collisions('M')) await lockAbsent(tx, c, owners.map(r => r[c.slot]))
    }
    const locked = t === 'B' ? [] : await lockRows(tx, t, scope, parentId, rows)
    const states = new Map(locked.map(r => [r.idHex, stateOf(t, r, recipients)]))
    sealedMatch(partStateHash(t, parentId, ordinal, t === 'B' ? [] : rows.map(([id]) => states.get(hex(id))!)) === stateSha256)
    for (const c of collisions(t)) await lockAbsent(tx, c, rows.map(r => r[c.slot]))
    // Never rely on affectedRows to report a cascade. Hold the parent lock first, then check
    // child FK ranges with a CURRENT read even if the deployed FK action is RESTRICT.
    if (t === 'M') await lockAbsent(tx, probe('N','messageId',1), rows.map(r => r[1]))
    if (t === 'B') for (const child of ['M','E'] as const) await lockAbsent(tx, probe(child,'newsletterBatchId',0), [parentId])
    const owner = t === 'B' ? sql`t.siteId = ${bind(scope.siteId)} AND t.batchId = ${bind(scope.batchId)}` :
        t === 'N' ? sql`t.messageId IN (${keys([...new Set(rows.map(r => r[1]))])})` : sql`t.newsletterBatchId = ${bind(parentId)}`
    // Locked PKs have already passed the full byte comparison. Force the same bounded PK
    // selection in DELETE, not a joined tenant/FK scan whose incidental rows would be locked.
    await beforeDelete?.()
    const affected = await tx.$executeRaw(sql`DELETE t FROM ${table(t,'t','PRIMARY')} WHERE t.id IN (${keys(rows.map(r => r[0]))}) AND ${owner} AND ${old(t, cutoffSql(scope))}`)
    check(affected === rows.length); return affected
}
