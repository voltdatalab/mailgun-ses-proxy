import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import { insertCampaignHeader } from '@/service/newsletter-retention-campaign-claim'
import { buildNewsletterRetentionManifest } from '@/service/newsletter-retention'
import { NEWSLETTER_RETENTION_ESCROW_VERSION } from '@/service/newsletter-retention-escrow'
import {
    NEWSLETTER_RETENTION_APPLY_ARTIFACT_VERSION,
    buildNewsletterRetentionApplyArtifact,
} from '@/service/newsletter-retention-apply'
import {
    NEWSLETTER_RETENTION_APPLY_LOCK_KEY,
    NewsletterRetentionApplyError,
    executeNewsletterRetentionApply,
    type NewsletterRetentionApplyDatabase,
    type NewsletterRetentionApplyInput,
    type NewsletterRetentionApplyLockProvider,
    type NewsletterRetentionApplyTransactionClient,
} from '@/service/newsletter-retention-applier'

interface BatchFixture {
    recordId: string
    batchId: string
    createdAt: string
    messageCount: number
    notificationCount: number
    errorCount: number
}

interface HarnessOverrides {
    parent?: unknown
    messages?: unknown
    errors?: unknown
    notifications?: unknown
    orphanCounts?: unknown[]
    notificationDelete?: unknown
    errorDelete?: unknown
    messageDelete?: unknown
    batchDelete?: unknown
    parentPostCount?: unknown
    messagePostCount?: unknown
    errorPostCount?: unknown
    notificationPostCount?: unknown
    claimFailure?: unknown
    sibling?: boolean
    parentFailure?: unknown
    releaseFailure?: unknown
    lockAvailable?: boolean
}

const SITE_ID = 'tenant-a'
const CUTOFF = '2026-08-27T12:00:00.000Z'
const NOW = '2026-08-28T00:00:00.000Z'
const DEFAULT_BATCH: BatchFixture = {
    recordId: 'row-one',
    batchId: 'batch-one',
    createdAt: '2026-08-27T10:00:00.000Z',
    messageCount: 1,
    notificationCount: 2,
    errorCount: 1,
}

function buildPersistedRows(batch: BatchFixture) {
    const messages = Array.from({ length: batch.messageCount }, (_, index) => ({
        id: `${batch.recordId}-message-row-${index + 1}`,
        messageId: `${batch.recordId}-message-id-${index + 1}`,
        toEmail: `recipient-${index + 1}@example.invalid`,
        newsletterBatchId: batch.recordId,
        created: new Date(batch.createdAt),
        formatedContents: `message-content-${index + 1}`,
        recipientData: null,
    }))
    const errors = Array.from({ length: batch.errorCount }, (_, index) => ({
        id: `${batch.recordId}-error-row-${index + 1}`,
        toEmail: `error-recipient-${index + 1}@example.invalid`,
        error: `error-payload-${index + 1}`,
        created: new Date(batch.createdAt),
        newsletterBatchId: batch.recordId,
        messageId: `${batch.recordId}-error-message-id-${index + 1}`,
        formatedContents: `error-content-${index + 1}`,
        recipientData: null,
    }))
    const notifications = batch.notificationCount <= 1_000
        ? Array.from({ length: batch.notificationCount }, (_, index) => ({
            id: `${batch.recordId}-notification-row-${index + 1}`,
            type: 'delivered',
            notificationId: `${batch.recordId}-notification-id-${index + 1}`,
            messageId: messages[index % messages.length]?.messageId ?? 'invalid-no-message',
            rawEvent: `notification-payload-${index + 1}`,
            timestamp: new Date(batch.createdAt),
            created: new Date(batch.createdAt),
        }))
        : []
    return {
        parent: {
            id: batch.recordId,
            siteId: SITE_ID,
            fromEmail: 'sender@example.invalid',
            contents: 'batch-content',
            batchId: batch.batchId,
            created: new Date(batch.createdAt),
        },
        messages,
        errors,
        notifications,
    }
}

