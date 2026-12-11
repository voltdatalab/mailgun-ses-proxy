import { createHash } from 'node:crypto'

const tables = ['N', 'E', 'M', 'B'] as const
type Table = typeof tables[number]
type Counts = Record<Table, number>
type PartSize = 100 | 500
export type LargePlanScope = {
    siteId: string; batchId: string; campaignSha256: string; manifestSha256: string; ghostStateSha256: string
    databaseName: string; serverUuid: string; cutoffUtc: string; expected: Counts; partSize?: PartSize
}
type Batch = { id: string; siteId: string; batchId: string; created: Date }
type Child = { id: string; newsletterBatchId: string; messageId: string; created: Date }
type Event = { id: string; notificationId: string; messageId: string; created: Date; timestamp: Date }
export type LargePlanRows = { B: readonly Batch[]; M: readonly Child[]; E: readonly Child[]; N: readonly Event[] }
export type AttestedRows = { B: LargePlanRows['B']; M: readonly (Child & { digest: string })[];
    E: readonly (Child & { digest: string })[]; N: readonly (Event & { type: string })[] }
export type SealedPlan = {
    planSha256: string; headerJson: string
    parts: { ordinal: number; partSha256: string; bodyJson: string; rowCount: number }[]
}
const HEADER = 'newsletter-retention/large-plan/header/v1'
const PART = 'newsletter-retention/large-plan/part/v1'
export const ATTESTED_HEADER = 'newsletter-retention/large-plan/header/v2'
const ATTESTED_PART = 'newsletter-retention/large-plan/part/v2'
// Admission limits for this in-memory format, not a transaction budget.
export const MAX_LARGE_CHILDREN = 60_000
// Read-only decoding must still authenticate seals written under the old format limit.
const legacyReadChildren = 100_000, maxParents = 256, maxKeyBytes = 768
const maxHeaderBytes = 2 ** 21, maxPartBytes = 2 ** 22
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const zero = (): Counts => ({ B: 0, M: 0, E: 0, N: 0 })
type Parent = { parentId: string; counts: Counts }
type Header = { domain: string; scope: Required<LargePlanScope>; parents: Parent[]; partHashes: string[] }

function check(ok: unknown, reason: string): asserts ok {
    if (!ok) throw new Error(`large plan: ${reason}`)
}
function key(s: string) {
    check(typeof s === 'string' && s.length > 0 && s.length <= maxKeyBytes && Buffer.byteLength(s) <= maxKeyBytes &&
        !/[\p{Cc}\p{Cs}]/u.test(s) && s.trim().length > 0, 'invalid key')
    return s
}
function digest(s: string) {
    check(typeof s === 'string' && s.length === 64 && /^[0-9a-f]+$/.test(s), 'invalid digest')
    return s
}
function counts({ B, M, E, N }: Counts, maxChildren: number): Counts {
    check([B, M, E, N].every(n => Number.isSafeInteger(n) && n >= 0) && B > 0 && B <= maxParents &&
        M + E + N <= maxChildren, 'invalid counts')
    return { B, M, E, N }
}
// Only omitted input selects the pilot default; a sealed header always contains the policy.
export function normalizePartSize(value: unknown = 100): PartSize {
    check(value === 100 || value === 500, 'invalid part size')
    return value
}
export function admitLargeCounts(c: Counts) { counts(c, MAX_LARGE_CHILDREN) }
function scopeOf(s: LargePlanScope, maxChildren: number): Required<LargePlanScope> {
    const { siteId, batchId, campaignSha256, manifestSha256, ghostStateSha256, databaseName, serverUuid, cutoffUtc } = s
    check(typeof cutoffUtc === 'string' && cutoffUtc.length === 24 && Number.isFinite(Date.parse(cutoffUtc)) &&
        new Date(cutoffUtc).toISOString() === cutoffUtc, 'invalid UTC cutoff')
    check(sha(key(batchId)) === digest(campaignSha256), 'campaign digest mismatch')
    return { siteId: key(siteId), batchId, campaignSha256, manifestSha256: digest(manifestSha256),
        ghostStateSha256: digest(ghostStateSha256), databaseName: key(databaseName), serverUuid: key(serverUuid),
        cutoffUtc, expected: counts(s.expected, maxChildren), partSize: normalizePartSize(s.partSize) }
}
function seen(set: Set<string>, id: string) {
    check(!set.has(id), 'duplicate key'); set.add(id)
}
function bounded(s: string, bytes: number) {
    check(typeof s === 'string' && s.length <= bytes && Buffer.byteLength(s) <= bytes, 'oversize or missing JSON')
}
// Some runtimes echo private input fragments in JSON.parse errors.
function parse<T>(json: string): T {
    try { return JSON.parse(json) } catch { throw new Error('large plan: invalid JSON') }
}
function layout(parents: Parent[], partSize: PartSize, visit: (p: Parent, t: Table, start: number, size: number) => void) {
    for (const p of parents) for (const t of tables) for (let i = 0; i < p.counts[t]; i += partSize) {
        visit(p, t, i, Math.min(partSize, p.counts[t] - i))
    }
}

