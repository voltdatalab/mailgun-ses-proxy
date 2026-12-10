import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildNewsletterRetentionManifest } from '@/service/newsletter-retention'
import type { NewsletterRetentionEscrowDryRunResult } from '@/service/newsletter-retention-coordinator'
import { NEWSLETTER_RETENTION_ESCROW_VERSION } from '@/service/newsletter-retention-escrow'
import { buildNewsletterRetentionApplyArtifact } from '@/service/newsletter-retention-apply'
import {
    executeNewsletterRetentionCli,
    readNewsletterRetentionJsonFile,
    writeNewsletterRetentionJsonFileExclusive,
    type NewsletterRetentionCliDatabase,
    type NewsletterRetentionCliDependencies,
} from '@/service/newsletter-retention-cli'
import type { NewsletterRetentionApplyLockProvider } from '@/service/newsletter-retention-applier'

const NOW = new Date('2026-08-28T12:00:00.000Z')
const SITE_ID = 'tenant-a'
const CUTOFF = '2026-08-27T12:00:00.000Z'
const EVIDENCE_PATH = '/safe/evidence.json'
const MANIFEST_PATH = '/safe/manifest.json'
const ARTIFACT_PATH = '/safe/private-artifact.json'
const ESCROW_PATH = '/safe/escrow.jsonl'
const MANIFEST_OUT_PATH = '/safe/output-manifest.json'
const ARTIFACT_OUT_PATH = '/safe/output-artifact.json'
const ESCROW_OUT_PATH = '/safe/output-escrow.jsonl'

const evidence = {
    now: '1900-01-01T00:00:00.000Z',
    backup: {
        verifiedAt: '2026-08-28T11:00:00.000Z',
        restoredAt: '2026-08-28T11:05:00.000Z',
    },
    restore: {
        verifiedAt: '2026-08-28T11:10:00.000Z',
        restoredAt: '2026-08-28T11:15:00.000Z',
    },
    health: {
        queueCheckedAt: '2026-08-28T11:55:00.000Z',
        proxyCheckedAt: '2026-08-28T11:56:00.000Z',
        queueHealthy: true,
        proxyHealthy: true,
    },
    dlq: {
        checkedAt: '2026-08-28T11:57:00.000Z',
        healthy: true,
    },
}

const privateRecord = {
    siteId: SITE_ID,
    batchRecordId: 'private-row-id',
    batchId: 'public-batch-id',
    createdAt: '2026-08-27T10:00:00.000Z',
    messageCount: 1,
    notificationCount: 2,
    errorCount: 1,
    orphanCount: 0,
    correlationComplete: true,
}

const persistedRows = {
    batch: {
        id: privateRecord.batchRecordId,
        siteId: SITE_ID,
        fromEmail: 'sender@example.invalid',
        contents: 'batch-content',
        batchId: privateRecord.batchId,
        created: new Date(privateRecord.createdAt),
    },
    messages: [{
        id: 'private-message-row-id',
        messageId: 'private-message-id',
        toEmail: 'recipient@example.invalid',
        newsletterBatchId: privateRecord.batchRecordId,
        created: new Date(privateRecord.createdAt),
        formatedContents: 'message-content',
        recipientData: null,
    }],
    errors: [{
        id: 'private-error-row-id',
        toEmail: 'error-recipient@example.invalid',
        error: 'error-payload',
        created: new Date(privateRecord.createdAt),
        newsletterBatchId: privateRecord.batchRecordId,
        messageId: 'private-error-message-id',
        formatedContents: 'error-content',
        recipientData: null,
    }],
    notifications: [
        {
            id: 'private-notification-row-id-1',
            type: 'delivered',
            notificationId: 'private-notification-id-1',
            messageId: 'private-message-id',
            rawEvent: 'notification-payload-1',
            timestamp: new Date(privateRecord.createdAt),
            created: new Date(privateRecord.createdAt),
        },
        {
            id: 'private-notification-row-id-2',
            type: 'opened',
            notificationId: 'private-notification-id-2',
            messageId: 'private-message-id',
            rawEvent: 'notification-payload-2',
            timestamp: new Date(privateRecord.createdAt),
            created: new Date(privateRecord.createdAt),
        },
    ],
}

