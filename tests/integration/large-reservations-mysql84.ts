/** Hosted fixture only. Called on the migrated private primary, using one connection per pool. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Prisma, PrismaClient } from '../../lib/generated/index.js'
import { claimSmallCampaign, reservationFailure, verifySmallCampaignClaim } from '../../service/newsletter-retention-campaign-claim.js'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { proveLargeCampaignAbsent } from '../../service/newsletter-retention-large-absence.js'
import { applyLargeJournalPart, closeLargeJournal, persistLargePlan, readLargeJournal, resumeLargeJournal, suspendLargeJournal,
    type JournalDatabase, type JournalTx, type PartReceipt } from '../../service/newsletter-retention-large-journal.js'
import { sealPlan } from '../../service/newsletter-retention-large-plan.js'
import { assertFixture, type Fixture, type Target } from './large-mysql84-fixture.js'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
export const isLargeReservationConflict = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'campaign_reserved'
const isSmallReservationConflict = (e: unknown) => reservationFailure(e) === 'campaign_reserved'
const options = { isolationLevel: 'RepeatableRead' as const, maxWait: 1000, timeout: 30_000 }
const created = new Date('2020-03-20T12:00:00.321Z'), siteId = 'race-site'
const toEmail = 'reader@example.invalid', fromEmail = 'sender@example.invalid', contents = '{}', formatedContents = '{}'

async function seed(db: PrismaClient, databaseName: string, serverUuid: string, batchId: string) {
    const parent = { id: batchId + '-p', batchId, siteId, created }
    const child = { id: batchId + '-m', messageId: batchId + '-ses', newsletterBatchId: parent.id, created }
    const campaignSha256 = sha(batchId), totals = { recipients: 1, delivered: 0, failed: 0, opened: 0 }
    const pins = { campaignSha256, databaseName: 'fixture_ghost', serverUuid: 'fixture-ghost', expected: totals }
    const ghost = { totals, recipients: [{ digest: sha(toEmail), deliveredAt: null, failedAt: null, openedAt: null }] }
    const state = ghostStateSha256(pins, ghost)
    const plan = sealPlan({ batchId, siteId, campaignSha256, manifestSha256: sha('race fixture'), ghostStateSha256: state,
        databaseName, serverUuid, expected: { B: 1, M: 1, E: 0, N: 0 }, cutoffUtc: '2021-01-01T00:00:00.000Z' },
    { B: [parent], M: [child], E: [], N: [] })
    await db.newsletterBatch.create({ data: { ...parent, fromEmail, contents } })
    await db.newsletterMessages.create({ data: { ...child, toEmail, formatedContents } })
    return { parent, child, plan, pins, ghost, state }
}
type Seed = Awaited<ReturnType<typeof seed>>

// Release the winner only after InnoDB reports that the competitor's INSERT is
// blocked on the campaign key, not merely that the second JS promise started.
async function waitForUniqueWait(tx: JournalTx) {
    const until = performance.now() + 10_000
    for (;;) {
        const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM performance_schema.data_locks
            WHERE OBJECT_SCHEMA = DATABASE() AND OBJECT_NAME = 'NewsletterRetentionLargeJournal'
              AND INDEX_NAME = 'uq_retention_large_campaign' AND LOCK_STATUS = 'WAITING'`
        if (Number(n) > 0) return
        assert(performance.now() < until, 'did not observe InnoDB waiting on the unique campaign key')
        await sleep(25)
    }
}

async function raceClaims(writer: PrismaClient, observer: PrismaClient, f: Seed, first: 'small' | 'large' | 'small-rolls-back') {
    const { parent, child, plan } = f
    const holding = Promise.withResolvers<void>()
    const hold = async (tx: JournalTx) => { holding.resolve(); await waitForUniqueWait(tx) }
    const rollback = new Error('fixture rollback after scoped child DML')
    let smallDml = 0
    const small = (db: PrismaClient, winsLock: boolean) => db.$transaction(async tx => {
        await claimSmallCampaign(tx, siteId, parent.batchId, 'small')
        smallDml += (await tx.newsletterMessages.deleteMany({ where: child })).count
        assert.equal(smallDml, 1)
        if (winsLock) await hold(tx)
        if (first === 'small-rolls-back') throw rollback
        assert.equal((await tx.newsletterBatch.deleteMany({ where: parent })).count, 1)
    }, options)
    // Use the journal's real transaction/options and hold after *all* its work,
    // before allowing COMMIT. No mock INSERT/affected count or SQL interception.
    const heldLarge: JournalDatabase = { $transaction: (fn, opts) => writer.$transaction(async tx => {
        const result = await fn(tx); await hold(tx); return result
    }, opts) }
    const firstAttempt = first === 'large' ? persistLargePlan(heldLarge, plan) : small(writer, true)
    await Promise.race([holding.promise, firstAttempt.then(() => assert.fail('winner did not hold the reservation'))])
    const secondAttempt = first === 'large' ? small(observer, false) : persistLargePlan(observer, plan)
    const [a, b] = await Promise.allSettled([firstAttempt, secondAttempt])
    if (first === 'small-rolls-back') {
        assert(a.status === 'rejected' && a.reason === rollback); assert.equal(b.status, 'fulfilled')
    } else {
        assert.equal(a.status, 'fulfilled'); assert(b.status === 'rejected')
        assert(first === 'large' ? isSmallReservationConflict(b.reason) : isLargeReservationConflict(b.reason))
    }
    const smallWon = first === 'small'
    assert.equal(smallDml, first === 'large' ? 0 : 1)
    const headers = await observer.$queryRaw`SELECT ordinal, status FROM NewsletterRetentionLargeJournal WHERE siteId = ${siteId} AND batchId = ${parent.batchId}`
    assert.deepEqual(headers, [{ ordinal: 0, status: smallWon ? 'small_done' : 'open' }])
    const stored = await readLargeJournal(observer, plan.planSha256)
    if (smallWon) {
        await observer.$transaction(tx => verifySmallCampaignClaim(tx, siteId, parent.batchId, 'small'), options)
        assert.equal(stored, null) // neither the losing header nor any of its parts survived
    } else {
        assert.deepEqual(stored, { plan, receipts: [], nextOrdinal: 1, state: 'open', stateVersion: 0, finalEvidence: null })
    }
    assert.equal(await observer.newsletterBatch.count({ where: parent }), smallWon ? 0 : 1)
    assert.equal(await observer.newsletterMessages.count({ where: child }), smallWon ? 0 : 1)
}

async function exerciseClose(writer: PrismaClient, reader: PrismaClient, f: Seed, dir: string) {
    const { parent, child, plan, ghost, pins, state } = f
    const path = join(dir, 'journal-final-ghost.json')
    let drift = true, collections = 0, fileSha = '', readAtUtc = ''
    const collect = async () => {
        collections++
        // Same host clock as mysqld; make this file strictly newer even on a fast runner.
        await sleep(10)
        readAtUtc = new Date().toISOString()
        const bytes = JSON.stringify({ version: 1, campaignSha256: pins.campaignSha256, databaseName: pins.databaseName,
            serverUuid: pins.serverUuid, readAtUtc, ...ghost, recipients: drift ? [{ ...ghost.recipients[0], digest: sha('other reader') }] : ghost.recipients })
        fileSha = sha(bytes)
        await writeFile(path, bytes, { mode: 0o600 }); return path
    }
    const close = () => closeLargeJournal(writer, reader, plan, { pins, collect })
    const read = () => readLargeJournal(reader, plan.planSha256)
    const absent = () => reader.$transaction(tx => proveLargeCampaignAbsent(tx, plan), options)
    // The leftover child belongs to another parent, but shares a retained provider
    // key. Looking only for parents, scoped FKs or the original child PK misses it.
    const sentinel = { id: 'race-unrelated', batchId: 'race-unrelated', siteId, created }
    await writer.newsletterBatch.create({ data: { ...sentinel, contents, fromEmail } })
    const residual = { id: 'race-residual-error', messageId: child.messageId, newsletterBatchId: sentinel.id }
    await writer.newsletterErrors.create({ data: { ...residual, created, formatedContents, toEmail, error: '{}' } })
    const receipts: PartReceipt[] = []
    assert.equal(plan.parts.length, 2)
    const apply = async (i: number, mutate: (tx: Prisma.TransactionClient) => Promise<number>) => {
        const result = await applyLargeJournalPart(writer, plan, plan.parts[i].ordinal, mutate)
        assert.equal(result.outcome, 'committed'); assert.equal(result.receipt.partSha256, plan.parts[i].partSha256)
        assert.equal(result.receipt.affectedRows, 1); receipts.push(result.receipt)
    }
    await apply(0, async tx => (await tx.newsletterMessages.deleteMany({ where: child })).count)
    await assert.rejects(close(), /incomplete or inactive plan/); assert.equal(collections, 0)
    await apply(1, async tx => (await tx.newsletterBatch.deleteMany({ where: parent })).count)
    const open = await read()
    assert.deepEqual(open, { plan, receipts, nextOrdinal: null, state: 'open', stateVersion: 0, finalEvidence: null })
    await assert.rejects(absent(), /campaign residual/)
    await assert.rejects(close(), /final observation failed/); assert.equal(collections, 0)
    assert.deepEqual(await read(), open)
    assert.equal((await writer.newsletterErrors.deleteMany({ where: residual })).count, 1)
    await absent()
    await assert.rejects(close(), /stale or divergent final Ghost snapshot/); assert.equal(collections, 1)
    assert.deepEqual(await read(), open)
    drift = false; await close(); assert.equal(collections, 2)
    const closed = await read(); assert(closed?.finalEvidence)
    const { proxyReadAtUtc } = closed.finalEvidence
    assert(receipts.every(r => r.committedAtUtc <= proxyReadAtUtc) && proxyReadAtUtc < readAtUtc)
    assert.deepEqual(closed, { plan, receipts, state: 'closed', stateVersion: 1, nextOrdinal: null, finalEvidence: {
        receiptSha256: sha(JSON.stringify(receipts)), proxyReadAtUtc, ghostReadAtUtc: readAtUtc, ghostFileSha256: fileSha, ghostStateSha256: state } })
    await assert.rejects(resumeLargeJournal(writer, plan, closed.stateVersion), /transition refused/)
    await assert.rejects(suspendLargeJournal(writer, plan, closed.stateVersion), /transition refused/)
    let callbacks = 0
    await assert.rejects(applyLargeJournalPart(writer, plan, 1, async () => ++callbacks), /not open/); assert.equal(callbacks, 0)
    await assert.rejects(close(), /incomplete or inactive plan/); assert.equal(collections, 2)
    await assert.rejects(writer.$transaction(tx => claimSmallCampaign(tx, siteId, parent.batchId, 'small'), options), isSmallReservationConflict)
    assert.deepEqual(await read(), closed)
    assert.equal(await reader.newsletterBatch.count({ where: sentinel }), 1)
}

export async function exerciseReservations(fixture: Fixture & Target & { observer: PrismaClient }) {
    const { db: writer, observer, database: databaseName, uuid: serverUuid, dir } = fixture
    await assertFixture(fixture, fixture)
    await assertFixture(fixture, { db: observer, database: databaseName })
    const sessions = await Promise.all([writer, observer].map(async db => (await db.$queryRaw<{ id: bigint }[]>`SELECT CONNECTION_ID() AS id`)[0].id))
    assert.notEqual(sessions[0], sessions[1])
    for (const first of ['small', 'small-rolls-back', 'large'] as const) {
        const f = await seed(writer, databaseName, serverUuid, `race-${first}`)
        await raceClaims(writer, observer, f, first)
        console.log(`PASS: campaign unique-key wait, ${first} first; independent claim and source readback`)
        if (first === 'large') {
            await exerciseClose(writer, observer, f, dir)
            console.log('PASS: independent absence, complete receipts, fresh Ghost file and terminal close')
        }
    }
}
