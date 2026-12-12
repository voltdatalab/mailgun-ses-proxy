import { createHash } from 'node:crypto'
import { insertCampaignHeader, headerFailure } from './newsletter-retention-campaign-claim.js'
import { proveLargeCampaignAbsent } from './newsletter-retention-large-absence.js'
import { readGhostSnapshotFile } from './newsletter-retention-ghost-snapshot.js'
import { ghostStateSha256 } from './newsletter-retention-ghost-state.mjs'
import { admitLargeCounts, verifyPlanHeader, verifySealedPlan, type SealedPlan } from './newsletter-retention-large-plan.js'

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
export const partBudgetMs = 7_000, closeBudgetMs = 30_000
const partBudget: TransactionOptions = { isolationLevel: 'RepeatableRead', maxWait: 1_000, timeout: partBudgetMs }
// Closing scans every retained key in one RR view. A longer deadline also
// means holding journal row locks and table metadata locks longer. Keep the
// probes nonlocking, the pool and server waits short, and part DELETEs on 7s.
const closeBudget: TransactionOptions = { ...partBudget, timeout: closeBudgetMs }
const fullBudget: TransactionOptions = { isolationLevel: 'RepeatableRead', maxWait: 2_000, timeout: 118_000 }

type Part = SealedPlan['parts'][number]
type Row = {
    planSha256: string; ordinal: number; siteId: string | null; batchId: string | null
    entrySha256: string; bodyJson: string; rowCount: number; status: string
    createdAtUtc: Date; committedAtUtc: Date | null; affectedRows: number | null
    stateVersion: number; finalEvidenceJson: string | null
}
export type PartReceipt = Readonly<{
    planSha256: string; ordinal: number; partSha256: string; affectedRows: number; committedAtUtc: string
}>
export type HeaderState = 'open' | 'suspended' | 'closed'
export type FinalEvidence = Readonly<{
    receiptSha256: string; proxyReadAtUtc: string; ghostReadAtUtc: string; ghostFileSha256: string; ghostStateSha256: string
}>
export type JournalSnapshot = { plan: SealedPlan; receipts: PartReceipt[]; nextOrdinal: number | null;
    state: HeaderState; stateVersion: number; finalEvidence: FinalEvidence | null }
const receiptHash = (receipts: PartReceipt[]) => createHash('sha256').update(JSON.stringify(receipts)).digest('hex')
function utcMs(value: string) {
    const ms = Date.parse(value)
    check(Number.isFinite(ms) && new Date(ms).toISOString() === value, 'invalid evidence timestamp')
    return ms
}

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