function makeEscrowBatchRecords(manifestIndex: number) {
    return [
        {
            kind: 'newsletterBatch' as const,
            manifestIndex,
            row: { ...persistedRows.batch, created: persistedRows.batch.created.toISOString() },
        },
        ...persistedRows.messages.map((row) => ({
            kind: 'newsletterMessages' as const,
            manifestIndex,
            row: { ...row, created: row.created.toISOString() },
        })),
        ...persistedRows.errors.map((row) => ({
            kind: 'newsletterErrors' as const,
            manifestIndex,
            row: { ...row, created: row.created.toISOString() },
        })),
        ...persistedRows.notifications.map((row) => ({
            kind: 'newsletterNotifications' as const,
            manifestIndex,
            row: { ...row, timestamp: row.timestamp.toISOString(), created: row.created.toISOString() },
        })),
    ]
}

function makeDatabase() {
    const tx = {
        $executeRaw: vi.fn(async () => 1),
        newsletterBatch: {
            findMany: vi.fn(async () => [{ id: privateRecord.batchRecordId }]),
            findFirst: vi.fn(async () => persistedRows.batch),
            deleteMany: vi.fn(async () => ({ count: 1 })),
            count: vi.fn(async () => 0),
        },
        newsletterMessages: {
            findMany: vi.fn(async () => persistedRows.messages),
            deleteMany: vi.fn(async () => ({ count: 1 })),
            count: vi.fn(async () => 0),
        },
        newsletterErrors: {
            findMany: vi.fn(async () => persistedRows.errors),
            deleteMany: vi.fn(async () => ({ count: 1 })),
            count: vi.fn(async () => 0),
        },
        newsletterNotifications: {
            findMany: vi.fn(async () => persistedRows.notifications),
            deleteMany: vi.fn(async () => ({ count: 2 })),
            count: vi.fn(async () => 0),
        },
        newsletterNotificationOrphan: {
            count: vi.fn(async () => 0),
        },
    }
    const transaction = vi.fn(async (work: (delegate: typeof tx) => Promise<unknown>) => work(tx))
    const database = {
        newsletterBatch: {
            findMany: vi.fn(async () => [{
                id: privateRecord.batchRecordId,
                batchId: privateRecord.batchId,
                created: new Date(privateRecord.createdAt),
                _count: { NewslettersErrors: 1, NewslettersMessages: 1 },
            }]),
            findFirst: vi.fn(async () => persistedRows.batch),
        },
        newsletterMessages: {
            findMany: vi.fn(async (args: { select: { id?: true } }) => (
                args.select.id === true
                    ? persistedRows.messages
                    : persistedRows.messages.map((row) => ({
                        messageId: row.messageId,
                        _count: { notificationEvents: 2 },
                    }))
            )),
        },
        newsletterErrors: {
            findMany: vi.fn(async () => persistedRows.errors),
        },
        newsletterNotifications: {
            findMany: vi.fn(async () => persistedRows.notifications),
        },
        newsletterNotificationOrphan: {
            count: vi.fn(async () => 0),
        },
        $transaction: transaction,
    } as unknown as NewsletterRetentionCliDatabase

    return { database, transaction, tx }
}

function makeDependencies(files: Record<string, unknown> = { [EVIDENCE_PATH]: evidence }) {
    const { database, transaction, tx } = makeDatabase()
    const release = vi.fn(async () => undefined)
    const tryAcquire = vi.fn(async (): Promise<{ release: typeof release } | null> => ({ release }))
    const lock: NewsletterRetentionApplyLockProvider = { tryAcquire }
    const createLockProvider = vi.fn(() => lock)
    const readJsonFile = vi.fn(async (path: string) => {
        if (!(path in files)) throw new Error('missing fake file')
        return files[path]
    })
    const writeJsonFileExclusive = vi.fn(async (
        path: string,
        value: unknown,
        mode: 0o600 | 0o644,
    ) => {
        void path
        void value
        void mode
    })
    const schemaFingerprint = vi.fn(() => 'a'.repeat(64))
    const writeEscrowFileExclusive = vi.fn(async (
        _path: string,
        producer: (writeChunk: (chunk: Uint8Array) => Promise<void>) => Promise<NewsletterRetentionEscrowDryRunResult>,
    ) => producer(async () => undefined))
    const source = {
        verification: makeApplyFiles().escrow,
        readBatchRecords: vi.fn(async ({ manifestIndex }: { manifestIndex: number }) => (
            manifestIndex === 0 ? makeEscrowBatchRecords(manifestIndex) : []
        )),
        close: vi.fn(async () => undefined),
    }
    const openVerifiedEscrowSource = vi.fn(async () => source)
    const dependencies: NewsletterRetentionCliDependencies = {
        database,
        createLockProvider,
        now: () => new Date(NOW),
        schemaFingerprint,
        writeEscrowFileExclusive,
        openVerifiedEscrowSource,
        readJsonFile,
        writeJsonFileExclusive,
    }
    return {
        dependencies,
        database,
        transaction,
        tx,
        release,
        tryAcquire,
        createLockProvider,
        readJsonFile,
        writeJsonFileExclusive,
        schemaFingerprint,
        writeEscrowFileExclusive,
        openVerifiedEscrowSource,
        source,
    }
}

