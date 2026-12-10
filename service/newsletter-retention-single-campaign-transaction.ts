import { createHash } from 'node:crypto'
import type { Prisma, PrismaClient } from '../lib/generated/index.js'
import { campaignFits, writerTimeoutMs } from './newsletter-retention-campaign-budget.mjs'
import { isCampaignReserved, claimSmallCampaign, reservationFailure, verifySmallCampaignClaim } from './newsletter-retention-campaign-claim.js'
import { diagnosticError } from './newsletter-retention-diagnostic.mjs'

export type GhostSnapshot = {
    recipients: Array<{ digest: string; deliveredAt: string | null; failedAt: string | null; openedAt: string | null }>
    totals: { recipients: number; delivered: number; failed: number; opened: number }
}
type Counts = { batches: number; messages: number; errors: number; notifications: number }
export type SingleCampaignScope = { siteId: string; campaignSha256: string; databaseName: string; serverUuid: string; expected: Counts }
type Tx = Prisma.TransactionClient
type Phase = 'preflight' | 'reservation' | 'delete' | 'postcondition' | 'requireAbsent' | 'commit' | 'readback'
const idOnly = { id: true } as const
const probeKeys = 1000
// Let a LIMIT 1 probe traverse the filtering index, not an unrelated sort key.
const messageProbe = (messageId: { in: string[] }) => ({ where: { messageId }, orderBy: { messageId: 'asc' as const }, select: idOnly })

// One indexed predicate per probe, at most one projected id, bounded bind list.
// A zero-length list is already proven absent; don't issue IN () queries.
async function absentKeys(keys: string[], probe: (filter: { in: string[] }) => Promise<{ id: string } | null>) {
    for (let i = 0; i < keys.length; i += probeKeys) check(await probe({ in: keys.slice(i, i + probeKeys) }) === null)
}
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
    // Probe by logical key without the parent filter to catch cross-table and
    // cross-campaign aliases, including aliases equal only in the DB collation.
    check(new Set(ids).size === ids.length && ids.every(Boolean))
    await absentKeys(errors.map(e => e.messageId), ids => tx.newsletterMessages.findFirst(messageProbe(ids)))
    await absentKeys(messages.map(m => m.messageId), ids => tx.newsletterErrors.findFirst(messageProbe(ids)))
    await absentKeys(ids, ids => tx.systemMails.findFirst(messageProbe(ids)))
    await absentKeys(ids, ids => tx.newsletterNotificationOrphan.findFirst(messageProbe(ids)))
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

async function requireAbsent(tx: Tx, data: Selection, atParent?: (ordinal: number) => void) {
    // Observe the final state after ALL parent deletes, then repeat this same
    // proof on the independent session. Do not duplicate these probes per delete.
    for (const [i, parent] of data.parents.entries()) {
        atParent?.(i + 1)
        check(await tx.newsletterBatch.findFirst({ where: { id: parent.id }, select: idOnly }) === null)
        check(await tx.newsletterMessages.findFirst({ where: { newsletterBatchId: parent.id }, select: idOnly }) === null)
        check(await tx.newsletterErrors.findFirst({ where: { newsletterBatchId: parent.id }, select: idOnly }) === null)
    }
    atParent?.(0)
    const { siteId, batchId } = data.parents[0]
    check(await tx.newsletterBatch.findFirst({ where: { siteId, batchId }, select: idOnly }) === null)
    // Keep every arm of the original absence proof: even a row re-keyed or
    // moved to a different parent must not survive under a retained key.
    await absentKeys(data.ids, ids => tx.newsletterMessages.findFirst(messageProbe(ids)))
    await absentKeys(data.ids, ids => tx.newsletterErrors.findFirst(messageProbe(ids)))
    await absentKeys(data.ids, ids => tx.newsletterNotifications.findFirst(messageProbe(ids)))
    await absentKeys(data.ids, ids => tx.newsletterNotificationOrphan.findFirst(messageProbe(ids)))
    await absentKeys(data.messages.map(m => m.id), id => tx.newsletterMessages.findFirst({ where: { id }, select: idOnly }))
    await absentKeys(data.errors.map(e => e.id), id => tx.newsletterErrors.findFirst({ where: { id }, select: idOnly }))
    await absentKeys(data.notifications.map(n => n.id), id => tx.newsletterNotifications.findFirst({ where: { id }, select: idOnly }))
    await absentKeys(data.notifications.map(n => n.notificationId), notificationId => tx.newsletterNotifications.findFirst({ where: { notificationId }, orderBy: { notificationId: 'asc' }, select: idOnly }))
}

export type SingleCampaignInput = {
    proxy: PrismaClient; readback: PrismaClient; readGhost: () => Promise<GhostSnapshot>; scope: SingleCampaignScope; apply: boolean; ghostSource?: 'snapshot-file'
}

type ParentDeleter = (tx: Tx, parent: Selection['parents'][number], messageIds: string[],
    expected: { messageCount: number; errorCount: number; notificationCount: number }, manifestIndex: number) => Promise<unknown>

