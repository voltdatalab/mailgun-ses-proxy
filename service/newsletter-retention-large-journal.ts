import { verifySealedPlan, type SealedPlan } from './newsletter-retention-large-plan.js'

/** Internal port for Prisma's interactive transaction client. No root client is
 * created or imported here. Every SQL value is bound through a Prisma tag. */
export interface JournalTx {
    $queryRaw<T>(sql: TemplateStringsArray, ...values: unknown[]): Promise<T>
    $executeRaw(sql: TemplateStringsArray, ...values: unknown[]): Promise<number>
}
export interface JournalDatabase<Tx extends JournalTx = JournalTx> {
    $transaction<T>(fn: (tx: Tx) => Promise<T>, options: TransactionOptions): Promise<T>
}
type TransactionOptions = { isolationLevel: 'RepeatableRead'; maxWait: number; timeout: number }
// Acquisition plus transaction runtime. The identity/receipt checks and DML
// share the transaction timeout; never open a second transaction to retry.
const partBudget: TransactionOptions = { isolationLevel: 'RepeatableRead', maxWait: 1_000, timeout: 7_000 }
const fullBudget: TransactionOptions = { isolationLevel: 'RepeatableRead', maxWait: 2_000, timeout: 118_000 }

type Part = SealedPlan['parts'][number]
type Row = {
    planSha256: string; ordinal: number; siteId: string | null; batchId: string | null
    entrySha256: string; bodyJson: string; rowCount: number; status: string
    createdAtUtc: Date; committedAtUtc: Date | null; affectedRows: number | null
}
export type PartReceipt = Readonly<{
    planSha256: string; ordinal: number; partSha256: string; affectedRows: number; committedAtUtc: string
}>
export type JournalSnapshot = { plan: SealedPlan; receipts: PartReceipt[]; nextOrdinal: number | null }

/** Trusted, deferred DML adapter, NOT authorization. The future executor must
 * independently pin the primary/schema, campaign, manifest, cutoff, Ghost state,
 * and live gates. On tx ONLY, lock/revalidate actual rows, relationships and
 * predicates against this sealed header + part, execute exactly those mutations,
 * verify postconditions, and return the actual driver affected count. A count
 * alone cannot prove the identity of changed rows. No other connections,
 * commits, external side effects or retries. Never expose this port to input. */
export type ScopedPartMutation<Tx extends JournalTx> = (tx: Tx, part: Readonly<Part & {
    planSha256: string; headerJson: string
}>) => Promise<number>

// Only our own constant refusal reasons may cross the driver/adapter boundary.
// Rebuild the error rather than forwarding even an annotated journal error.
const safeReasons = new WeakMap<Error, string>()
function refusal(reason: string) {
    const error = new Error(`retention journal: ${reason}`)
    safeReasons.set(error, reason)
    return error
}
function sanitized(error: unknown, fallback: string) {
    return refusal(error instanceof Error ? safeReasons.get(error) ?? fallback : fallback)
}
function check(ok: unknown, reason: string): asserts ok {
    if (!ok) throw refusal(reason)
}
function digest(value: string) {
    check(typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value), 'invalid plan digest')
}
function binding(plan: Pick<SealedPlan, 'headerJson'>) {
    const { siteId, batchId, databaseName, serverUuid } = JSON.parse(plan.headerJson).scope
    check(typeof siteId === 'string' && siteId.length > 0 && typeof batchId === 'string' && batchId.length > 0, 'invalid campaign binding')
    check(typeof databaseName === 'string' && databaseName.length > 0 && typeof serverUuid === 'string' && serverUuid.length > 0, 'invalid instance binding')
    return { siteId, batchId, databaseName, serverUuid }
}
async function verifyInstance(tx: JournalTx, plan: Pick<SealedPlan, 'headerJson'>) {
    const { databaseName, serverUuid } = binding(plan)
    const rows = await tx.$queryRaw<{ databaseName: unknown; serverUuid: unknown }[]>`SELECT DATABASE() AS databaseName, @@server_uuid AS serverUuid`
    check(Array.isArray(rows) && rows.length === 1 && rows[0]?.databaseName === databaseName && rows[0]?.serverUuid === serverUuid, 'instance binding mismatch')
}
function verify(plan: SealedPlan) {
    verifySealedPlan(plan)
    check(plan.parts.length > 0 && plan.parts.every((p, i) => p.ordinal === i + 1 && Number.isSafeInteger(p.rowCount) && p.rowCount > 0), 'invalid sealed ordinals/counts')
}
function pin(plan: SealedPlan) {
    // Do not retain externally mutable objects across an await (including the
    // transaction queue). headerJson/bodyJson themselves are immutable strings.
    try {
        const copy = structuredClone(plan)
        verify(copy)
        return copy
    } catch { throw refusal('invalid sealed plan') }
}
function timestamp(v: Date | null): v is Date { return v instanceof Date && Number.isFinite(v.getTime()) }
function verifyHeader(row: Row, plan: Pick<SealedPlan, 'planSha256' | 'headerJson'>) {
    const { siteId, batchId } = binding(plan)
    check(row.ordinal === 0 && row.planSha256 === plan.planSha256 && row.entrySha256 === plan.planSha256
        && row.bodyJson === plan.headerJson && row.siteId === siteId && row.batchId === batchId && row.rowCount === 0
        && row.status === 'sealed' && row.affectedRows === null && row.committedAtUtc === null && timestamp(row.createdAtUtc), 'header mismatch')
}
function receiptOf(row: Row, sha: string, part: Part): PartReceipt | null {
    check(row.planSha256 === sha && row.ordinal === part.ordinal && row.entrySha256 === part.partSha256
        && row.bodyJson === part.bodyJson && row.rowCount === part.rowCount && row.siteId === null && row.batchId === null
        && timestamp(row.createdAtUtc), 'part mismatch')
    if (row.status === 'pending') {
        check(row.affectedRows === null && row.committedAtUtc === null, 'invalid pending receipt')
        return null
    }
    check(row.status === 'committed' && row.affectedRows === part.rowCount && timestamp(row.committedAtUtc), 'invalid committed receipt')
    return { planSha256: sha, ordinal: part.ordinal, partSha256: part.partSha256, affectedRows: row.affectedRows, committedAtUtc: row.committedAtUtc.toISOString() }
}
async function snapshot(tx: JournalTx, sha: string): Promise<JournalSnapshot | null> {
    const rows = await tx.$queryRaw<Row[]>`SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = ${sha} ORDER BY ordinal ASC`
    if (!rows.length) return null
    const [header, ...parts] = rows
    const plan: SealedPlan = { planSha256: sha, headerJson: header.bodyJson, parts: parts.map(p => ({
        ordinal: p.ordinal, partSha256: p.entrySha256, rowCount: p.rowCount, bodyJson: p.bodyJson
    })) }
    verify(plan)
    verifyHeader(header, plan)
    const receipts: PartReceipt[] = []
    for (const [i, row] of parts.entries()) {
        const receipt = receiptOf(row, sha, plan.parts[i])
        if (receipt) {
            check(receipts.length === i, 'non-prefix receipt')
            receipts.push(receipt)
        }
    }
    return { plan, receipts, nextOrdinal: plan.parts[receipts.length]?.ordinal ?? null }
}

