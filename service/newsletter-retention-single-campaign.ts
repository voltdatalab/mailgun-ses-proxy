import { createHash } from 'node:crypto'
import type { Prisma, PrismaClient } from '../lib/generated/index.js'
import { deleteCheckedNewsletterBatch } from './newsletter-retention-applier.js'
import { baseTransactionMs, writerTimeoutMs } from './newsletter-retention-campaign-budget.mjs'

export type GhostSnapshot = {
    recipients: Array<{ digest: string; deliveredAt: string | null; failedAt: string | null; openedAt: string | null }>
    totals: { recipients: number; delivered: number; failed: number; opened: number }
}
type Counts = { batches: number; messages: number; errors: number; notifications: number }
export type SingleCampaignScope = { siteId: string; campaignSha256: string; databaseName: string; serverUuid: string; expected: Counts }
type Tx = Prisma.TransactionClient
const serializable = { isolationLevel: 'Serializable' as const, maxWait: 5000, timeout: baseTransactionMs }
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const isDigest = (s: string) => typeof s === 'string' && s.length === 64 && /^[0-9a-f]+$/.test(s)
function check(ok: unknown): asserts ok { if (!ok) throw new Error('single campaign check failed') }

// Bind both readers to the authorized schema/server. VERSION(), rather than a
// catch-all fallback, decides whether the server actually lacks MySQL's UUID.
async function identify(tx: Tx, scope: SingleCampaignScope) {
    const [db] = await tx.$queryRaw<Array<{ db: string; version: string; sessionId: bigint; cutoffMs: bigint }>>`
        SELECT DATABASE() AS db, VERSION() AS version, CONNECTION_ID() AS sessionId,
        TIMESTAMPDIFF(MICROSECOND, '1970-01-01', UTC_TIMESTAMP(3) - INTERVAL 90 DAY) DIV 1000 AS cutoffMs`
    check(db && db.db === scope.databaseName)
    const [server] = /mariadb/i.test(db.version)
        ? await tx.$queryRaw<Array<{ identity: string }>>`SELECT CONCAT('mariadb:', @@server_id, ':', @@hostname) AS identity`
        : await tx.$queryRaw<Array<{ identity: string }>>`SELECT @@server_uuid AS identity`
    check(server && server.identity === scope.serverUuid)
    const cutoff = new Date(Number(db.cutoffMs))
    check(Number.isSafeInteger(cutoff.getTime()) && cutoff.getTime() > 0 && Number(db.sessionId) > 0)
    return { cutoff, sessionId: String(db.sessionId) }
}

function normalizeGhost(raw: GhostSnapshot) {
    const seen = new Set<string>()
    const totals = { recipients: 0, delivered: 0, failed: 0, opened: 0 }
    check(Array.isArray(raw.recipients) && raw.recipients.length > 0)
    const rows = raw.recipients.map(({ digest, deliveredAt, failedAt, openedAt }) => {
        check(isDigest(digest) && !seen.has(digest)); seen.add(digest)
        for (const date of [deliveredAt, failedAt, openedAt]) {
            check(date === null || (typeof date === 'string' && new Date(date).toISOString() === date))
        }
        totals.recipients++
        if (deliveredAt !== null) totals.delivered++
        if (failedAt !== null) totals.failed++
        if (openedAt !== null) totals.opened++
        return { digest, deliveredAt, failedAt, openedAt }
    })
    for (const key of Object.keys(totals) as Array<keyof typeof totals>) check(raw.totals[key] === totals[key])
    return rows.sort((a, b) => a.digest < b.digest ? -1 : 1)
}

// Start from a digest (no clear campaign ID supplied by the operator). Resolve
// all parents in the pinned tenant before filtering by age. Avoid a global
// SERIALIZABLE scan on installations without a leading batchId index.
async function resolveCampaign(tx: Tx, scope: SingleCampaignScope) {
    const matches = await tx.$queryRaw<Array<{ batchId: string }>>`
        SELECT batchId FROM NewsletterBatch WHERE siteId = ${scope.siteId} AND SHA2(batchId, 256) = ${scope.campaignSha256} LIMIT 1`
    check(matches.length === 1 && sha(matches[0].batchId) === scope.campaignSha256)
    const batchId = matches[0].batchId
    const parents = await tx.newsletterBatch.findMany({ where: { siteId: scope.siteId, batchId }, orderBy: { id: 'asc' },
        select: { id: true, batchId: true, created: true, siteId: true }, take: scope.expected.batches + 1 })
    check(parents.length === scope.expected.batches && parents.every(p => p.siteId === scope.siteId && p.batchId === batchId))
    return parents
}