function baseArgs(): string[] {
    return [
        '--site-id', SITE_ID,
        '--cutoff', CUTOFF,
        '--max-batches', '3',
        '--max-messages', '20',
        '--evidence-file', EVIDENCE_PATH,
    ]
}

function makeApplyFiles() {
    const manifest = buildNewsletterRetentionManifest({
        siteId: SITE_ID,
        cutoff: CUTOFF,
        batches: [privateRecord],
    })
    const escrow = {
        version: NEWSLETTER_RETENTION_ESCROW_VERSION,
        siteId: manifest.siteId,
        cutoff: manifest.cutoff,
        policyVersion: manifest.policyVersion,
        publicManifestHash: manifest.hash,
        schemaFingerprint: 'a'.repeat(64),
        contentHash: 'b'.repeat(64),
        counts: {
            batches: 1,
            messages: privateRecord.messageCount,
            errors: privateRecord.errorCount,
            notifications: privateRecord.notificationCount,
        },
    }
    const artifact = buildNewsletterRetentionApplyArtifact({ manifest, escrow, records: [privateRecord] })
    return { manifest, artifact, escrow }
}

const temporaryDirectories: string[] = []
afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('newsletter retention CLI engine', () => {
    it('does not admit old restore evidence through archive JSON or a bypass flag', async () => {
        const harness = makeDependencies()
        harness.readJsonFile.mockResolvedValueOnce({
            ...evidence,
            backup: { verifiedAt: '2026-01-02T00:00:00.000Z', restoredAt: '2026-01-02T00:00:00.000Z' },
            restore: { verifiedAt: '2026-01-02T00:00:00.000Z', restoredAt: '2026-01-02T00:00:00.000Z' },
            archiveCoverage: { verified: true, allowOldRestore: true },
        })
        await expect(executeNewsletterRetentionCli(baseArgs(), harness.dependencies)).rejects.toThrow('invalid or stale')
        expect(harness.createLockProvider).not.toHaveBeenCalled()
        expect(harness.database.newsletterBatch.findMany).not.toHaveBeenCalled()
        expect(harness.openVerifiedEscrowSource).not.toHaveBeenCalled()
        expect(harness.transaction).not.toHaveBeenCalled()
    })

    it('defaults to dry-run, reads candidates only, and emits no private record or message IDs', async () => {
        const harness = makeDependencies()

        const output = await executeNewsletterRetentionCli(baseArgs(), harness.dependencies)

        expect(output.mode).toBe('dry-run')
        expect(output.dryRun).toBe(true)
        expect(harness.transaction).not.toHaveBeenCalled()
        expect(harness.createLockProvider).toHaveBeenCalledOnce()
        expect(harness.tryAcquire).toHaveBeenCalledWith('newsletter-retention-apply')
        expect(harness.release).toHaveBeenCalledOnce()
        expect(harness.writeJsonFileExclusive).not.toHaveBeenCalled()
        expect(JSON.stringify(output)).not.toContain(privateRecord.batchRecordId)
        expect(JSON.stringify(output)).not.toContain('private-message-id')
    })

    it('refuses an overlapping dry-run before candidate loading or output writes', async () => {
        const harness = makeDependencies()
        harness.tryAcquire.mockResolvedValueOnce(null)

        await expect(executeNewsletterRetentionCli(baseArgs(), harness.dependencies)).rejects.toThrow(
            'newsletter retention command is already running',
        )

        expect(harness.database.newsletterBatch.findMany).not.toHaveBeenCalled()
        expect(harness.writeJsonFileExclusive).not.toHaveBeenCalled()
        expect(harness.release).not.toHaveBeenCalled()
    })

    it('releases the dry-run lock when candidate loading fails', async () => {
        const harness = makeDependencies()
        vi.mocked(harness.database.newsletterBatch.findMany).mockRejectedValueOnce(new Error('SECRET_DATABASE_ERROR'))

        await expect(executeNewsletterRetentionCli(baseArgs(), harness.dependencies)).rejects.toThrow(
            'newsletter retention dry-run failed',
        )

        expect(harness.release).toHaveBeenCalledOnce()
    })

    it('writes public and private dry-run artifacts with separate modes and keeps private IDs out of output', async () => {
        const harness = makeDependencies()
        const args = [
            ...baseArgs(),
            '--manifest-out', MANIFEST_OUT_PATH,
            '--private-artifact-out', ARTIFACT_OUT_PATH,
            '--escrow-out', ESCROW_OUT_PATH,
        ]

        const output = await executeNewsletterRetentionCli(args, harness.dependencies)

        expect(harness.writeJsonFileExclusive).toHaveBeenCalledTimes(2)
        expect(harness.writeEscrowFileExclusive).toHaveBeenCalledWith(ESCROW_OUT_PATH, expect.any(Function))
        expect(harness.writeJsonFileExclusive.mock.calls[0][0]).toBe(ARTIFACT_OUT_PATH)
        expect(harness.writeJsonFileExclusive.mock.calls[0][2]).toBe(0o600)
        expect(harness.writeJsonFileExclusive.mock.calls[1][0]).toBe(MANIFEST_OUT_PATH)
        expect(harness.writeJsonFileExclusive.mock.calls[1][2]).toBe(0o644)
        expect(JSON.stringify(harness.writeJsonFileExclusive.mock.calls[0][1])).toContain(privateRecord.batchRecordId)
        expect(JSON.stringify(output)).not.toContain(privateRecord.batchRecordId)
        if (output.mode !== 'dry-run') throw new Error('expected dry-run output')
        expect(output.privateArtifact.written).toBe(true)
        expect(output.privateArtifact.hash).toMatch(/^[a-f0-9]{64}$/)
    })

    it('preserves the loader exact-ID tie-break when public batch fields are identical', async () => {
        const harness = makeDependencies()
        const tiedRecords = ['row-a', 'row-z'].map((batchRecordId) => ({
            siteId: SITE_ID,
            batchRecordId,
            batchId: 'same-public-batch',
            createdAt: '2026-08-27T10:00:00.000Z',
            messageCount: 0,
            notificationCount: 0,
            errorCount: 0,
            orphanCount: 0,
            correlationComplete: true,
        }))
        const tiedManifest = buildNewsletterRetentionManifest({
            siteId: SITE_ID,
            cutoff: CUTOFF,
            batches: tiedRecords,
        })
        const tiedEscrow = {
            version: NEWSLETTER_RETENTION_ESCROW_VERSION,
            siteId: tiedManifest.siteId,
            cutoff: tiedManifest.cutoff,
            policyVersion: tiedManifest.policyVersion,
            publicManifestHash: tiedManifest.hash,
            schemaFingerprint: 'a'.repeat(64),
            contentHash: 'b'.repeat(64),
            counts: { batches: 2, messages: 0, errors: 0, notifications: 0 },
        }
        harness.writeEscrowFileExclusive.mockImplementationOnce(async () => ({
            dryRun: true,
            policyVersion: tiedManifest.policyVersion,
            plan: {
                siteId: SITE_ID,
                cutoff: CUTOFF,
                policyVersion: tiedManifest.policyVersion,
                batchCount: 2,
                totals: { messageCount: 0, notificationCount: 0, errorCount: 0 },
                batches: [],
            },
            manifest: tiedManifest,
            escrow: tiedEscrow,
        } as NewsletterRetentionEscrowDryRunResult))
        vi.mocked(harness.database.newsletterBatch.findMany).mockResolvedValueOnce([
            {
                id: 'row-z',
                batchId: 'same-public-batch',
                created: new Date('2026-08-27T10:00:00.000Z'),
                _count: { NewslettersErrors: 0, NewslettersMessages: 0 },
            },
            {
                id: 'row-a',
                batchId: 'same-public-batch',
                created: new Date('2026-08-27T10:00:00.000Z'),
                _count: { NewslettersErrors: 0, NewslettersMessages: 0 },
            },
        ])

        const output = await executeNewsletterRetentionCli(
            [...baseArgs(), '--private-artifact-out', ARTIFACT_OUT_PATH, '--escrow-out', ESCROW_OUT_PATH],
            harness.dependencies,
        )

        const privateArtifact = harness.writeJsonFileExclusive.mock.calls[0][1] as {
            bindings: Array<{ manifestIndex: number; batchRecordId: string }>
        }
        expect(privateArtifact.bindings).toEqual([
            { manifestIndex: 0, batchRecordId: 'row-a' },
            { manifestIndex: 1, batchRecordId: 'row-z' },
        ])
        expect(JSON.stringify(output)).not.toContain('row-a')
        expect(JSON.stringify(output)).not.toContain('row-z')
    })

    it('rejects colliding file paths before reading evidence or candidates', async () => {
        const harness = makeDependencies()

        await expect(executeNewsletterRetentionCli([
            ...baseArgs(),
            '--manifest-out', MANIFEST_OUT_PATH,
            '--private-artifact-out', MANIFEST_OUT_PATH,
            '--escrow-out', ESCROW_OUT_PATH,
        ], harness.dependencies)).rejects.toThrow('newsletter retention file paths must be distinct')

        expect(harness.readJsonFile).not.toHaveBeenCalled()
        expect(harness.database.newsletterBatch.findMany).not.toHaveBeenCalled()
    })

    it('writes the private artifact first and never deletes it when the public manifest write fails', async () => {
        const harness = makeDependencies()
        harness.writeJsonFileExclusive
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('public write failed'))

        await expect(executeNewsletterRetentionCli([
            ...baseArgs(),
            '--manifest-out', MANIFEST_OUT_PATH,
            '--private-artifact-out', ARTIFACT_OUT_PATH,
            '--escrow-out', ESCROW_OUT_PATH,
        ], harness.dependencies)).rejects.toThrow('newsletter retention dry-run failed')

        expect(harness.writeJsonFileExclusive).toHaveBeenNthCalledWith(1, ARTIFACT_OUT_PATH, expect.any(Object), 0o600)
        expect(harness.writeJsonFileExclusive).toHaveBeenNthCalledWith(2, MANIFEST_OUT_PATH, expect.any(Object), 0o644)
    })

    it('requires all apply confirmations before reading files or touching the database', async () => {
        const harness = makeDependencies()
        const incomplete = [...baseArgs(), '--apply']

        await expect(executeNewsletterRetentionCli(incomplete, harness.dependencies)).rejects.toThrow(
            'apply requires manifest, private artifact, escrow, expected hashes, and tenant confirmation',
        )
        expect(harness.readJsonFile).not.toHaveBeenCalled()
        expect(harness.transaction).not.toHaveBeenCalled()
        expect(harness.createLockProvider).not.toHaveBeenCalled()
    })

    it('rejects tenant-confirmation mismatch before file reads', async () => {
        const { manifest, artifact, escrow } = makeApplyFiles()
        const harness = makeDependencies()
        const args = applyArgs(manifest.hash, artifact.hash, escrow.contentHash)
        args[args.indexOf('--confirm-site-id') + 1] = 'other-tenant'

        await expect(executeNewsletterRetentionCli(args, harness.dependencies)).rejects.toThrow(
            'apply tenant confirmation does not match siteId',
        )
        expect(harness.readJsonFile).not.toHaveBeenCalled()
    })

    it('rejects expected-hash mismatch before lock acquisition or transaction', async () => {
        const { manifest, artifact, escrow } = makeApplyFiles()
        const harness = makeDependencies({
            [EVIDENCE_PATH]: evidence,
            [MANIFEST_PATH]: manifest,
            [ARTIFACT_PATH]: artifact,
        })
        const args = applyArgs('0'.repeat(64), artifact.hash, escrow.contentHash)

        await expect(executeNewsletterRetentionCli(args, harness.dependencies)).rejects.toThrow(
            'newsletter retention expected hash confirmation failed',
        )
        expect(harness.createLockProvider).not.toHaveBeenCalled()
        expect(harness.transaction).not.toHaveBeenCalled()
    })

    it('applies only with exact confirmations and returns a privacy-safe receipt', async () => {
        const { manifest, artifact, escrow } = makeApplyFiles()
        const harness = makeDependencies({
            [EVIDENCE_PATH]: evidence,
            [MANIFEST_PATH]: manifest,
            [ARTIFACT_PATH]: artifact,
        })

        const output = await executeNewsletterRetentionCli(
            applyArgs(manifest.hash, artifact.hash, escrow.contentHash),
            harness.dependencies,
        )

        expect(output.mode).toBe('apply')
        expect(output.dryRun).toBe(false)
        expect(harness.readJsonFile).toHaveBeenNthCalledWith(1, EVIDENCE_PATH, 'public')
        expect(harness.readJsonFile).toHaveBeenNthCalledWith(2, MANIFEST_PATH, 'public')
        expect(harness.readJsonFile).toHaveBeenNthCalledWith(3, ARTIFACT_PATH, 'private')
        expect(harness.openVerifiedEscrowSource).toHaveBeenCalledWith(ESCROW_PATH)
        expect(harness.source.close).toHaveBeenCalledOnce()
        expect(harness.createLockProvider).toHaveBeenCalledOnce()
        expect(harness.transaction).toHaveBeenCalledOnce()
        expect(harness.release).toHaveBeenCalledOnce()
        expect(JSON.stringify(output)).not.toContain(privateRecord.batchRecordId)
        expect(JSON.stringify(output)).not.toContain('private-message-id')
    })

    it('uses the injected current time instead of trusting an evidence-file now field', async () => {
        const harness = makeDependencies()

        await expect(executeNewsletterRetentionCli(baseArgs(), harness.dependencies)).resolves.toMatchObject({ mode: 'dry-run' })
    })

    it.each([
        [['--unknown'], 'argument is unknown'],
        [[...baseArgs(), '--site-id', SITE_ID], 'argument is duplicated'],
        [[
            '--site-id', SITE_ID,
            '--cutoff', CUTOFF,
            '--evidence-file', EVIDENCE_PATH,
            '--max-batches', '1.5',
        ], 'numeric argument is invalid'],
        [[...baseArgs(), '--manifest-file', MANIFEST_PATH], 'apply-only arguments require --apply'],
        [[...baseArgs(), '--apply', '--manifest-out', MANIFEST_OUT_PATH], 'dry-run output arguments cannot be used with --apply'],
    ])('rejects malformed or cross-mode argv %#', async (argv, expected) => {
        const harness = makeDependencies()
        await expect(executeNewsletterRetentionCli(argv, harness.dependencies)).rejects.toThrow(expected)
        expect(harness.transaction).not.toHaveBeenCalled()
    })

    it('rejects stale or unhealthy DLQ evidence before candidate/database access', async () => {
        const staleHarness = makeDependencies({
            [EVIDENCE_PATH]: { ...evidence, dlq: { checkedAt: '2026-08-28T11:00:00.000Z', healthy: true } },
        })
        await expect(executeNewsletterRetentionCli(baseArgs(), staleHarness.dependencies)).rejects.toThrow(
            'newsletter retention DLQ evidence is stale',
        )
        expect(staleHarness.database.newsletterBatch.findMany).not.toHaveBeenCalled()

        const unhealthyHarness = makeDependencies({
            [EVIDENCE_PATH]: { ...evidence, dlq: { checkedAt: '2026-08-28T11:59:00.000Z', healthy: false } },
        })
        await expect(executeNewsletterRetentionCli(baseArgs(), unhealthyHarness.dependencies)).rejects.toThrow(
            'newsletter retention DLQ evidence is invalid',
        )
        expect(unhealthyHarness.database.newsletterBatch.findMany).not.toHaveBeenCalled()
    })
})

