import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Prisma, PrismaClient } from '../../lib/generated'
import type { JournalTx } from '../../service/newsletter-retention-large-journal'
import { runBatch } from '../../scripts/retention-batch.mjs'

// Delegate the actual transaction (including isolation and budgets). Only the
// tagged write is instrumented; model delegates and all reads stay on that tx.
export function observeWrites(client: PrismaClient, execute: (tx: Prisma.TransactionClient, sql: TemplateStringsArray, ...v: unknown[]) => Promise<number>) {
    return { $transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>, opts: { isolationLevel: Prisma.TransactionIsolationLevel; maxWait: number; timeout: number }) =>
        client.$transaction(tx => work(new Proxy(tx, { get(inner, key) {
            return key === '$executeRaw' ? execute.bind(undefined, inner) : Reflect.get(inner, key)
        } })), opts) } as unknown as PrismaClient
}

// P_S renders a secondary record's indexed columns followed by its PK.
// These synthetic keys are comma/quote-free ASCII. Compare whole fields, not
// substrings; MySQL can print either a string or its 0x byte representation.
export function isCampaignRecord(lockData: string | null, siteId: string, batchId: string) {
    const fields = lockData?.split(',').map(s => s.trim())
    return [siteId, batchId].every((key, i) => fields?.[i] === `'${key}'` || fields?.[i] === key ||
        fields?.[i]?.toLowerCase() === '0x' + Buffer.from(key).toString('hex'))
}

const observationMs = 20_000
const holderMs = 45_000

// First actor pauses inside its transaction; the second announces its actual
// header INSERT *after* all preflight, weight staging and reverse-gap locking.
// Only then start the observation clock. Never commit/release on a missed edge.
export function raceBarrier(smallTimeoutMs: number) {
    const holding = Promise.withResolvers<void>(), inserting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const hold = async () => {
        const timer = setTimeout(() => release.reject(new Error('fixture holder barrier expired')), holderMs)
        holding.resolve()
        try { await release.promise } finally { clearTimeout(timer) }
    }
    async function interleave<A, B>(first: () => Promise<A>, second: () => Promise<B>, smallFirst: boolean, observe: (deadline: number) => Promise<void>) {
        const started = performance.now(), holder = first()
        const early = (actor: string) => () => assert.fail(`${actor} completed before its campaign-key wait`)
        const holderEnded = holder.then(early('holder'))
        await Promise.race([holding.promise, holderEnded])
        const secondStarted = performance.now(), contender = second()
        const results = Promise.allSettled([holder, contender] as const)
        const contenderEnded = contender.then(early('contender'))
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            await Promise.race([inserting.promise, holderEnded, contenderEnded])
            // Both actors still use the real transaction options: 118s seal,
            // 30s small apply. Reserve the full observation window even when
            // setup was slow. A 5s acquisition timeout is not a tx lifetime.
            const deadline = performance.now() + observationMs
            const until = deadline + 1_000 // headroom even for the final bounded P_S query
            assert(until < started + holderMs && until < (smallFirst ? started : secondStarted) + smallTimeoutMs,
                'fixture setup left insufficient live transaction time for observation')
            // A server-side SELECT limit does not cover pool acquisition or return
            // to JS. Do not release on a stale edge if a timer/actor won in flight.
            const expired = () => new Error('fixture campaign-key observation expired')
            await Promise.race([holderEnded, contenderEnded, observe(deadline), new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(expired()), Math.max(0, deadline - performance.now()))
            })])
            if (performance.now() >= deadline) throw expired()
            release.resolve()
        } catch (error) {
            release.reject(error) // abort the held callback, never issue the next statement
            throw error
        } finally { clearTimeout(timer); await results }
        return results
    }
    return { hold, inserting, interleave }
}