// The header INSERT was the InnoDB deadlock victim (1213): its whole
// transaction rolled back. This does NOT prove anyone owns the campaign.
// Surface a distinct non-skip; do not retry or continue on that transaction.
export class JournalHeaderDeadlock extends Error {
    constructor() { super('retention journal: header deadlock; transaction rolled back') }
}
// Only internal refusal objects carry provenance. Never trust a public error
// returned by an earlier call if a driver/adapter throws it in another phase.
const safeReasons = new WeakMap<Error, string>()
function publicRefusal(reason: string) {
    return reason === 'header deadlock' ? new JournalHeaderDeadlock()
        : reason === 'campaign_reserved' ? Object.assign(new Error(reason), { code: reason }) : new Error(`retention journal: ${reason}`)
}
function refusal(reason: string) {
    const error = publicRefusal(reason)
    safeReasons.set(error, reason)
    return error
}
function sanitized(error: unknown, fallback: string) {
    return publicRefusal(error instanceof Error ? safeReasons.get(error) ?? fallback : fallback)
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
// Cache only deeply frozen, fully verified AND admitted copies. An untrusted
// caller cannot make a mutable plan valid across an await by reusing its identity.
const pinned = new WeakSet<SealedPlan>()
function pin(plan: SealedPlan, admit = true) {
    if (pinned.has(plan)) return plan
    // Do not retain externally mutable objects across an await (including the
    // transaction queue). headerJson/bodyJson themselves are immutable strings.
    try {
        // Reject an over-limit legacy header before copying or traversing its part bodies.
        const { planSha256, headerJson } = plan
        if (admit) admitLargeCounts(verifyPlanHeader(planSha256, headerJson).scope.expected)
        const copy = { planSha256, headerJson, parts:structuredClone(plan.parts) }
        verify(copy)
        if (admit) {
            for (const p of copy.parts) Object.freeze(p)
            Object.freeze(copy.parts); Object.freeze(copy); pinned.add(copy)
        }
        return copy
    } catch { throw refusal('invalid sealed plan') }
}
export const pinLargeJournalPlan = (plan: SealedPlan) => pin(plan)
function timestamp(v: Date | null): v is Date { return v instanceof Date && Number.isFinite(v.getTime()) }
function verifyHeader(row: Row, plan: Pick<SealedPlan, 'planSha256' | 'headerJson'>) {
    const { siteId, batchId } = binding(plan)
    check(row.ordinal === 0 && row.planSha256 === plan.planSha256 && row.entrySha256 === plan.planSha256
        && row.bodyJson === plan.headerJson && row.siteId === siteId && row.batchId === batchId && row.rowCount === 0
        && row.affectedRows === null && timestamp(row.createdAtUtc) && Number.isSafeInteger(row.stateVersion) && row.stateVersion >= 0,
    'header mismatch')
    const state = row.status
    check(state === 'open' || state === 'suspended' || state === 'closed', 'invalid header state')
    check(state === 'closed' ? row.stateVersion > 0 && timestamp(row.committedAtUtc) && typeof row.finalEvidenceJson === 'string'
        : row.committedAtUtc === null && row.finalEvidenceJson === null, 'invalid state evidence')
    return state
}
// The caller may distinguish a verified suspension before journal sanitization.
export class JournalPlanSuspended extends Error {}
function requireOpen(state: HeaderState, reason: string) {
    if (state === 'suspended') {
        const error = new JournalPlanSuspended(); safeReasons.set(error,reason); throw error
    }
    check(state === 'open',reason)
}
function receiptOf(row: Row, sha: string, part: Part): PartReceipt | null {
    check(row.planSha256 === sha && row.ordinal === part.ordinal && row.entrySha256 === part.partSha256
        && row.bodyJson === part.bodyJson && row.rowCount === part.rowCount && row.siteId === null && row.batchId === null
        && row.stateVersion === 0 && row.finalEvidenceJson === null && timestamp(row.createdAtUtc), 'part mismatch')
    if (row.status === 'pending') {
        check(row.affectedRows === null && row.committedAtUtc === null, 'invalid pending receipt')
        return null
    }
    check(row.status === 'committed' && row.affectedRows === part.rowCount && timestamp(row.committedAtUtc), 'invalid committed receipt')
    return { planSha256: sha, ordinal: part.ordinal, partSha256: part.partSha256, affectedRows: row.affectedRows, committedAtUtc: row.committedAtUtc.toISOString() }
}
async function snapshot(tx: JournalTx, sha: string): Promise<JournalSnapshot | null> {
    const rows = await tx.$queryRaw<Row[]>`SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(${sha} USING ascii) COLLATE ascii_bin ORDER BY ordinal ASC`
    if (!rows.length) return null
    const [header, ...parts] = rows
    const plan: SealedPlan = { planSha256: sha, headerJson: header.bodyJson, parts: parts.map(p => ({
        ordinal: p.ordinal, partSha256: p.entrySha256, rowCount: p.rowCount, bodyJson: p.bodyJson
    })) }
    verify(plan)
    const state = verifyHeader(header, plan)
    const receipts: PartReceipt[] = []
    for (const [i, row] of parts.entries()) {
        const receipt = receiptOf(row, sha, plan.parts[i])
        if (receipt) {
            check(receipts.length === i, 'non-prefix receipt')
            receipts.push(receipt)
        }
    }
    let finalEvidence: FinalEvidence | null = null
    if (state === 'closed') {
        const { receiptSha256, proxyReadAtUtc, ghostReadAtUtc, ghostFileSha256, ghostStateSha256 } = JSON.parse(header.finalEvidenceJson!)
        finalEvidence = { receiptSha256, proxyReadAtUtc, ghostReadAtUtc, ghostFileSha256, ghostStateSha256 }
        digest(ghostFileSha256)
        check(JSON.stringify(finalEvidence) === header.finalEvidenceJson && receipts.length === parts.length && receiptSha256 === receiptHash(receipts)
            && ghostStateSha256 === JSON.parse(plan.headerJson).scope.ghostStateSha256 && utcMs(proxyReadAtUtc) < utcMs(ghostReadAtUtc)
            && receipts.every(r => utcMs(r.committedAtUtc) <= utcMs(proxyReadAtUtc)) && utcMs(ghostReadAtUtc) <= header.committedAtUtc!.getTime(),
        'invalid closure evidence')
    }
    return { plan, receipts, state, stateVersion: header.stateVersion, finalEvidence,
        nextOrdinal: state === 'open' ? plan.parts[receipts.length]?.ordinal ?? null : null }
}

// Caller already holds the journal's MDL via the snapshot or LIMIT 0 open. Never
// certify an atomic receipt across a nontransactional journal or a changed
// key charset. Match metadata identifiers and the actual shape byte-for-byte.
export async function journalStorage(tx: JournalTx) {
    const rows = await tx.$queryRaw<{ col: string; coll: string; engine: string }[]>`SELECT c.COLUMN_NAME AS col,
        c.COLLATION_NAME AS coll, t.ENGINE AS engine FROM information_schema.COLUMNS c
        JOIN information_schema.TABLES t ON BINARY t.TABLE_SCHEMA = BINARY c.TABLE_SCHEMA AND BINARY t.TABLE_NAME = BINARY c.TABLE_NAME
        WHERE BINARY c.TABLE_SCHEMA = BINARY DATABASE() AND BINARY c.TABLE_NAME = BINARY 'NewsletterRetentionLargeJournal'
        AND BINARY c.COLUMN_NAME IN ('planSha256','entrySha256','status','siteId','batchId') AND BINARY t.TABLE_TYPE = BINARY 'BASE TABLE'`
    const columns = ['planSha256','entrySha256','status','siteId','batchId']
    check(rows.length === columns.length && columns.every((col,i) => rows.some(r => r.col === col && r.engine === 'InnoDB'
        && r.coll === (i < 3 ? 'ascii_bin' : 'utf8mb4_unicode_ci'))), 'unsafe journal storage')
}

/** Same transaction as the caller's retained-key proof. Absence of a header
 * is never evidence that an unacknowledged transaction rolled back. */
export async function readLargeJournalTx(tx: JournalTx, sha: string) {
    digest(sha)
    const stored = await snapshot(tx, sha)
    if (stored) await verifyInstance(tx, stored.plan)
    return stored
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
            const stored = await readLargeJournalTx(tx, sha)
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
async function writeOnce<Tx extends JournalTx, T>(db: JournalDatabase<Tx>, sha: string, ordinal: number, budget: TransactionOptions, work: (tx: Tx) => Promise<T>, preDmlStop?: Error): Promise<T> {
    let entered = false, callbackFinished = false
    try {
        const result = await db.$transaction(async tx => {
            check(!entered, 'transaction replay refused')
            entered = true
            const result = await work(tx)
            callbackFinished = true
            return result
        }, { ...budget })
        check(callbackFinished, 'write callback did not finish')
        return result
    } catch (error) {
        if (callbackFinished) throw new JournalCommitUnknown(sha, ordinal, undefined)
        // Only the invocation's own pre-DML refusal may request a clean partial.
        if (preDmlStop && error === preDmlStop) throw preDmlStop
        throw sanitized(error, 'write failed')
    }
}

/** Insert-only. Duplicate plan/campaign is a conflict, not an upsert. All
 * rows and the exact seal must read back before this one transaction commits. */
export async function persistLargePlan(db: JournalDatabase, input: SealedPlan): Promise<void> {
    const plan = pin(input), { planSha256: sha, headerJson } = plan, { siteId, batchId } = binding(plan)
    await writeOnce(db, sha, 0, fullBudget, async tx => {
        await verifyInstance(tx, plan)
        try {
            await insertCampaignHeader(tx, sha, siteId, batchId, headerJson, 'open')
        } catch (error) {
            const claim = headerFailure(error)
            if (claim === 'header_deadlock') throw refusal('header deadlock')
            throw refusal(claim === 'campaign_reserved' ? 'campaign_reserved' : 'write failed')
        }
        for (const p of plan.parts) {
            check(await tx.$executeRaw`INSERT INTO NewsletterRetentionLargeJournal
                (planSha256, ordinal, entrySha256, bodyJson, rowCount, status, createdAtUtc)
                VALUES (${sha}, ${p.ordinal}, ${p.partSha256}, ${p.bodyJson}, ${p.rowCount}, 'pending', UTC_TIMESTAMP(3))` === 1, 'part insert failed')
        }
        const stored = await snapshot(tx, sha)
        check(stored && stored.state === 'open' && stored.stateVersion === 0 && stored.plan.headerJson === headerJson && !stored.receipts.length && stored.plan.parts.length === plan.parts.length
            && stored.plan.parts.every((p, i) => p.bodyJson === plan.parts[i].bodyJson && p.partSha256 === plan.parts[i].partSha256
                && p.rowCount === plan.parts[i].rowCount && p.ordinal === plan.parts[i].ordinal), 'seal readback mismatch')
    })
}
async function lockRow(tx: JournalTx, sha: string, ordinal: number): Promise<Row> {
    const rows = await tx.$queryRaw<Row[]>`SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(${sha} USING ascii) COLLATE ascii_bin AND ordinal = ${ordinal} FOR UPDATE`
    check(rows.length === 1, 'missing journal row')
    return rows[0]
}

// Check the complete, compact receipt prefix under the header mutex, not just
// the predecessor: a later receipt across a gap is evidence against replaying
// the missing ordinal. Do not fetch every part's LONGTEXT to inspect progress.
type ExpectedProgress = Pick<JournalSnapshot, 'stateVersion' | 'receipts'>
async function committedPrefix(tx: JournalTx, plan: SealedPlan, expected?: ExpectedProgress, locking = true): Promise<number> {
    type Progress = Pick<Row, 'ordinal' | 'entrySha256' | 'rowCount' | 'status' | 'affectedRows' | 'committedAtUtc'>
    const rows = locking ? await tx.$queryRaw<Progress[]>`SELECT ordinal, entrySha256, rowCount, status, affectedRows, committedAtUtc
        FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(${plan.planSha256} USING ascii) COLLATE ascii_bin AND ordinal > 0 ORDER BY ordinal ASC LOCK IN SHARE MODE`
        : await tx.$queryRaw<Progress[]>`SELECT ordinal, entrySha256, rowCount, status, affectedRows, committedAtUtc
            FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(${plan.planSha256} USING ascii) COLLATE ascii_bin AND ordinal > 0 ORDER BY ordinal ASC`
    check(rows.length === plan.parts.length, 'incomplete progress')
    let committed = 0
    for (const [i, row] of rows.entries()) {
        const p = plan.parts[i]
        check(row.ordinal === p.ordinal && row.entrySha256 === p.partSha256 && row.rowCount === p.rowCount, 'part metadata mismatch')
        if (row.status === 'committed') {
            check(committed === i && row.affectedRows === p.rowCount && timestamp(row.committedAtUtc), 'invalid receipt prefix')
            if (expected) {
                const prior = expected.receipts[i]
                check(prior && prior.ordinal === row.ordinal && prior.planSha256 === plan.planSha256 && prior.partSha256 === p.partSha256
                    && prior.affectedRows === row.affectedRows && prior.committedAtUtc === row.committedAtUtc.toISOString(), 'receipt prefix changed')
            }
            committed++
        } else check(row.status === 'pending' && row.affectedRows === null && row.committedAtUtc === null, 'invalid pending receipt')
    }
    check(!expected || expected.receipts.length === committed, 'receipt prefix changed')
    return committed
}

/** A fresh RR view must see the exact ACKed part body, generation and FULL
 * compact progress prefix. Other LONGTEXT bodies are reauthenticated at the
 * next full checkpoint; no write may use one without checking its exact bytes. */
export async function assertLargePartJournalTx(tx: JournalTx, plan: SealedPlan, expected: ExpectedProgress) {
    check(pinned.has(plan), 'verified plan required')
    const ordinal = expected.receipts.length, part = plan.parts[ordinal - 1]
    check(part && part.ordinal === ordinal, 'missing acknowledged part')
    const rows = await tx.$queryRaw<Row[]>`SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(${plan.planSha256} USING ascii) COLLATE ascii_bin
        AND ordinal IN (0, ${ordinal}) ORDER BY ordinal ASC`
    check(rows.length === 2 && verifyHeader(rows[0], plan) === 'open' && rows[0].stateVersion === expected.stateVersion, 'part readback generation changed')
    check(receiptOf(rows[1], plan.planSha256, part), 'part readback missing')
    await committedPrefix(tx, plan, expected, false)
    await verifyInstance(tx, plan)
}

/** The journal owns the interactive transaction boundary. The immutable header
 * is the shared mutex for every part of this plan. No standalone receipt writer;
 * no mutation callback on duplicate, conflict, failed seal, or out-of-order part. */
export async function applyLargeJournalPart<Tx extends JournalTx>(db: JournalDatabase<Tx>, input: SealedPlan, ordinal: number, mutate: ScopedPartMutation<Tx>, prior?: ExpectedProgress, preDmlStop?: Error):
Promise<{ outcome: 'committed' | 'alreadyCommitted'; receipt: PartReceipt }> {
    const plan = pin(input), sha = plan.planSha256
    check(Number.isSafeInteger(ordinal) && ordinal > 0 && ordinal <= plan.parts.length, 'ordinal outside plan')
    const p = plan.parts[ordinal - 1], expected = prior && { stateVersion: prior.stateVersion, receipts: structuredClone(prior.receipts) }
    return writeOnce(db, sha, ordinal, partBudget, async tx => {
        await verifyInstance(tx, plan)
        const header = await lockRow(tx, sha, 0)
        requireOpen(verifyHeader(header, plan), 'plan is not open')
        check(!expected || expected.stateVersion === header.stateVersion, 'state changed before mutation')
        const committed = await committedPrefix(tx, plan, expected)
        check(!expected || ordinal === committed + 1, 'duplicate part refused')
        check(ordinal <= committed + 1, 'previous part not committed')
        const existing = receiptOf(await lockRow(tx, sha, ordinal), sha, p)
        check(Boolean(existing) === (ordinal <= committed), 'receipt changed during verification')
        if (existing) return { outcome: 'alreadyCommitted', receipt: existing }
        const affected = await mutate(tx, Object.freeze({ ...p, planSha256: sha, headerJson: plan.headerJson }))
        check(affected === p.rowCount, 'affected count mismatch')
        check(await tx.$executeRaw`UPDATE NewsletterRetentionLargeJournal
            SET status = 'committed', committedAtUtc = UTC_TIMESTAMP(3), affectedRows = ${affected}
            WHERE planSha256 = CONVERT(${sha} USING ascii) COLLATE ascii_bin AND ordinal = ${ordinal} AND entrySha256 = CONVERT(${p.partSha256} USING ascii) COLLATE ascii_bin
            AND rowCount = ${p.rowCount} AND status = CONVERT('pending' USING ascii) COLLATE ascii_bin AND committedAtUtc IS NULL AND affectedRows IS NULL` === 1, 'receipt transition failed')
        const receipt = receiptOf(await lockRow(tx, sha, ordinal), sha, p)
        check(receipt, 'receipt readback missing')
        return { outcome: 'committed', receipt }
    }, preDmlStop)
}

// A stale operator decision must not resume a later suspension (ABA). Both
// transitions require the version read during the caller's reconciliation.
type ResumeChecks<Tx> = { prior: ExpectedProgress; prove: (tx: Tx) => Promise<void>; guard: () => void }
async function changeState<Tx extends JournalTx>(db: JournalDatabase<Tx>, input: SealedPlan, version: number, from: 'open' | 'suspended', to: 'open' | 'suspended', checks?: ResumeChecks<Tx>) {
    const plan = pin(input, to !== 'suspended'), sha = plan.planSha256
    check(Number.isSafeInteger(version) && version >= 0, 'invalid state version')
    await writeOnce(db, sha, 0, fullBudget, async tx => {
        await verifyInstance(tx, plan)
        const row = await lockRow(tx, sha, 0)
        check(verifyHeader(row, plan) === from && row.stateVersion === version, 'state transition refused')
        await committedPrefix(tx, plan, checks?.prior)
        if (checks) {
            check(checks.prior.stateVersion === version, 'state transition refused')
            await checks.prove(tx) // same RR writer, holding the header mutex through COMMIT
            checks.guard()
        }
        check(await tx.$executeRaw`UPDATE NewsletterRetentionLargeJournal SET status = ${to}, stateVersion = stateVersion + 1
            WHERE planSha256 = CONVERT(${sha} USING ascii) COLLATE ascii_bin AND ordinal = 0 AND status = CONVERT(${from} USING ascii) COLLATE ascii_bin AND stateVersion = ${version}` === 1, 'state transition failed')
        const after = await lockRow(tx, sha, 0)
        check(verifyHeader(after, plan) === to && after.stateVersion === version + 1, 'state readback mismatch')
        checks?.guard()
    })
}
export const suspendLargeJournal = (db: JournalDatabase, plan: SealedPlan, expectedVersion: number) => changeState(db, plan, expectedVersion, 'open', 'suspended')
export const resumeLargeJournal = <Tx extends JournalTx>(db: JournalDatabase<Tx>, plan: SealedPlan, expectedVersion: number, checks?: ResumeChecks<Tx>) =>
    changeState(db, plan, expectedVersion, 'suspended', 'open', checks)

async function observation(tx: JournalTx) {
    const rows = await tx.$queryRaw<{ sessionId: bigint; nowUtc: Date; readOnly: bigint | number }[]>`SELECT CONNECTION_ID() AS sessionId,
        UTC_TIMESTAMP(3) AS nowUtc, @@global.read_only AS readOnly`
    check(rows.length === 1 && (rows[0].readOnly === 0 || rows[0].readOnly === BigInt(0)) && timestamp(rows[0].nowUtc)
        && /^[1-9]\d*$/.test(String(rows[0].sessionId)), 'invalid primary observation')
    return { sessionId: String(rows[0].sessionId), now: rows[0].nowUtc }
}
export type FinalGhostSource = {
    pins: Parameters<typeof readGhostSnapshotFile>[1]; collect: () => Promise<string>
}

// Each independent observation gets a new primary RR view. Release its MDLs
// before collecting Ghost or starting another transaction.
async function absenceView(reader: JournalDatabase, plan: SealedPlan, inspect: (s: JournalSnapshot) => void) {
    try {
        let observed = false
        const view = await reader.$transaction(async tx => {
            await verifyInstance(tx, plan)
            const journal = await snapshot(tx, plan.planSha256)
            check(journal, 'missing journal')
            inspect(journal)
            await proveLargeCampaignAbsent(tx, plan)
            const point = await observation(tx)
            observed = true
            return { ...point, stateVersion: journal.stateVersion, receipts: journal.receipts }
        }, { ...fullBudget })
        check(observed, 'read callback did not finish')
        return view
    } catch (error) { throw sanitized(error, 'final observation failed') }
}

/** Absence is an observation, not a reservation on future source inserts.
 * Collect Ghost after the independent primary proof; re-prove absence in the
 * close writer's own RR view before its CAS. An arrival after that view can
 * coexist with durable closure, so require independent post-ACK readback.
 * The executor's dedicated writer lane sets and verifies 1s row/metadata
 * lock waits before opening any table, independent of the Prisma timeout. */
export async function closeLargeJournal(writer: JournalDatabase, reader: JournalDatabase, input: SealedPlan, ghost: FinalGhostSource, prior?: ExpectedProgress,
    admission?: { beforeDispatch(): Promise<void>; beforeDml(): void | Promise<void>; onGhostMismatch?: () => void; stop: Error }) {
    const plan = pin(input), sha = plan.planSha256
    const expected = prior && { stateVersion: prior.stateVersion, receipts: structuredClone(prior.receipts) }
    const { scope } = JSON.parse(plan.headerJson)
    let collect: FinalGhostSource['collect'], pins: FinalGhostSource['pins']
    try {
        collect = ghost.collect; pins = structuredClone(ghost.pins)
        check(writer !== reader && typeof collect === 'function' && pins.campaignSha256 === scope.campaignSha256, 'independent final sources required')
    } catch (error) { throw sanitized(error, 'final observation failed') }
    const proxy = await absenceView(reader, plan, journal => {
        requireOpen(journal.state, 'incomplete or inactive plan')
        check(journal.receipts.length === plan.parts.length, 'incomplete or inactive plan')
        check(!expected || (journal.stateVersion === expected.stateVersion && receiptHash(journal.receipts) === receiptHash(expected.receipts)),
            'progress changed before final proof')
    })
    let evidence: FinalEvidence
    try {
        const file = await readGhostSnapshotFile(await collect(), pins, undefined, {after:proxy.now,onTotalsMismatch:admission?.onGhostMismatch})
        const state = ghostStateSha256(pins, file.snapshot)
        check(utcMs(file.readAtUtc) > proxy.now.getTime(), 'stale or divergent final Ghost snapshot')
        if (state !== scope.ghostStateSha256) { admission?.onGhostMismatch?.(); throw refusal('stale or divergent final Ghost snapshot') }
        check(proxy.receipts.every(r => utcMs(r.committedAtUtc) <= proxy.now.getTime()), 'invalid final observation')
        evidence = { receiptSha256: receiptHash(proxy.receipts), proxyReadAtUtc: proxy.now.toISOString(), ghostReadAtUtc: file.readAtUtc,
            ghostFileSha256: file.sha256, ghostStateSha256: state }
    } catch (error) { throw sanitized(error, 'final observation failed') }
    const version = proxy.stateVersion
    await admission?.beforeDispatch() // fresh, after both external proofs; no write transaction/locks
    const writerId = await writeOnce(writer, sha, 0, closeBudget, async tx => {
        await verifyInstance(tx, plan)
        const row = await lockRow(tx, sha, 0)
        requireOpen(verifyHeader(row, plan), 'state changed before close')
        check(row.stateVersion === version, 'state changed before close')
        // Preserve the full seal/receipt recheck after Ghost and current journal
        // locks through COMMIT. Only the close writer scans retained source keys;
        // its nonlocking proof never reuses a reader view from before BEGIN.
        check(await committedPrefix(tx, plan, proxy) === plan.parts.length, 'receipts changed before close')
        const journal = await snapshot(tx, sha)
        check(journal?.state === 'open' && journal.stateVersion === version, 'state changed before close')
        check(receiptHash(journal.receipts) === evidence.receiptSha256, 'receipts changed before close')
        await proveLargeCampaignAbsent(tx, plan)
        const local = await observation(tx)
        const freshAt = (time: number) => utcMs(evidence.ghostReadAtUtc) <= time && time - proxy.now.getTime() <= 3_600_000
        check(local.sessionId !== proxy.sessionId && freshAt(local.now.getTime()), 'invalid final observation')
        await admission?.beforeDml() // local authorization, PAUSE and lease only; no network telemetry under locks
        check(await tx.$executeRaw`UPDATE NewsletterRetentionLargeJournal SET status = 'closed', stateVersion = stateVersion + 1,
            finalEvidenceJson = ${JSON.stringify(evidence)}, committedAtUtc = UTC_TIMESTAMP(3)
            WHERE planSha256 = CONVERT(${sha} USING ascii) COLLATE ascii_bin AND ordinal = 0 AND status = CONVERT('open' USING ascii) COLLATE ascii_bin AND stateVersion = ${version}` === 1, 'close transition failed')
        const after = await lockRow(tx, sha, 0)
        check(verifyHeader(after, plan) === 'closed' && after.stateVersion === version + 1 && after.finalEvidenceJson === JSON.stringify(evidence)
            && freshAt(after.committedAtUtc!.getTime()), 'close readback mismatch')
        return local.sessionId
    }, admission?.stop)
    const postClose = await absenceView(reader, plan, journal => {
        check(journal.state === 'closed' && journal.stateVersion === version + 1 && JSON.stringify(journal.finalEvidence) === JSON.stringify(evidence),
            'close readback mismatch')
    })
    check(postClose.sessionId !== writerId, 'independent close readback required')
    return evidence
}