function buildEscrowBatchRecords(batch: BatchFixture, manifestIndex: number) {
    const rows = buildPersistedRows(batch)
    return [
        { kind: 'newsletterBatch' as const, manifestIndex, row: { ...rows.parent, created: rows.parent.created.toISOString() } },
        ...rows.messages.map((row) => ({
            kind: 'newsletterMessages' as const,
            manifestIndex,
            row: { ...row, created: row.created.toISOString() },
        })),
        ...rows.errors.map((row) => ({
            kind: 'newsletterErrors' as const,
            manifestIndex,
            row: { ...row, created: row.created.toISOString() },
        })),
        ...rows.notifications.map((row) => ({
            kind: 'newsletterNotifications' as const,
            manifestIndex,
            row: { ...row, timestamp: row.timestamp.toISOString(), created: row.created.toISOString() },
        })),
    ]
}

function buildInputParts(batches: BatchFixture[] = [DEFAULT_BATCH]) {
    const manifest = buildNewsletterRetentionManifest({
        siteId: SITE_ID,
        cutoff: CUTOFF,
        batches: batches.map((batch) => ({
            batchId: batch.batchId,
            createdAt: batch.createdAt,
            messageCount: batch.messageCount,
            notificationCount: batch.notificationCount,
            errorCount: batch.errorCount,
        })),
    })

    const records = batches
        .map((batch) => ({
            siteId: SITE_ID,
            batchRecordId: batch.recordId,
            batchId: batch.batchId,
            createdAt: batch.createdAt,
            messageCount: batch.messageCount,
            notificationCount: batch.notificationCount,
            errorCount: batch.errorCount,
            orphanCount: 0,
            correlationComplete: true,
        }))
        .sort((left, right) => left.batchId < right.batchId ? -1 : left.batchId > right.batchId ? 1 : 0)

    const escrow = {
        version: NEWSLETTER_RETENTION_ESCROW_VERSION,
        siteId: manifest.siteId,
        cutoff: manifest.cutoff,
        policyVersion: manifest.policyVersion,
        publicManifestHash: manifest.hash,
        schemaFingerprint: 'a'.repeat(64),
        contentHash: 'b'.repeat(64),
        counts: batches.reduce((counts, batch) => ({
            batches: counts.batches + 1,
            messages: counts.messages + batch.messageCount,
            errors: counts.errors + batch.errorCount,
            notifications: counts.notifications + batch.notificationCount,
        }), { batches: 0, messages: 0, errors: 0, notifications: 0 }),
    }
    const artifact = buildNewsletterRetentionApplyArtifact({ manifest, escrow, records })
    const batchByRecordId = new Map(batches.map((batch) => [batch.recordId, batch]))
    const escrowRecords = artifact.bindings.map((binding) => {
        const batch = batchByRecordId.get(binding.batchRecordId)
        if (!batch) throw new Error('missing test batch')
        return buildEscrowBatchRecords(batch, binding.manifestIndex)
    })
    const escrowSource = {
        verification: escrow,
        readBatchRecords: vi.fn(async ({ manifestIndex }: { manifestIndex: number }) => escrowRecords[manifestIndex] ?? []),
    }

    return {
        policy: {
            siteId: SITE_ID,
            cutoff: CUTOFF,
            apply: true,
            maxBatches: Math.max(1, batches.length),
            maxMessages: Math.max(1, batches.reduce((total, batch) => total + batch.messageCount, 0)),
        },
        evidence: {
            now: NOW,
            backup: {
                verifiedAt: '2026-08-27T23:00:00.000Z',
                restoredAt: '2026-08-27T23:10:00.000Z',
            },
            restore: {
                verifiedAt: '2026-08-27T23:20:00.000Z',
                restoredAt: '2026-08-27T23:30:00.000Z',
            },
            health: {
                queueCheckedAt: '2026-08-27T23:55:00.000Z',
                proxyCheckedAt: '2026-08-27T23:56:00.000Z',
                queueHealthy: true,
                proxyHealthy: true,
            },
        },
        manifest,
        artifact,
        escrowSource,
    }
}