// Connection settings alone do not prove which charset the server negotiated.
export async function assertRaceSession(db: Pick<JournalTx, '$queryRaw'>) {
    const [row] = await db.$queryRaw<{ version: string; serverCollation: string; dbCollation: string; collation: string; charset: string; id: bigint; rowWait: bigint; mdlWait: bigint }[]>`
        SELECT VERSION() AS version, @@collation_server AS serverCollation, @@collation_database AS dbCollation, @@session.collation_connection AS collation,
            @@session.character_set_connection AS charset, PS_CURRENT_THREAD_ID() AS id,
            @@session.innodb_lock_wait_timeout AS rowWait, @@session.lock_wait_timeout AS mdlWait`
    assert(Number(row.rowWait) >= 45 && Number(row.mdlWait) >= 45, 'server lock deadlines must outlast the 20s observer')
    assert.equal(row.version, '8.4.7')
    assert.equal(row.serverCollation, 'utf8mb4_0900_ai_ci'); assert.equal(row.dbCollation, 'utf8mb4_0900_ai_ci')
    assert.equal(row.collation, process.env.RETENTION_CI_COLLATION)
    assert.equal(row.charset, row.collation.split('_')[0])
    return row
}

export async function sessionWrites(db: Pick<JournalTx, '$queryRaw'>, thread: bigint) {
    assert.equal((await assertRaceSession(db)).id, thread)
    const rows = await db.$queryRaw<{ Variable_name: string; Value: string }[]>`SHOW SESSION STATUS WHERE Variable_name IN
        ('Com_delete','Com_delete_multi','Com_insert','Com_insert_select','Com_replace','Com_replace_select','Com_update','Com_update_multi')`
    assert.equal(new Set(rows.map(r => r.Variable_name)).size, 8)
    return Object.fromEntries(rows.map(row => [row.Variable_name, row.Value]))
}

// Fixture-only pending rows under a separate random digest; never keyed to a
// campaign or passed to the executor. Stage more undo records on the intended
// survivor than the other tiny transaction's changes + lock structures. No
// new grants, victim retries, session priority changes or manufactured errors.
export async function stageWeight(tx: JournalTx, digest: string, count: 1 | 256) {
    const changed = await tx.$executeRaw`INSERT INTO NewsletterRetentionLargeJournal
        (planSha256, ordinal, entrySha256, bodyJson, rowCount, status, createdAtUtc)
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < ${count})
        SELECT ${digest}, n, ${digest}, '{}', 1, 'pending', UTC_TIMESTAMP(3) FROM seq`
    assert.equal(changed, count)
}
export async function weightCount(tx: Pick<JournalTx, '$queryRaw'>, digest: string) {
    const [row] = await tx.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM NewsletterRetentionLargeJournal WHERE planSha256 = ${digest}`
    return Number(row.n)
}

// Feed the actual rejection into the batch policy, without running a DB
// operation twice. Controls exist ONLY inside this disposable CI directory.
export async function assertBatchRefusal(error: Error, mode: 'simulate' | 'apply', reserved: boolean, campaignSha256: string) {
    const dir = await mkdtemp(join(tmpdir(), 'ci-refusal-'))
    try {
        let attempted = 0
        const counts = { batches: 1, messages: 1, errors: 1, notifications: 1 }
        const summary = await runBatch({ manifest: { skips: [], campaigns: [{ campaignSha256, counts,
            ghost: { recipients: 1, delivered: 1, failed: 0, opened: 0 } }] }, mode, limit: 1,
            lockPath: join(dir, 'fixture-lock'), pausePath: join(dir, 'fixture-latch'),
            now: () => 0, gate: () => true, execute: () => { attempted++; throw error },
            postVerify: () => assert.fail('refusal is not a receipt'), report: () => {} })
        assert.equal(attempted, 1); assert.equal(summary.attempted, 1); assert.equal(summary.succeeded, 0)
        assert.deepEqual(summary.receipts, []); assert.deepEqual(Object.values(summary.counts), [0, 0, 0, 0])
        assert.equal(summary.status, reserved ? 'completed' : 'halted')
        assert.equal(summary.reason, reserved ? null : 'reservation_write_failed')
        assert.equal(summary.stoppedCampaignSha256, reserved ? null : campaignSha256)
        assert.equal(summary.skipped, reserved ? 1 : 0); assert.deepEqual(summary.skips, reserved ? { campaign_reserved: 1 } : {})
        assert.deepEqual(await readdir(dir), reserved ? [] : ['fixture-latch'])
    } finally { await rm(dir, { recursive: true, force: true }) }
}