// Header proof for a journal that already has an independently trusted plan digest.
// This alone does NOT prove that the bodies are present or usable.
export function verifyPlanHeader(planSha256: string, headerJson: string): Header {
    bounded(headerJson, maxHeaderBytes)
    check(digest(planSha256) === sha(headerJson), 'header hash mismatch')
    const h = parse<Header>(headerJson)
    const scope = scopeOf(h.scope, legacyReadChildren)
    check(Array.isArray(h.parents) && h.parents.length === scope.expected.B, 'parent count mismatch')
    let last: string | undefined, partCount = 0
    const total = zero()
    const parents = h.parents.map(p => {
        const parentId = key(p.parentId), c = counts(p.counts, legacyReadChildren)
        check((last === undefined || compare(last, parentId) < 0) && c.B === 1 && c.M + c.E > 0, 'invalid parent')
        last = parentId
        for (const t of tables) { total[t] += c[t]; partCount += Math.ceil(c[t] / scope.partSize) }
        return { parentId, counts: c }
    })
    check(tables.every(t => total[t] === scope.expected[t]), 'parent totals mismatch')
    check(Array.isArray(h.partHashes) && h.partHashes.length === partCount, 'part count mismatch')
    check(h.domain === HEADER || h.domain === ATTESTED_HEADER, 'unknown header version')
    const canonical = { domain: h.domain, scope, parents, partHashes: h.partHashes.map(digest) }
    check(JSON.stringify(canonical) === headerJson, 'noncanonical header')
    return canonical
}

// Key tuples are [id, messageId?, notificationId?]. V2 adds only one aggregate
// commitment per part, never addresses, recipient digests, types or event times.
function body(ordinal: number, parentId: string, table: Table, rows: string[][], stateSha256?: string) {
    return stateSha256 === undefined ? JSON.stringify({ domain: PART, ordinal, parentId, table, rows }) :
        JSON.stringify({ domain: ATTESTED_PART, ordinal, parentId, table, rows, stateSha256: digest(stateSha256) })
}
// Tuples follow the exact PK order in the hashed body (never DB collation order).
// B has no mutable parity fields. N includes its owner's normalized recipient so
// the current target check need not lock or expose unrelated members of an M part.
export function partStateHash(table: Table, parentId: string, ordinal: number, states: readonly string[][]) {
    return sha(JSON.stringify(['newsletter-retention/large-plan/parity/v1', table, parentId, ordinal, states]))
}
function attestRows(rows: AttestedRows) {
    const state = { M: new Map<string,string[]>(), E: new Map<string,string[]>(), N: new Map<string,string[]>() }
    const owners = new Map<string,string>()
    for (const t of ['M','E'] as const) for (const r of rows[t]) {
        state[t].set(r.id, [digest(r.digest)])
        if (t === 'M') owners.set(r.messageId, r.digest)
    }
    for (const n of rows.N) {
        const owner = owners.get(n.messageId); check(owner, 'unknown notification message')
        state.N.set(n.id, [owner, Buffer.from(key(n.type)).toString('hex').toUpperCase(), n.timestamp.toISOString().replace('Z','000Z')])
    }
    return (t: Table, parent: string, ordinal: number, keys: string[][]) => partStateHash(t, parent, ordinal, t === 'B' ? [] : keys.map(([id]) => state[t].get(id)!))
}
export function sealAttestedPlan(input: LargePlanScope, rows: AttestedRows): SealedPlan {
    return buildPlan(input, rows, () => attestRows(rows))
}
// #36 key-only format remains readable and persistable, not executable.
export function sealPlan(input: LargePlanScope, rows: LargePlanRows): SealedPlan {
    return buildPlan(input, rows)
}
function buildPlan(input: LargePlanScope, rows: LargePlanRows, evidence?: () => ReturnType<typeof attestRows>): SealedPlan {
    const scope = scopeOf(input, MAX_LARGE_CHILDREN), cutoff = Date.parse(scope.cutoffUtc)
    const old = (d: Date) => check(d instanceof Date && Date.prototype.getTime.call(d) < cutoff, 'invalid or late row')
    for (const t of tables) check(Array.isArray(rows[t]) && rows[t].length === scope.expected[t], 'row count mismatch')
    const groups = new Map<string, Record<Table, string[][]>>()
    for (const b of rows.B) {
        old(b.created)
        check(b.siteId === scope.siteId && b.batchId === scope.batchId, 'parent outside scope')
        check(!groups.has(key(b.id)), 'duplicate parent')
        groups.set(b.id, { B: [[b.id]], M: [], E: [], N: [] })
    }
    const messageOwner = new Map<string, string>(), logicalIds = new Set<string>()
    for (const t of ['M', 'E'] as const) {
        const ids = new Set<string>()
        for (const row of rows[t]) {
            old(row.created)
            const group = groups.get(row.newsletterBatchId)
            check(group, 'unknown parent')
            seen(ids, key(row.id)); seen(logicalIds, key(row.messageId))
            if (t === 'M') messageOwner.set(row.messageId, row.newsletterBatchId)
            group[t].push([row.id, row.messageId])
        }
    }
    const ids = new Set<string>(), notifications = new Set<string>()
    for (const n of rows.N) {
        old(n.created); old(n.timestamp)
        const owner = messageOwner.get(n.messageId)
        check(owner !== undefined, 'unknown notification message')
        seen(ids, key(n.id)); seen(notifications, key(n.notificationId))
        groups.get(owner)!.N.push([n.id, n.messageId, n.notificationId])
    }
    const parents = [...groups.keys()].sort(compare).map(parentId => {
        const g = groups.get(parentId)!
        check(g.M.length + g.E.length > 0, 'empty parent')
        for (const t of tables) g[t].sort((a, b) => compare(a[0], b[0]))
        return { parentId, counts: { B: 1, M: g.M.length, E: g.E.length, N: g.N.length } }
    })
    const attest = evidence?.()
    const parts: SealedPlan['parts'] = []
    layout(parents, scope.partSize, ({ parentId }, t, start, size) => {
        const ordinal = parts.length + 1 // journal ordinal zero is the header
        const keys = groups.get(parentId)![t].slice(start, start + size)
        const bodyJson = body(ordinal, parentId, t, keys, attest?.(t, parentId, ordinal, keys))
        parts.push({ ordinal, partSha256: sha(bodyJson), bodyJson, rowCount: size })
    })
    const headerJson = JSON.stringify({ domain: attest ? ATTESTED_HEADER : HEADER, scope, parents, partHashes: parts.map(p => p.partSha256) })
    return { planSha256: sha(headerJson), headerJson, parts }
}