function applyArgs(manifestHash: string, artifactHash: string, escrowContentHash: string): string[] {
    return [
        ...baseArgs(),
        '--apply',
        '--manifest-file', MANIFEST_PATH,
        '--private-artifact-file', ARTIFACT_PATH,
        '--escrow-file', ESCROW_PATH,
        '--expected-manifest-hash', manifestHash,
        '--expected-artifact-hash', artifactHash,
        '--expected-escrow-content-hash', escrowContentHash,
        '--confirm-site-id', SITE_ID,
    ]
}

describe('newsletter retention CLI file safety', () => {
    it('writes exclusive JSON with requested mode and refuses overwrite', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'newsletter-retention-cli-'))
        temporaryDirectories.push(directory)
        const path = join(directory, 'private.json')

        await writeNewsletterRetentionJsonFileExclusive(path, { secret: 'private' }, 0o600)

        expect((await stat(path)).mode & 0o777).toBe(0o600)
        expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ secret: 'private' })
        await expect(writeNewsletterRetentionJsonFileExclusive(path, { secret: 'private' }, 0o600)).resolves.toBeUndefined()
        await expect(writeNewsletterRetentionJsonFileExclusive(path, { changed: true }, 0o600)).rejects.toThrow(
            'newsletter retention output file could not be created',
        )
        expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ secret: 'private' })
    })

    it('requires private files to be regular, owned, non-symlink files with no group/other access', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'newsletter-retention-cli-'))
        temporaryDirectories.push(directory)
        const privatePath = join(directory, 'private.json')
        const linkPath = join(directory, 'private-link.json')
        const hardLinkPath = join(directory, 'private-hard-link.json')
        await writeFile(privatePath, '{"ok":true}\n', { mode: 0o644 })

        await expect(readNewsletterRetentionJsonFile(privatePath, 'private')).rejects.toThrow(
            'newsletter retention private input file is invalid',
        )

        await chmod(privatePath, 0o600)
        await expect(readNewsletterRetentionJsonFile(privatePath, 'private')).resolves.toEqual({ ok: true })

        await link(privatePath, hardLinkPath)
        await expect(readNewsletterRetentionJsonFile(privatePath, 'private')).rejects.toThrow(
            'newsletter retention private input file is invalid',
        )

        await symlink(privatePath, linkPath)
        await expect(readNewsletterRetentionJsonFile(linkPath, 'private')).rejects.toThrow(
            'newsletter retention private input file is invalid',
        )
    })

    it('rejects symbolic links in parent components for reads and writes', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'newsletter-retention-cli-'))
        temporaryDirectories.push(directory)
        const realParent = join(directory, 'real-parent')
        const linkedParent = join(directory, 'linked-parent')
        await mkdir(realParent, { mode: 0o700 })
        await writeFile(join(realParent, 'input.json'), '{"ok":true}\n', { mode: 0o600 })
        await symlink(realParent, linkedParent)

        await expect(readNewsletterRetentionJsonFile(join(linkedParent, 'input.json'), 'private')).rejects.toThrow(
            'newsletter retention private input file is invalid',
        )
        await expect(writeNewsletterRetentionJsonFileExclusive(
            join(linkedParent, 'output.json'),
            { ok: true },
            0o600,
        )).rejects.toThrow('newsletter retention output file could not be created')
    })

    it('rejects empty, malformed, oversized, relative, and non-regular JSON inputs', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'newsletter-retention-cli-'))
        temporaryDirectories.push(directory)
        const emptyPath = join(directory, 'empty.json')
        const malformedPath = join(directory, 'malformed.json')
        const oversizedPath = join(directory, 'oversized.json')
        await writeFile(emptyPath, '')
        await writeFile(malformedPath, '{')
        await writeFile(oversizedPath, 'x'.repeat(1_048_577))

        await expect(readNewsletterRetentionJsonFile(emptyPath, 'public')).rejects.toThrow('public input file is invalid')
        await expect(readNewsletterRetentionJsonFile(malformedPath, 'public')).rejects.toThrow('public input file is invalid')
        await expect(readNewsletterRetentionJsonFile(oversizedPath, 'public')).rejects.toThrow('public input file is invalid')
        await expect(readNewsletterRetentionJsonFile('relative.json', 'public')).rejects.toThrow('must be an absolute path')
        await expect(readNewsletterRetentionJsonFile(`${directory}/nested/../empty.json`, 'public')).rejects.toThrow(
            'must be an absolute path',
        )
        await expect(readNewsletterRetentionJsonFile(directory, 'public')).rejects.toThrow('public input file is invalid')
    })
})