function makeHarness(batch: BatchFixture = DEFAULT_BATCH, overrides: HarnessOverrides = {}) {
    const order: string[] = []
    const persisted = buildPersistedRows(batch)
    const release = vi.fn(async () => {
        order.push('release')
        if (overrides.releaseFailure) throw overrides.releaseFailure
    })
    const tryAcquire = vi.fn(async () => {
        order.push('lock')
        return overrides.lockAvailable === false ? null : { release }
    })

    let orphanCall = 0
    const parentFindFirst = vi.fn(async () => {
        order.push('parent.findFirst')
        if (overrides.parentFailure) throw overrides.parentFailure
        if (Object.prototype.hasOwnProperty.call(overrides, 'parent')) return overrides.parent
        return persisted.parent
    })
    const messageFindMany = vi.fn(async () => {
        order.push('messages.findMany')
        if (Object.prototype.hasOwnProperty.call(overrides, 'messages')) return overrides.messages
        return persisted.messages
    })
    const errorFindMany = vi.fn(async () => {
        order.push('errors.findMany')
        if (Object.prototype.hasOwnProperty.call(overrides, 'errors')) return overrides.errors
        return persisted.errors
    })
    const notificationFindMany = vi.fn(async () => {
        order.push('notifications.findMany')
        if (Object.prototype.hasOwnProperty.call(overrides, 'notifications')) return overrides.notifications
        return persisted.notifications
    })
    const orphanCount = vi.fn(async () => {
        order.push(orphanCall === 0 ? 'orphans.preCount' : 'orphans.postCount')
        const value = overrides.orphanCounts?.[orphanCall] ?? 0
        orphanCall += 1
        return value
    })
    const notificationDeleteMany = vi.fn(async () => {
        order.push('notifications.deleteMany')
        return Object.prototype.hasOwnProperty.call(overrides, 'notificationDelete')
            ? overrides.notificationDelete
            : { count: batch.notificationCount }
    })
    const errorDeleteMany = vi.fn(async () => {
        order.push('errors.deleteMany')
        return Object.prototype.hasOwnProperty.call(overrides, 'errorDelete')
            ? overrides.errorDelete
            : { count: batch.errorCount }
    })
    const messageDeleteMany = vi.fn(async () => {
        order.push('messages.deleteMany')
        return Object.prototype.hasOwnProperty.call(overrides, 'messageDelete')
            ? overrides.messageDelete
            : { count: batch.messageCount }
    })
    const batchDeleteMany = vi.fn(async () => {
        order.push('batch.deleteMany')
        return Object.prototype.hasOwnProperty.call(overrides, 'batchDelete')
            ? overrides.batchDelete
            : { count: 1 }
    })
    const parentCount = vi.fn(async () => {
        order.push('batch.postCount')
        return overrides.parentPostCount ?? 0
    })
    const messageCount = vi.fn(async () => {
        order.push('messages.postCount')
        return overrides.messagePostCount ?? 0
    })
    const errorCount = vi.fn(async () => {
        order.push('errors.postCount')
        return overrides.errorPostCount ?? 0
    })
    const notificationCount = vi.fn(async () => {
        order.push('notifications.postCount')
        return overrides.notificationPostCount ?? 0
    })

    const tx = {
        $executeRaw: vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
            expect(sql.join('?')).toMatch(/INSERT INTO NewsletterRetentionLargeJournal/)
            expect(values.slice(1, 3)).toEqual([SITE_ID, batch.batchId]); expect(values.at(-1)).toBe('small_done')
            expect(JSON.parse(String(values[4]))).toEqual({format:'newsletter-retention/small/v2',siteId:SITE_ID,batchId:batch.batchId,origin:'historical'})
            order.push('claim'); if (overrides.claimFailure) throw overrides.claimFailure
            return 1
        }),
        newsletterBatch: {
            findMany: vi.fn(async ({ where, take, select }) => {
                expect({ where, take, select }).toEqual({ where: { siteId: SITE_ID, batchId: batch.batchId }, take: 2, select: { id: true } })
                return overrides.sibling ? [{ id: batch.recordId }, { id: 'outside-escrow' }] : [{ id: batch.recordId }]
            }),
            findFirst: parentFindFirst,
            deleteMany: batchDeleteMany,
            count: parentCount,
        },
        newsletterMessages: {
            findMany: messageFindMany,
            deleteMany: messageDeleteMany,
            count: messageCount,
        },
        newsletterErrors: {
            findMany: errorFindMany,
            deleteMany: errorDeleteMany,
            count: errorCount,
        },
        newsletterNotifications: {
            findMany: notificationFindMany,
            deleteMany: notificationDeleteMany,
            count: notificationCount,
        },
        newsletterNotificationOrphan: {
            count: orphanCount,
        },
    } as unknown as NewsletterRetentionApplyTransactionClient

    const transaction = vi.fn(async (callback: (client: NewsletterRetentionApplyTransactionClient) => Promise<unknown>) => {
        order.push('transaction')
        return callback(tx)
    })

    return {
        order,
        release,
        tryAcquire,
        transaction,
        tx,
        spies: {
            parentFindFirst,
            messageFindMany,
            errorFindMany,
            notificationFindMany,
            orphanCount,
            notificationDeleteMany,
            errorDeleteMany,
            messageDeleteMany,
            batchDeleteMany,
            parentCount,
            messageCount,
            errorCount,
            notificationCount,
        },
        lock: { tryAcquire } as NewsletterRetentionApplyLockProvider,
        database: { $transaction: transaction } as unknown as NewsletterRetentionApplyDatabase,
    }
}