// The only callback is invoked on live rows selected and claimed inside our transaction.
export async function runCheckedSingleCampaign(input: SingleCampaignInput, deleteParent: ParentDeleter): Promise<{ state: 'preflight_ok' | 'committed_readback_ok' | 'committed_proxy_verified_ghost_pending'; counts: Counts }> {
    let failure = 'preflight_failed'
    let phase: Phase = 'preflight', parentOrdinal = 0, phaseStarted = performance.now()
    function enter(next: Phase, ordinal = 0) {
        phase = next; parentOrdinal = ordinal; phaseStarted = performance.now()
    }
    try {
        const { proxy, readback, readGhost, apply } = input
        const scope = structuredClone(input.scope)
        check(typeof apply === 'boolean' && proxy !== readback && typeof readGhost === 'function')
        check(isDigest(scope.campaignSha256) && [scope.siteId, scope.databaseName, scope.serverUuid].every(v => typeof v === 'string' && v.length > 0))
        const { batches, messages, errors, notifications } = scope.expected
        const counts = { batches, messages, errors, notifications }
        for (const n of Object.values(counts)) check(Number.isSafeInteger(n) && n >= 0)
        check(batches > 0)
        if (apply && !campaignFits(counts)) {
            failure = 'campaign_budget_exceeded'
            throw new Error(failure)
        }
        for (const n of Object.values(counts)) check(n <= 20000)
        const serializable = { isolationLevel: 'Serializable' as const, maxWait: 5000, timeout: writerTimeoutMs(counts, apply) }
        let entered = false
        const proof = await proxy.$transaction(async tx => {
            if (entered) throw new Error('transaction replay refused')
            entered = true
            const writerStarted = performance.now()
            failure = 'preflight_failed: database identity or schema'
            const { cutoff, sessionId } = await identify(tx, scope)
            const engines = await tx.$queryRaw<Array<{ engine: string }>>`SELECT ENGINE AS engine FROM information_schema.TABLES
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications','NewsletterNotificationOrphan','NewsletterRetentionLargeJournal')`
            check(engines.length === 6 && engines.every(row => row.engine === 'InnoDB'))
            failure = 'preflight_failed: scope, count, age or correlation'
            const data = await selectCampaign(tx, scope, cutoff)
            const { siteId, batchId } = data.parents[0]
            if (!apply) {
                failure = 'reservation_read_failed' // an unreadable journal never proves a safe skip
                if (await isCampaignReserved(tx, siteId, batchId)) {
                    failure = 'campaign_reserved'
                    throw new Error(failure)
                }
            }

            failure = 'preflight_failed: Ghost parity'
            const ghost = normalizeGhost(await readGhost())
            verifyParity(data, ghost)
            if (apply) {
                // Only this boundary is safe to skip for elapsed time. Never
                // reinterpret a timeout (or an error's text) after the first DML.
                // Require at least half the envelope for deletes, the final proof and
                // commit. This is admission headroom, not a guarantee of query latency.
                if (performance.now() - writerStarted > serializable.timeout / 2) {
                    failure = 'campaign_budget_exceeded'
                    throw new Error(failure)
                }
                // A callback failure never requests commit; don't report it as
                // independently confirmed rollback. Never retry either outcome.
                enter('reservation')
                failure = 'reservation_write_failed'
                try { await claimSmallCampaign(tx, siteId, batchId, 'small') }
                catch (error) { failure = reservationFailure(error) ?? failure; throw error }
                failure = 'delete_failed'
                for (const [i, parent] of data.parents.entries()) {
                    enter('delete', i + 1)
                    const { messageIds, errorCount, notificationCount } = data.groups.get(parent.id)!
                    await deleteParent(tx, parent, messageIds, {messageCount:messageIds.length, errorCount, notificationCount}, i)
                }
                await requireAbsent(tx, data, ordinal => enter(ordinal ? 'postcondition' : 'requireAbsent', ordinal))

                enter('commit')
                failure = 'commit_unknown'
            }
            return { data, ghost, sessionId }
        }, serializable)
        if (!apply) return { state: 'preflight_ok', counts }
        failure = 'committed_readback_failed'
        enter('readback')
        await readback.$transaction(async tx => {
            const identity = await identify(tx, scope)
            check(identity.sessionId !== proof.sessionId)
            const { siteId, batchId } = proof.data.parents[0]
            await verifySmallCampaignClaim(tx, siteId, batchId, 'small')
            await requireAbsent(tx, proof.data)
        }, serializable)
        // The pre-delete file cannot prove post-delete state, even if reread.
        if (input.ghostSource === 'snapshot-file') return { state: 'committed_proxy_verified_ghost_pending', counts }
        check(JSON.stringify(proof.ghost) === JSON.stringify(normalizeGhost(await readGhost())))
        return { state: 'committed_readback_ok', counts }
    } catch (caught) {
        throw diagnosticError(failure, phase, parentOrdinal, Math.floor(performance.now() - phaseStarted), caught)
    }
}