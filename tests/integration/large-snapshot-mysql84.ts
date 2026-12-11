/** Hosted fixture hook: call after clean deploy, with two independently attested clients on
 * the same schema; the harness discards all source rows with its private datadir on exit. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PrismaClient } from '../../lib/generated/index.js'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { sealAttestedPlan, verifySealedPlan, type LargePlanRows } from '../../service/newsletter-retention-large-plan.js'
import { loadLargeCampaignPlan } from '../../service/newsletter-retention-large-snapshot.js'
import { assertFixture, type Fixture, type Target } from './large-mysql84-fixture.js'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const created = new Date('2020-03-20T12:00:00.321Z'), ghostTime = '2020-03-20T12:00:00.999Z'
const siteId = 'ls-site', batchId = 'ls-café', campaignSha256 = sha(batchId)
const expected = { B: 12, M: 12000, E: 12, N: 17988 }
const fromEmail = 'sender@example.invalid', contents = '{}', formatedContents = '{}', rawEvent = '{}'
const address = (id: string) => `${id}@example.invalid`

// Expected keys and Ghost final states come from the deterministic seed, not from SQL readback.
export function snapshotSeed() {
    const B: LargePlanRows['B'][number][] = [], M: LargePlanRows['M'][number][] = [], E: LargePlanRows['E'][number][] = []
    const N: (LargePlanRows['N'][number] & { type: 'delivered' | 'failed' | 'opened' })[] = []
    const recipients: { digest: string; deliveredAt: string | null; failedAt: string | null; openedAt: string | null }[] = []
    for (let p = 0; p < 12; p++) {
        const parent = `ls-p${p}`
        B.push({ id: parent, siteId, batchId, created })
        for (let i = 0; i < 1000; i++) {
            const id = `${parent}-m${i}`, messageId = `${id}-ses`, type = i === 999 ? 'failed' : 'delivered'
            M.push({ id, newsletterBatchId: parent, messageId, created })
            N.push({ id: `${id}-n`, notificationId: `${id}-sns`, messageId, type, created, timestamp: created })
            recipients.push({ digest: sha(address(id)), deliveredAt: type === 'delivered' ? ghostTime : null,
                failedAt: type === 'failed' ? ghostTime : null, openedAt: i === 0 ? ghostTime : null })
        }
        // Force a real keyset boundary in both the parent-child scan and a 128-message event group.
        for (let i = 0; i < 499; i++) N.push({ id: `${parent}-open${i}`, notificationId: `${parent}-open-sns${i}`,
            messageId: `${parent}-m0-ses`, type: 'opened', created, timestamp: created })
        const id = `${parent}-e`
        E.push({ id, newsletterBatchId: parent, messageId: `${id}-ses`, created })
        recipients.push({ digest: sha(address(id)), deliveredAt: null, failedAt: null, openedAt: null })
    }
    N[0].notificationId += '-東京' // impossible to return as ordinary text over a latin1 result connection
    const withDigest = (r: LargePlanRows['M'][number]) => ({ ...r, digest: sha(address(r.id)) })
    const rows = { B, M: M.map(withDigest), E: E.map(withDigest), N }, totals = { recipients: 12012, delivered: 11988, failed: 12, opened: 12 }
    return { rows, recipients, totals }
}
async function insert<T>(rows: T[], write: (data: T[]) => PromiseLike<{ count: number }>) {
    for (let i = 0; i < rows.length; i += 500) {
        const group = rows.slice(i, i + 500)
        assert.equal((await write(group)).count, group.length)
    }
}
export async function exerciseLargeSnapshot(f: Fixture & Target & { observer: PrismaClient }) {
    await assertFixture(f, f)
    await assertFixture(f, { db: f.observer, database: f.database })
    assert.notEqual(f.db, f.observer)
    const { db } = f, { rows, recipients, totals } = snapshotSeed()
    const { B, M, E, N } = rows
    assert.deepEqual({ B: B.length, M: M.length, E: E.length, N: N.length }, expected)
    const sentinels = [{ ...B[0], id: 'ls-other-batch', batchId: 'other' }, { ...B[0], id: 'ls-other-site', siteId: 'other' }]
    await insert([...B, ...sentinels], data => db.newsletterBatch.createMany({ data: data.map(r => ({ ...r, fromEmail, contents })) }))
    await insert([...M, ...sentinels.map(s => ({ ...M[0], id: s.id + '-m', newsletterBatchId: s.id, messageId: s.id + '-ses' }))],
        data => db.newsletterMessages.createMany({ data: data.map(({ id, newsletterBatchId, messageId, created }) => ({ id, newsletterBatchId, messageId, created, toEmail: ` ${address(id).toUpperCase()} `, formatedContents })) }))
    await insert(E, data => db.newsletterErrors.createMany({ data: data.map(({ id, newsletterBatchId, messageId, created }) => ({ id, newsletterBatchId, messageId, created, toEmail: address(id), error: '{}', formatedContents })) }))
    await insert(N, data => db.newsletterNotifications.createMany({ data: data.map(r => ({ ...r, rawEvent,
        notificationId: r === N[0] ? 'ls-temp-sns' : r.notificationId })) }))
    // Seed on the server, not via a possibly lossy connection-encoded text argument.
    const unicodeHex = Buffer.from(N[0].notificationId).toString('hex').toUpperCase()
    assert.equal(await db.$executeRaw`UPDATE NewsletterNotifications SET notificationId = CONVERT(UNHEX(${unicodeHex}) USING utf8mb4)
        WHERE id = ${N[0].id}`, 1)
    assert.deepEqual(await db.$queryRaw`SELECT HEX(notificationId) AS bytes FROM NewsletterNotifications WHERE id = ${N[0].id}`, [{ bytes: unicodeHex }])

    const [{ readAtUtc }] = await db.$queryRaw<{ readAtUtc: string }[]>`SELECT DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s.000Z') AS readAtUtc`
    const pins = { campaignSha256, databaseName: 'ghost_fixture', serverUuid: 'synthetic-ghost', expected: totals }
    const snapshot = { version: 1, campaignSha256, databaseName: pins.databaseName, serverUuid: pins.serverUuid, readAtUtc, recipients, totals }
    const path = join(f.dir, 'large-loader-ghost.json')
    await writeFile(path, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 })
    const scope = { databaseName: f.database, serverUuid: f.uuid, siteId, batchId, campaignSha256, expected,
        ghostStateSha256: ghostStateSha256(pins, snapshot), manifestSha256: sha('ls-manifest'), partSize: 500 as const,
        cutoffUtc: '2021-01-01T00:00:00.000Z' }
    const ghost = { path, pins }, oracle = sealAttestedPlan(scope, rows)
    const load = (priorPlanSha256?: string, proxy = db) => loadLargeCampaignPlan({ proxy, ghost, scope, priorPlanSha256 })
    const refused = { message: 'large campaign snapshot rejected' }
    const plan = await load(oracle.planSha256)
    verifySealedPlan(plan)
    assert.deepEqual(plan, oracle, 'every parent and recovery tuple must match the independent seed')

    // Commit a same-count replacement on a second real connection immediately after the parent
    // projection, before the loader reads events. No timing sleeps and no mocked query responses.
    let replaced = false
    const old = N[0].id, replacement = 'ls-replaced-event'
    const during = db.$extends({ query: { async $queryRaw({ args, query }) {
        const result = await query(args)
        if (!replaced && Array.isArray(result) && result.length === B.length && result[0]?.batchIdHex === Buffer.from(batchId).toString('hex').toUpperCase()) {
            assert.equal(await f.observer.$executeRaw`UPDATE NewsletterNotifications SET id = ${replacement} WHERE id = ${old}`, 1)
            replaced = true
        }
        return result
    } } })
    assert.equal((await load(plan.planSha256, during as unknown as PrismaClient)).planSha256, plan.planSha256)
    assert(replaced, 'second session must commit before the event projection')
    await assert.rejects(load(plan.planSha256), refused)
    const changed = sealAttestedPlan(scope, { ...rows, N: [{ ...N[0], id: replacement }, ...N.slice(1)] })
    assert.notEqual(changed.planSha256, plan.planSha256)
    assert.equal((await load()).planSha256, changed.planSha256)
    assert.equal(await db.$executeRaw`UPDATE NewsletterNotifications SET id = ${old} WHERE id = ${replacement}`, 1)

    // Demonstrate SQL equality and byte inequality on the *stored* value; do not rely on JS
    // lowercase to simulate utf8mb4_unicode_ci's case/accent/PAD SPACE and FK behavior.
    const alias = 'LS-CAFE '
    assert.equal(await db.$executeRaw`UPDATE NewsletterBatch SET batchId = ${alias} WHERE id = ${B[0].id}`, 1)
    const parentMatches = await db.$queryRaw<{ bytes: string }[]>`SELECT HEX(batchId) AS bytes FROM NewsletterBatch
        WHERE id = ${B[0].id} AND batchId = ${batchId} AND BINARY batchId <> BINARY ${batchId}`
    assert.deepEqual(parentMatches, [{ bytes: Buffer.from(alias).toString('hex').toUpperCase() }])
    await assert.rejects(load(), refused)
    assert.equal(await db.$executeRaw`UPDATE NewsletterBatch SET batchId = ${batchId} WHERE id = ${B[0].id}`, 1)

    const error = E[0], fkAlias = error.newsletterBatchId.toUpperCase()
    assert.equal(await db.$executeRaw`UPDATE NewsletterErrors SET newsletterBatchId = ${fkAlias} WHERE id = ${error.id}`, 1)
    const fkMatches = await db.$queryRaw<{ id: string }[]>`SELECT e.id FROM NewsletterErrors e JOIN NewsletterBatch b ON e.newsletterBatchId = b.id
        WHERE e.id = ${error.id} AND BINARY e.newsletterBatchId <> BINARY b.id`
    assert.deepEqual(fkMatches, [{ id: error.id }])
    await assert.rejects(load(), refused)
    assert.equal(await db.$executeRaw`UPDATE NewsletterErrors SET newsletterBatchId = ${error.newsletterBatchId} WHERE id = ${error.id}`, 1)

    assert.equal(await db.$executeRaw`UPDATE NewsletterNotifications SET messageId = ${N[0].messageId.toUpperCase()} WHERE id = ${old}`, 1)
    const eventMatches = await db.$queryRaw<{ id: string }[]>`SELECT n.id FROM NewsletterNotifications n JOIN NewsletterMessages m ON n.messageId = m.messageId
        WHERE n.id = ${old} AND BINARY n.messageId <> BINARY m.messageId`
    assert.deepEqual(eventMatches, [{ id: old }])
    await assert.rejects(load(), refused)
    assert.equal(await db.$executeRaw`UPDATE NewsletterNotifications SET messageId = ${N[0].messageId} WHERE id = ${old}`, 1)

    // In particular, a lossy bind of the Unicode notificationId above would miss this orphan.
    assert.equal(await db.$executeRaw`INSERT INTO NewsletterNotificationOrphan (id, notificationId, messageId, type, timestamp, rawEvent, reason)
        SELECT 'ls-probe-orphan', notificationId, 'ls-unrelated-mid', type, timestamp, rawEvent, 'fixture' FROM NewsletterNotifications WHERE id = ${old}`, 1)
    await assert.rejects(load(), refused)
    assert.equal(await db.$executeRaw`DELETE FROM NewsletterNotificationOrphan WHERE id = 'ls-probe-orphan'`, 1)

    // Schema drift: a binary orphan index could hide a case alias seen by the source
    // messages column. Prove the probe misses, and that metadata admission still refuses.
    await db.$executeRaw`ALTER TABLE NewsletterNotificationOrphan MODIFY messageId VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL`
    assert.equal(await db.$executeRaw`INSERT INTO NewsletterNotificationOrphan (id, notificationId, messageId, type, timestamp, rawEvent, reason)
        SELECT 'ls-drift-orphan', 'ls-drift-sns', UPPER(messageId), type, timestamp, rawEvent, 'fixture' FROM NewsletterNotifications WHERE id = ${old}`, 1)
    assert.deepEqual(await db.$queryRaw`SELECT id FROM NewsletterNotificationOrphan WHERE messageId = ${N[0].messageId}`, [])
    await assert.rejects(load(), refused)
    assert.equal(await db.$executeRaw`DELETE FROM NewsletterNotificationOrphan WHERE id = 'ls-drift-orphan'`, 1)
    await db.$executeRaw`ALTER TABLE NewsletterNotificationOrphan MODIFY messageId VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL`
    assert.equal((await load(plan.planSha256)).planSha256, plan.planSha256)
    return { plan, scope, rows, ghost }
}