function makeInput(
    harness: ReturnType<typeof makeHarness>,
    batches: BatchFixture[] = [DEFAULT_BATCH],
): NewsletterRetentionApplyInput & ReturnType<typeof buildInputParts> {
    return {
        ...buildInputParts(batches),
        lock: harness.lock,
        database: harness.database,
    } as NewsletterRetentionApplyInput & ReturnType<typeof buildInputParts>
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
            .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
        return `{${entries.join(',')}}`
    }
    return JSON.stringify(value)
}

function hashArtifactPayload(value: unknown): string {
    return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function expectApplyError(error: unknown, completed: number, failedIndex: number | null, message: string) {
    expect(error).toBeInstanceOf(NewsletterRetentionApplyError)
    const applyError = error as NewsletterRetentionApplyError
    expect(applyError.completedBatchCount).toBe(completed)
    expect(applyError.failedManifestIndex).toBe(failedIndex)
    expect(applyError.message).toBe(message)
}

describe('executeNewsletterRetentionApply', () => {
    it('rejects dry-run, stale evidence, tampered binding, empty apply, and cap overflow before lock or DB', async () => {
        const cases: NewsletterRetentionApplyInput[] = []

        {
            const harness = makeHarness()
            const input = makeInput(harness)
            cases.push({ ...input, policy: { ...input.policy, apply: false } })
        }
        {
            const harness = makeHarness()
            const input = makeInput(harness)
            cases.push({
                ...input,
                evidence: {
                    ...input.evidence,
                    health: {
                        ...input.evidence.health,
                        queueCheckedAt: '2026-08-27T23:00:00.000Z',
                    },
                },
            })
        }
        {
            const harness = makeHarness()
            const input = makeInput(harness)
            cases.push({
                ...input,
                artifact: { ...input.artifact, publicManifestHash: '0'.repeat(64) },
            })
        }
        {
            const harness = makeHarness()
            const input = makeInput(harness)
            const payload = {
                version: NEWSLETTER_RETENTION_APPLY_ARTIFACT_VERSION,
                siteId: SITE_ID,
                publicManifestHash: input.manifest.hash,
                bindings: [],
            }
            cases.push({ ...input, artifact: { ...payload, hash: hashArtifactPayload(payload) } })
        }
        {
            const batch = { ...DEFAULT_BATCH, messageCount: 2 }
            const harness = makeHarness(batch)
            const input = makeInput(harness, [batch])
            cases.push({ ...input, policy: { ...input.policy, maxMessages: 1 } })
        }

        for (const input of cases) {
            await expect(executeNewsletterRetentionApply(input)).rejects.toThrow()
            expect(input.lock.tryAcquire).not.toHaveBeenCalled()
            expect(input.database.$transaction).not.toHaveBeenCalled()
        }
    })

    it('rejects a verified source commitment mismatch before lock or DB access', async () => {
        const harness = makeHarness()
        const input = makeInput(harness)
        input.escrowSource = {
            ...input.escrowSource,
            verification: {
                ...input.artifact.escrow,
                contentHash: 'c'.repeat(64),
            },
        }

        await expect(executeNewsletterRetentionApply(input)).rejects.toThrow(
            'verified escrow source commitment must match apply artifact',
        )
        expect(harness.tryAcquire).not.toHaveBeenCalled()
        expect(harness.transaction).not.toHaveBeenCalled()
    })

    it('refuses overlap before starting a transaction', async () => {
        const harness = makeHarness(DEFAULT_BATCH, { lockAvailable: false })

        await expect(executeNewsletterRetentionApply(makeInput(harness))).rejects.toMatchObject({
            completedBatchCount: 0,
            failedManifestIndex: null,
        })
        expect(harness.tryAcquire).toHaveBeenCalledWith(NEWSLETTER_RETENTION_APPLY_LOCK_KEY)
        expect(harness.transaction).not.toHaveBeenCalled()
        expect(harness.release).not.toHaveBeenCalled()
    })

    it('revalidates exact identity and deletes child-first with deterministic receipt', async () => {
        const harness = makeHarness()
        const input = makeInput(harness)

        const receipt = await executeNewsletterRetentionApply(input)

        expect(receipt).toEqual({
            manifestHash: input.manifest.hash,
            artifactHash: input.artifact.hash,
            escrowContentHash: input.artifact.escrow.contentHash,
            schemaFingerprint: input.artifact.escrow.schemaFingerprint,
            siteId: SITE_ID,
            batches: [{
                manifestIndex: 0,
                batchId: DEFAULT_BATCH.batchId,
                deletedNotificationCount: 2,
                deletedErrorCount: 1,
                deletedMessageCount: 1,
                deletedBatchCount: 1,
            }],
        })
        expect(harness.spies.parentFindFirst).toHaveBeenCalledWith({
            where: { id: DEFAULT_BATCH.recordId, siteId: SITE_ID },
            select: {
                id: true,
                siteId: true,
                fromEmail: true,
                contents: true,
                batchId: true,
                created: true,
            },
        })
        expect(harness.spies.messageFindMany).toHaveBeenCalledWith({
            where: { newsletterBatchId: DEFAULT_BATCH.recordId },
            orderBy: [{ id: 'asc' }],
            take: 2,
            select: {
                id: true,
                messageId: true,
                toEmail: true,
                newsletterBatchId: true,
                created: true,
                formatedContents: true,
                recipientData: true,
            },
        })
        expect(harness.spies.orphanCount).toHaveBeenNthCalledWith(1, {
            where: {
                messageId: { in: [`${DEFAULT_BATCH.recordId}-message-id-1`] },
                reconciledAt: null,
            },
        })
        expect(harness.spies.orphanCount).toHaveBeenNthCalledWith(2, {
            where: {
                messageId: { in: [`${DEFAULT_BATCH.recordId}-message-id-1`] },
                reconciledAt: null,
            },
        })
        expect(harness.spies.batchDeleteMany).toHaveBeenCalledWith({
            where: {
                id: DEFAULT_BATCH.recordId,
                siteId: SITE_ID,
                batchId: DEFAULT_BATCH.batchId,
                created: new Date(DEFAULT_BATCH.createdAt),
            },
        })
        expect(harness.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' })
        expect(harness.order).toEqual([
            'lock',
            'transaction',
            'parent.findFirst',
            'messages.findMany',
            'errors.findMany',
            'notifications.findMany',
            'orphans.preCount',
            'claim',
            'notifications.deleteMany',
            'errors.deleteMany',
            'messages.deleteMany',
            'batch.deleteMany',
            'batch.postCount',
            'messages.postCount',
            'errors.postCount',
            'notifications.postCount',
            'orphans.postCount',
            'release',
        ])
        expect((harness.tx.newsletterNotificationOrphan as unknown as { deleteMany?: unknown }).deleteMany).toBeUndefined()
    })

    it('rejects omitted, reordered, and payload-drifted escrow rows before every delete', async () => {
        const exact = buildEscrowBatchRecords(DEFAULT_BATCH, 0)
        const variants = [
            exact.slice(0, -1),
            [exact[1], exact[0], ...exact.slice(2)],
            exact.map((record, index) => index === 0
                ? { ...record, row: { ...record.row, contents: 'drifted-private-payload' } }
                : record),
        ]

        for (const records of variants) {
            const harness = makeHarness()
            const input = makeInput(harness)
            const driftedInput: NewsletterRetentionApplyInput = {
                ...input,
                escrowSource: {
                    verification: input.artifact.escrow,
                    readBatchRecords: vi.fn(async () => records),
                },
            }

            await expect(executeNewsletterRetentionApply(driftedInput)).rejects.toThrow('newsletter retention apply failed')
            expect(harness.spies.notificationDeleteMany).not.toHaveBeenCalled()
            expect(harness.spies.errorDeleteMany).not.toHaveBeenCalled()
            expect(harness.spies.messageDeleteMany).not.toHaveBeenCalled()
            expect(harness.spies.batchDeleteMany).not.toHaveBeenCalled()
        }
    })

    it.each([
        ['missing parent', { parent: null }],
        ['malformed parent', { parent: 'secret-parent' }],
        ['stale timestamp', { parent: { id: DEFAULT_BATCH.recordId, siteId: SITE_ID, batchId: DEFAULT_BATCH.batchId, created: new Date('2026-08-27T09:00:00.000Z'), _count: { NewslettersMessages: 1, NewslettersErrors: 1 } } }],
        ['stale parent count', { parent: { id: DEFAULT_BATCH.recordId, siteId: SITE_ID, batchId: DEFAULT_BATCH.batchId, created: new Date(DEFAULT_BATCH.createdAt), _count: { NewslettersMessages: 2, NewslettersErrors: 1 } } }],
        ['malformed messages', { messages: 'secret-messages' }],
        ['message cardinality mismatch', { messages: [] }],
    ])('fails closed on %s before any delete', async (_label, overrides) => {
        const harness = makeHarness(DEFAULT_BATCH, overrides)

        await expect(executeNewsletterRetentionApply(makeInput(harness))).rejects.toMatchObject({
            completedBatchCount: 0,
            failedManifestIndex: 0,
        })
        expect(harness.spies.notificationDeleteMany).not.toHaveBeenCalled()
        expect(harness.spies.errorDeleteMany).not.toHaveBeenCalled()
        expect(harness.spies.messageDeleteMany).not.toHaveBeenCalled()
        expect(harness.spies.batchDeleteMany).not.toHaveBeenCalled()
        expect(harness.release).toHaveBeenCalledOnce()
    })

    it('rejects duplicate message IDs and notification-count overflow before deletes', async () => {
        const duplicateBatch = { ...DEFAULT_BATCH, messageCount: 2, notificationCount: 2 }
        const duplicateHarness = makeHarness(duplicateBatch, {
            messages: [
                { messageId: 'same-message', _count: { notificationEvents: 1 } },
                { messageId: 'same-message', _count: { notificationEvents: 1 } },
            ],
        })
        await expect(executeNewsletterRetentionApply(makeInput(duplicateHarness, [duplicateBatch]))).rejects.toThrow('newsletter retention apply failed')
        expect(duplicateHarness.spies.notificationDeleteMany).not.toHaveBeenCalled()

        const overflowBatch = { ...DEFAULT_BATCH, messageCount: 2, notificationCount: Number.MAX_SAFE_INTEGER }
        const overflowHarness = makeHarness(overflowBatch, {
            messages: [
                { messageId: 'message-a', _count: { notificationEvents: Number.MAX_SAFE_INTEGER } },
                { messageId: 'message-b', _count: { notificationEvents: 1 } },
            ],
        })
        await expect(executeNewsletterRetentionApply(makeInput(overflowHarness, [overflowBatch]))).rejects.toThrow('newsletter retention apply failed')
        expect(overflowHarness.spies.notificationDeleteMany).not.toHaveBeenCalled()
    })

    it('rejects a scoped orphan before every delete and never leaks message IDs', async () => {
        const harness = makeHarness(DEFAULT_BATCH, { orphanCounts: [1] })
        let error: unknown

        try {
            await executeNewsletterRetentionApply(makeInput(harness))
        } catch (caught) {
            error = caught
        }

        expectApplyError(error, 0, 0, 'newsletter retention apply failed')
        expect(JSON.stringify(error)).not.toContain('message-private-1')
        expect(harness.spies.notificationDeleteMany).not.toHaveBeenCalled()
        expect(harness.spies.errorDeleteMany).not.toHaveBeenCalled()
    })

    it('rolls back logically on delete-count mismatch and postcondition mismatch', async () => {
        const deleteMismatch = makeHarness(DEFAULT_BATCH, { notificationDelete: { count: 1 } })
        await expect(executeNewsletterRetentionApply(makeInput(deleteMismatch))).rejects.toThrow('newsletter retention apply failed')
        expect(deleteMismatch.spies.errorDeleteMany).not.toHaveBeenCalled()

        const postMismatch = makeHarness(DEFAULT_BATCH, { parentPostCount: 1 })
        await expect(executeNewsletterRetentionApply(makeInput(postMismatch))).rejects.toThrow('newsletter retention apply failed')
        expect(postMismatch.spies.batchDeleteMany).toHaveBeenCalledOnce()
        expect(postMismatch.spies.messageCount).not.toHaveBeenCalled()
    })

    it('handles an empty batch with zero-row sentinels but no orphan or notification operations', async () => {
        const emptyBatch: BatchFixture = {
            ...DEFAULT_BATCH,
            messageCount: 0,
            notificationCount: 0,
            errorCount: 0,
        }
        const harness = makeHarness(emptyBatch)

        const receipt = await executeNewsletterRetentionApply(makeInput(harness, [emptyBatch]))

        expect(receipt.batches[0]).toMatchObject({
            deletedNotificationCount: 0,
            deletedMessageCount: 0,
            deletedErrorCount: 0,
            deletedBatchCount: 1,
        })
        expect(harness.spies.messageFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 1 }))
        expect(harness.spies.errorFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 1 }))
        expect(harness.spies.notificationFindMany).not.toHaveBeenCalled()
        expect(harness.spies.orphanCount).not.toHaveBeenCalled()
        expect(harness.spies.notificationDeleteMany).not.toHaveBeenCalled()
        expect(harness.spies.notificationCount).not.toHaveBeenCalled()
    })

    it('rejects late message or error inserts when both expected counts are zero', async () => {
        const emptyBatch: BatchFixture = {
            ...DEFAULT_BATCH,
            messageCount: 0,
            notificationCount: 0,
            errorCount: 0,
        }
        const lateRows = buildPersistedRows(DEFAULT_BATCH)
        for (const overrides of [
            { messages: [lateRows.messages[0]] },
            { errors: [lateRows.errors[0]] },
        ]) {
            const harness = makeHarness(emptyBatch, overrides)
            await expect(executeNewsletterRetentionApply(makeInput(harness, [emptyBatch]))).rejects.toThrow(
                'newsletter retention apply failed',
            )
            expect(harness.spies.notificationDeleteMany).not.toHaveBeenCalled()
            expect(harness.spies.errorDeleteMany).not.toHaveBeenCalled()
            expect(harness.spies.messageDeleteMany).not.toHaveBeenCalled()
            expect(harness.spies.batchDeleteMany).not.toHaveBeenCalled()
        }
    })

    it('preserves reservation failure and commit uncertainty even when cleanup fails', async () => {
        const h = makeHarness(DEFAULT_BATCH, {claimFailure:{code:'P2010', meta:{code:'23000'}}, releaseFailure:Error('private cleanup')})
        await expect(executeNewsletterRetentionApply(makeInput(h))).rejects.toMatchObject({message:'reservation_write_failed',lockReleaseFailed:true,completedBatchCount:0,failedManifestIndex:0})
        expect(h.order.some(step => step.endsWith('.deleteMany'))).toBe(false)
        const lost = makeHarness(DEFAULT_BATCH, {releaseFailure:Error('private cleanup')})
        lost.transaction.mockImplementationOnce(async cb => { await cb(lost.tx); throw Object.assign(Error('lost ack, private'), {errno:1062}) })
        await expect(executeNewsletterRetentionApply(makeInput(lost))).rejects.toMatchObject({message:'commit_unknown',lockReleaseFailed:true,completedBatchCount:0,failedManifestIndex:0})
        expect(lost.transaction).toHaveBeenCalledOnce(); expect(lost.tx.$executeRaw).toHaveBeenCalledOnce()
    })

    it('refuses a legacy binding covering only part of the current campaign', async () => {
        const h = makeHarness(DEFAULT_BATCH, { sibling: true })
        await expect(executeNewsletterRetentionApply(makeInput(h))).rejects.toMatchObject({completedBatchCount:0, failedManifestIndex:0})
        expect(h.tx.$executeRaw).not.toHaveBeenCalled(); expect(h.order.some(step => step.endsWith('.deleteMany'))).toBe(false)
    })

    it('a winning concurrent seal stops the legacy wave at its second scope without replay', async () => {
        const first = { ...DEFAULT_BATCH, recordId: 'row-a', batchId: 'batch-a' }, second = { ...DEFAULT_BATCH, recordId: 'row-b', batchId: 'batch-b' }
        const a = makeHarness(first), b = makeHarness(second), waiting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
        // Transaction model: the seal owns the second unique header key until it commits.
        // A separate scope can complete, but the competing INSERT cannot see a free key.
        const headers = new Map<string, unknown>()
        const seal = insertCampaignHeader({ $executeRaw: async (_sql, ...v) => {
            await finish.promise; headers.set(JSON.stringify(v.slice(1,3)), v.at(-1)); return 1
        } }, 'f'.repeat(64), SITE_ID, second.batchId, 'fixture seal', 'open')
        vi.mocked(a.tx.$executeRaw).mockImplementation(async (_sql, ...v) => {
            headers.set(JSON.stringify(v.slice(1,3)), v.at(-1)); return 1
        })
        vi.mocked(b.tx.$executeRaw).mockImplementation(async (_sql, ...v) => {
            waiting.resolve(); await seal
            if (headers.has(JSON.stringify(v.slice(1,3)))) throw Object.assign(Error('private duplicate'), {code:'P2010',meta:{driverAdapterError:{cause:{originalCode:'1062'}}}})
            throw Error('unexpected scope')
        })
        const transaction = vi.fn().mockImplementationOnce(cb => cb(a.tx)).mockImplementationOnce(cb => cb(b.tx))
        const input = { ...makeInput(a, [first, second]), database: { $transaction: transaction } }
        const apply = executeNewsletterRetentionApply(input)
        await waiting.promise
        expect(a.spies.batchDeleteMany).toHaveBeenCalledOnce(); expect(b.order.some(s => s.endsWith('.deleteMany'))).toBe(false)
        finish.resolve(); await expect(apply).rejects.toMatchObject({message:'campaign_reserved', completedBatchCount:1, failedManifestIndex:1})
        expect([...headers.entries()]).toEqual([[JSON.stringify([SITE_ID, first.batchId]), 'small_done'], [JSON.stringify([SITE_ID, second.batchId]), 'open']])
        expect(transaction).toHaveBeenCalledTimes(2); expect(b.tx.$executeRaw).toHaveBeenCalledOnce(); expect(b.order.some(s => s.endsWith('.deleteMany'))).toBe(false)
    })

    it('commits batches sequentially, stops after the first failed later batch, and reports partial progress', async () => {
        const first = { ...DEFAULT_BATCH, recordId: 'row-a', batchId: 'batch-a' }
        const second = { ...DEFAULT_BATCH, recordId: 'row-b', batchId: 'batch-b' }
        const firstHarness = makeHarness(first)
        const secondHarness = makeHarness(second, { parent: null })
        const release = vi.fn()
        const lock = { tryAcquire: vi.fn(async () => ({ release })) }
        let transactionIndex = 0
        const transaction = vi.fn(async (callback: (tx: NewsletterRetentionApplyTransactionClient) => Promise<unknown>) => {
            const selected = transactionIndex === 0 ? firstHarness.tx : secondHarness.tx
            transactionIndex += 1
            return callback(selected)
        })
        const input = {
            ...buildInputParts([first, second]),
            lock,
            database: { $transaction: transaction } as unknown as NewsletterRetentionApplyDatabase,
        }
        let error: unknown

        try {
            await executeNewsletterRetentionApply(input)
        } catch (caught) {
            error = caught
        }

        expectApplyError(error, 1, 1, 'newsletter retention apply failed')
        expect(transaction).toHaveBeenCalledTimes(2)
        expect(firstHarness.spies.batchDeleteMany).toHaveBeenCalledOnce()
        expect(secondHarness.spies.batchDeleteMany).not.toHaveBeenCalled()
        expect(release).toHaveBeenCalledOnce()
    })

    it('sanitizes delegate errors and always releases the lock', async () => {
        const secret = 'recipient@example.invalid SECRET_PAYLOAD'
        const harness = makeHarness(DEFAULT_BATCH, { parentFailure: new Error(secret) })
        let error: unknown

        try {
            await executeNewsletterRetentionApply(makeInput(harness))
        } catch (caught) {
            error = caught
        }

        expectApplyError(error, 0, 0, 'newsletter retention apply failed')
        expect((error as Error).message).not.toContain(secret)
        expect(harness.release).toHaveBeenCalledOnce()
    })

    it('surfaces lock release failure with completed progress on success and failure', async () => {
        const releaseAfterSuccess = makeHarness(DEFAULT_BATCH, { releaseFailure: new Error('secret-release') })
        let successError: unknown
        try {
            await executeNewsletterRetentionApply(makeInput(releaseAfterSuccess))
        } catch (caught) {
            successError = caught
        }
        expectApplyError(successError, 1, null, 'newsletter retention apply release failed')

        const releaseAfterFailure = makeHarness(DEFAULT_BATCH, {
            parent: null,
            releaseFailure: new Error('secret-release'),
        })
        let combinedError: unknown
        try {
            await executeNewsletterRetentionApply(makeInput(releaseAfterFailure))
        } catch (caught) {
            combinedError = caught
        }
        expectApplyError(combinedError, 0, 0, 'newsletter retention apply failed and lock release failed')
    })
})