/** Use a fresh, independently pinned primary connection. Null has no header
 * against which to check the instance: it is nonauthoritative, not proof of
 * rollback or permission to replay. */
export function readLargeJournal(db: JournalDatabase, planSha256: string): Promise<JournalSnapshot | null> {
    digest(planSha256)
    return readOnce(db, planSha256)
}
async function readOnce(db: JournalDatabase, sha: string) {
    try {
        let finished = false
        const result = await db.$transaction(async tx => {
            const stored = await snapshot(tx, sha)
            if (stored) await verifyInstance(tx, stored.plan)
            finished = true
            return stored
        }, { ...fullBudget })
        check(finished, 'read callback did not finish')
        return result
    } catch (error) { throw sanitized(error, 'read failed') }
}
export class JournalCommitUnknown extends Error {
    constructor(readonly planSha256: string, readonly ordinal: number, cause: unknown) {
        super('retention journal: commit outcome unknown; stop and reconcile on primary; do not retry')
        void cause // Retain constructor compatibility without exposing driver data.
    }
}
async function writeOnce<Tx extends JournalTx, T>(db: JournalDatabase<Tx>, sha: string, ordinal: number, work: (tx: Tx) => Promise<T>): Promise<T> {
    let entered = false, callbackFinished = false
    try {
        const result = await db.$transaction(async tx => {
            check(!entered, 'transaction replay refused')
            entered = true
            const result = await work(tx)
            callbackFinished = true
            return result
        }, { ...(ordinal === 0 ? fullBudget : partBudget) })
        check(callbackFinished, 'write callback did not finish')
        return result
    } catch (error) {
        if (callbackFinished) throw new JournalCommitUnknown(sha, ordinal, undefined)
        throw sanitized(error, 'write failed')
    }
}

/** Insert-only. Duplicate plan/campaign is a conflict, not an upsert. All
 * rows and the exact seal must read back before this one transaction commits. */