async function selectCampaign(tx: Tx, scope: SingleCampaignScope, cutoff: Date) {
    const parents = await resolveCampaign(tx, scope)
    const parentIds = parents.map(p => p.id)
    const byParent = { newsletterBatchId: { in: parentIds } }
    const select = { id: true, messageId: true, newsletterBatchId: true, toEmail: true, created: true } as const
    const messages = await tx.newsletterMessages.findMany({ where: byParent, select, take: scope.expected.messages + 1 })
    const errors = await tx.newsletterErrors.findMany({ where: byParent, select, take: scope.expected.errors + 1 })
    check(messages.length === scope.expected.messages && errors.length === scope.expected.errors)
    const ids = [...messages, ...errors].map(row => row.messageId)
    const byId = { messageId: { in: ids } }
    // Count by logical key without the parent filter to catch cross-table and
    // cross-campaign aliases, including aliases equal only in the DB collation.
    check(new Set(ids).size === ids.length && ids.every(Boolean))
    check(await tx.newsletterMessages.count({ where: { messageId: { in: errors.map(e => e.messageId) } } }) === 0)
    check(await tx.newsletterErrors.count({ where: { messageId: { in: messages.map(m => m.messageId) } } }) === 0)
    check(await tx.systemMails.count({ where: byId }) === 0)
    check(await tx.newsletterNotificationOrphan.count({ where: byId }) === 0)
    const notifications = await tx.newsletterNotifications.findMany({ where: byId, take: scope.expected.notifications + 1,
        select: { id: true, notificationId: true, messageId: true, timestamp: true, created: true, type: true } })
    check(notifications.length === scope.expected.notifications)
    for (const rows of [parents, messages, errors, notifications]) for (const row of rows) check(row.created < cutoff)
    for (const event of notifications) check(event.timestamp < cutoff)
    const groups = new Map(parents.map(p => [p.id, { messageIds: [] as string[], errorCount: 0, notificationCount: 0 }]))
    const messageParents = new Map(messages.map(m => [m.messageId, m.newsletterBatchId]))
    for (const m of messages) groups.get(m.newsletterBatchId)!.messageIds.push(m.messageId)
    for (const e of errors) groups.get(e.newsletterBatchId)!.errorCount++
    for (const n of notifications) groups.get(messageParents.get(n.messageId)!)!.notificationCount++
    const recipient = ({ toEmail, ...keys }: typeof messages[number]) => {
        const normalized = toEmail.trim().toLowerCase()
        check(normalized.length > 0)
        return { ...keys, digest: sha(normalized) }
    }
    return { parents, messages: messages.map(recipient), errors: errors.map(recipient), notifications, ids, groups }
}
type Selection = Awaited<ReturnType<typeof selectCampaign>>

function verifyParity(selection: Selection, ghost: ReturnType<typeof normalizeGhost>) {
    const outcomes = new Map<string, { deliveredAt: string | null; failedAt: string | null }>()
    const digestByMessage = new Map<string, string>()
    for (const row of [...selection.messages, ...selection.errors]) {
        const digest = row.digest
        digestByMessage.set(row.messageId, digest)
        if (!outcomes.has(digest)) outcomes.set(digest, { deliveredAt: null, failedAt: null })
    }
    // Deduplicate identical event seconds only. Do not choose an arbitrary
    // first/last event to make conflicting source observations fit Ghost.
    for (const event of selection.notifications) {
        const digest = digestByMessage.get(event.messageId)
        check(digest)
        if (event.type !== 'delivered' && event.type !== 'failed') continue
        const outcome = outcomes.get(digest)!
        const field = event.type === 'delivered' ? 'deliveredAt' : 'failedAt'
        const second = event.timestamp.toISOString().slice(0, 19)
        check(outcome[field] === null || outcome[field] === second)
        outcome[field] = second
    }
    check(outcomes.size === ghost.length)
    for (const row of ghost) {
        const outcome = outcomes.get(row.digest)
        check(outcome && outcome.deliveredAt === (row.deliveredAt?.slice(0, 19) ?? null)
            && outcome.failedAt === (row.failedAt?.slice(0, 19) ?? null))
    }
}