// Verify the exact persisted bytes, not a reserialization substituted for them.
// Hashes establish consistency, not authenticity: pin planSha256 independently.
export function verifySealedPlan(plan: SealedPlan): void {
    const h = verifyPlanHeader(plan.planSha256, plan.headerJson)
    check(Array.isArray(plan.parts) && plan.parts.length === h.partHashes.length, 'missing or extra part')
    const ids = { B: new Set<string>(), M: new Set<string>(), E: new Set<string>(), N: new Set<string>() }
    const logicalIds = new Set<string>(), notifications = new Set<string>()
    // N precedes M. Keep distinct referenced messages until the owning parent's
    // M parts discharge them; a message on another parent cannot satisfy them.
    const needsMessage = new Set<string>()
    let ordinal = 1, previous = ''
    layout(h.parents, h.scope.partSize, ({ parentId }, t, start, size) => {
        const part = plan.parts[ordinal - 1]
        check(part.ordinal === ordinal && part.rowCount === size && part.partSha256 === h.partHashes[ordinal - 1], 'part metadata mismatch')
        bounded(part.bodyJson, maxPartBytes)
        check(sha(part.bodyJson) === part.partSha256, 'part hash mismatch')
        const { rows, stateSha256 } = parse<{ rows: string[][]; stateSha256: string }>(part.bodyJson)
        check(Array.isArray(rows) && rows.length === size, 'part length mismatch')
        for (const [i, tuple] of rows.entries()) {
            check(Array.isArray(tuple) && tuple.length === (t === 'B' ? 1 : t === 'N' ? 3 : 2), 'invalid key tuple')
            const id = key(tuple[0]); seen(ids[t], id)
            check(start + i === 0 || compare(previous, id) < 0, 'unordered keys')
            previous = id
            if (t === 'B') check(id === parentId && needsMessage.size === 0, 'unresolved parent linkage')
            else {
                const messageId = key(tuple[1])
                if (t === 'N') { needsMessage.add(messageId); seen(notifications, key(tuple[2])) }
                else { seen(logicalIds, messageId); if (t === 'M') needsMessage.delete(messageId) }
            }
        }
        check(body(ordinal, parentId, t, rows, h.domain === ATTESTED_HEADER ? digest(stateSha256) : undefined) === part.bodyJson, 'noncanonical or misplaced part')
        ordinal++
    })
}