export async function persistLargePlan(db: JournalDatabase, input: SealedPlan): Promise<void> {
    const plan = pin(input), { planSha256: sha, headerJson } = plan, { siteId, batchId } = binding(plan)
    await writeOnce(db, sha, 0, async tx => {
        await verifyInstance(tx, plan)
        check(await tx.$executeRaw`INSERT INTO NewsletterRetentionLargeJournal
            (planSha256, ordinal, siteId, batchId, entrySha256, bodyJson, rowCount, status, createdAtUtc)
            VALUES (${sha}, 0, ${siteId}, ${batchId}, ${sha}, ${headerJson}, 0, 'sealed', UTC_TIMESTAMP(3))` === 1, 'header insert failed')
        for (const p of plan.parts) {
            check(await tx.$executeRaw`INSERT INTO NewsletterRetentionLargeJournal
                (planSha256, ordinal, entrySha256, bodyJson, rowCount, status, createdAtUtc)
                VALUES (${sha}, ${p.ordinal}, ${p.partSha256}, ${p.bodyJson}, ${p.rowCount}, 'pending', UTC_TIMESTAMP(3))` === 1, 'part insert failed')
        }
        const stored = await snapshot(tx, sha)
        check(stored && stored.plan.headerJson === headerJson && !stored.receipts.length && stored.plan.parts.length === plan.parts.length
            && stored.plan.parts.every((p, i) => p.bodyJson === plan.parts[i].bodyJson && p.partSha256 === plan.parts[i].partSha256
                && p.rowCount === plan.parts[i].rowCount && p.ordinal === plan.parts[i].ordinal), 'seal readback mismatch')
    })
}
async function lockRow(tx: JournalTx, sha: string, ordinal: number): Promise<Row> {
    const rows = await tx.$queryRaw<Row[]>`SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = ${sha} AND ordinal = ${ordinal} FOR UPDATE`
    check(rows.length === 1, 'missing journal row')
    return rows[0]
}

// Check the complete, compact receipt prefix under the header mutex, not just
// the predecessor: a later receipt across a gap is evidence against replaying
// the missing ordinal. Do not fetch every part's LONGTEXT to inspect progress.
async function committedPrefix(tx: JournalTx, plan: SealedPlan): Promise<number> {
    type Progress = Pick<Row, 'ordinal' | 'entrySha256' | 'rowCount' | 'status' | 'affectedRows' | 'committedAtUtc'>
    const rows = await tx.$queryRaw<Progress[]>`SELECT ordinal, entrySha256, rowCount, status, affectedRows, committedAtUtc
        FROM NewsletterRetentionLargeJournal WHERE planSha256 = ${plan.planSha256} AND ordinal > 0 ORDER BY ordinal ASC LOCK IN SHARE MODE`
    check(rows.length === plan.parts.length, 'incomplete progress')
    let committed = 0
    for (const [i, row] of rows.entries()) {
        const p = plan.parts[i]
        check(row.ordinal === p.ordinal && row.entrySha256 === p.partSha256 && row.rowCount === p.rowCount, 'part metadata mismatch')
        if (row.status === 'committed') {
            check(committed === i && row.affectedRows === p.rowCount && timestamp(row.committedAtUtc), 'invalid receipt prefix')
            committed++
        } else check(row.status === 'pending' && row.affectedRows === null && row.committedAtUtc === null, 'invalid pending receipt')
    }
    return committed
}

/** The journal owns the interactive transaction boundary. The immutable header
 * is the shared mutex for every part of this plan. No standalone receipt writer;
 * no mutation callback on duplicate, conflict, failed seal, or out-of-order part. */
export async function applyLargeJournalPart<Tx extends JournalTx>(db: JournalDatabase<Tx>, input: SealedPlan, ordinal: number, mutate: ScopedPartMutation<Tx>):
Promise<{ outcome: 'committed' | 'alreadyCommitted'; receipt: PartReceipt }> {
    const plan = pin(input), sha = plan.planSha256
    check(Number.isSafeInteger(ordinal) && ordinal > 0 && ordinal <= plan.parts.length, 'ordinal outside plan')
    const p = plan.parts[ordinal - 1]
    return writeOnce(db, sha, ordinal, async tx => {
        await verifyInstance(tx, plan)
        verifyHeader(await lockRow(tx, sha, 0), plan)
        const committed = await committedPrefix(tx, plan)
        check(ordinal <= committed + 1, 'previous part not committed')
        const existing = receiptOf(await lockRow(tx, sha, ordinal), sha, p)
        check(Boolean(existing) === (ordinal <= committed), 'receipt changed during verification')
        if (existing) return { outcome: 'alreadyCommitted', receipt: existing }
        const affected = await mutate(tx, Object.freeze({ ...p, planSha256: sha, headerJson: plan.headerJson }))
        check(affected === p.rowCount, 'affected count mismatch')
        check(await tx.$executeRaw`UPDATE NewsletterRetentionLargeJournal
            SET status = 'committed', committedAtUtc = UTC_TIMESTAMP(3), affectedRows = ${affected}
            WHERE planSha256 = ${sha} AND ordinal = ${ordinal} AND entrySha256 = ${p.partSha256}
            AND rowCount = ${p.rowCount} AND status = 'pending' AND committedAtUtc IS NULL AND affectedRows IS NULL` === 1, 'receipt transition failed')
        const receipt = receiptOf(await lockRow(tx, sha, ordinal), sha, p)
        check(receipt, 'receipt readback missing')
        return { outcome: 'committed', receipt }
    })
}