async function requireAbsent(tx: Tx, data: Selection) {
    const parentIds = data.parents.map(row => row.id)
    const byParent = { newsletterBatchId: { in: parentIds } }
    const byMessage = { messageId: { in: data.ids } }
    check(await tx.newsletterBatch.count({ where: { OR: [{ id: { in: parentIds } }, { siteId: data.parents[0].siteId, batchId: data.parents[0].batchId }] } }) === 0)
    check(await tx.newsletterMessages.count({ where: { OR: [byParent, byMessage, { id: { in: data.messages.map(row => row.id) } }] } }) === 0)
    check(await tx.newsletterErrors.count({ where: { OR: [byParent, byMessage, { id: { in: data.errors.map(row => row.id) } }] } }) === 0)
    check(await tx.newsletterNotifications.count({ where: { OR: [byMessage, { id: { in: data.notifications.map(row => row.id) } },
        { notificationId: { in: data.notifications.map(row => row.notificationId) } }] } }) === 0)
    check(await tx.newsletterNotificationOrphan.count({ where: byMessage }) === 0)
}

export async function runSingleCampaign(input: {
    proxy: PrismaClient; readback: PrismaClient; readGhost: () => Promise<GhostSnapshot>; scope: SingleCampaignScope; apply: boolean; ghostSource?: 'snapshot-file'
}): Promise<{ state: 'preflight_ok' | 'committed_readback_ok' | 'committed_proxy_verified_ghost_pending'; counts: Counts }> {
    let failure = 'preflight_failed'
    try {
        const { proxy, readback, readGhost, apply } = input
        const scope = structuredClone(input.scope)
        check(typeof apply === 'boolean' && proxy !== readback && typeof readGhost === 'function')
        check(isDigest(scope.campaignSha256) && [scope.siteId, scope.databaseName, scope.serverUuid].every(v => typeof v === 'string' && v.length > 0))
        const { batches, messages, errors, notifications } = scope.expected
        const counts = { batches, messages, errors, notifications }
        for (const n of Object.values(counts)) {
            // Bounds both the live selection and the number of Prisma bind variables.
            check(Number.isSafeInteger(n) && n >= 0 && n <= 20000)
        }
        check(scope.expected.batches > 0)
        const proof = await proxy.$transaction(async tx => {
            failure = 'preflight_failed: database identity or schema'
            const { cutoff, sessionId } = await identify(tx, scope)
            const engines = await tx.$queryRaw<Array<{ engine: string }>>`SELECT ENGINE AS engine FROM information_schema.TABLES
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications','NewsletterNotificationOrphan')`
            check(engines.length === 5 && engines.every(row => row.engine === 'InnoDB'))
            failure = 'preflight_failed: scope, count, age or correlation'
            const data = await selectCampaign(tx, scope, cutoff)

            failure = 'preflight_failed: Ghost parity'
            const ghost = normalizeGhost(await readGhost())
            verifyParity(data, ghost)
            if (apply) {
                // A callback failure never requests commit; don't report it as
                // independently confirmed rollback. Never retry either outcome.
                failure = 'delete_failed'
                for (const [i, parent] of data.parents.entries()) {
                    const { messageIds, errorCount, notificationCount } = data.groups.get(parent.id)!
                    await deleteCheckedNewsletterBatch(tx, parent, messageIds, { messageCount: messageIds.length, errorCount, notificationCount }, i)
                }
                await requireAbsent(tx, data)

                failure = 'commit_unknown'
            }
            return { data, ghost, sessionId }
        }, { ...serializable, timeout: writerTimeoutMs(counts, apply) })
        if (!apply) return { state: 'preflight_ok', counts }
        failure = 'committed_readback_failed'
        await readback.$transaction(async tx => {
            const identity = await identify(tx, scope)
            check(identity.sessionId !== proof.sessionId)
            await requireAbsent(tx, proof.data)

        }, serializable)
        // The pre-delete file cannot prove post-delete state, even if reread.
        if (input.ghostSource === 'snapshot-file') return { state: 'committed_proxy_verified_ghost_pending', counts }
        check(JSON.stringify(proof.ghost) === JSON.stringify(normalizeGhost(await readGhost())))
        return { state: 'committed_readback_ok', counts }
    } catch { throw new Error(failure) }
}
