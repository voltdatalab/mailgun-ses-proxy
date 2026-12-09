import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '../../lib/generated/index.js'
import { sealPlan } from '../../service/newsletter-retention-large-plan.js'
import { applyLargeJournalPart, JournalCommitUnknown, persistLargePlan, readLargeJournal,
    type JournalDatabase, type JournalTx, type ScopedPartMutation } from '../../service/newsletter-retention-large-journal.js'

// Compile-time compatibility without importing or opening a Prisma client.
type Compatible<T extends JournalDatabase> = T
export type PrismaInteractiveJournal = Compatible<PrismaClient>

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const created = new Date('2024-01-01T00:00:00Z'), siteId = 'site', batchId = 'campaign'
function fixture(manifest = 'manifest') {
    return sealPlan({ siteId, batchId, campaignSha256: hash(batchId), manifestSha256: hash(manifest),
        ghostStateSha256: hash('ghost-state'), databaseName: 'proxy', serverUuid: 'server', cutoffUtc: '2025-01-01T00:00:00.000Z',
        expected: { B: 1, M: 2, E: 0, N: 0 } }, {
        B: [{ id: 'b', siteId, batchId, created }], M: ['m1', 'm2'].map(id => ({ id, messageId: `ses:${id}`, newsletterBatchId: 'b', created })), E: [], N: []
    })
}

type Row = {
    planSha256: string; ordinal: number; siteId: string | null; batchId: string | null; entrySha256: string; bodyJson: string
    rowCount: number; status: string; createdAtUtc: Date; affectedRows: number | null; committedAtUtc: Date | null
}
// Row IDs are only unique within a table. Keep a colliding ID on a different
// table and parent in the model so scope is more than a count assertion.
const unrelated = 'E:other-parent:m1'
type State = { journal: Row[]; present: Set<string> }
const norm = (sql: TemplateStringsArray) => sql.join('?').replace(/\s+/g, ' ').trim()
type FakeTx = JournalTx & { mark(scope: Parameters<ScopedPartMutation<JournalTx>>[1]): number }
type Options = Parameters<JournalDatabase['$transaction']>[1]
const identityQuery = 'SELECT DATABASE() AS databaseName, @@server_uuid AS serverUuid'
const identity = { databaseName: 'proxy', serverUuid: 'server' }
const privateDriverError = () => Object.assign(Error('retention journal: private SQL', { cause: Error('private cause') }), { meta: 'private driver data' })

/** In-memory transactional model, not an SQL engine. Locking reads / exclusive
 * header insert acquire the model writer mutex BEFORE taking the working copy;
 * nonlocking reads see only committed state. Failed callbacks discard BOTH
 * staged business-row changes and receipts. No global-client mutation method. */
class Model implements JournalDatabase<FakeTx> {
    state: State = { journal: [], present: new Set(['B:b:b', 'M:b:m1', 'M:b:m2', unrelated]) }
    identityRows: unknown[] = [identity]
    transactions: { options: Options; sql: string[] }[] = []
    fault: '' | 'lateInsert' | 'sealReadback' | 'receiptWrite' | 'receiptReadback' | 'lostAck' | 'identityRead' = ''
    private tail: Promise<void> = Promise.resolve()
    async $transaction<T>(fn: (tx: FakeTx) => Promise<T>, options: Options) {
        expect(options.isolationLevel).toBe('RepeatableRead')
        const sql: string[] = []; this.transactions.push({ options, sql })
        let staged: State | undefined, release: (() => void) | undefined, closed = false
        const lock = async () => {
            if (staged) return
            const before = this.tail
            this.tail = new Promise(resolve => { release = resolve })
            await before
            staged = structuredClone(this.state)
        }
        const writable = () => {
            if (closed || !staged) throw Error('missing transaction lock')
            return staged
        }
        const tx: FakeTx = {
            $queryRaw: async <R>(template: TemplateStringsArray, ...v: unknown[]) => {
                const q = norm(template)
                sql.push(q)
                if (q === identityQuery) {
                    expect(v).toEqual([])
                    if (this.fault === 'identityRead') throw privateDriverError()
                    return this.identityRows as R
                }
                if (q.endsWith('FOR UPDATE')) {
                    expect(q).toBe('SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = ? AND ordinal = ? FOR UPDATE')
                    if (v[1] === 0) await lock()
                    const rows = writable().journal.filter(r => r.planSha256 === v[0] && r.ordinal === v[1]).map(r => ({ ...r }))
                    if (this.fault === 'receiptReadback' && rows[0]?.status === 'committed') rows[0].affectedRows = -1
                    return rows as R
                }
                if (q.startsWith('SELECT ordinal,')) {
                    expect(q).toBe('SELECT ordinal, entrySha256, rowCount, status, affectedRows, committedAtUtc FROM NewsletterRetentionLargeJournal WHERE planSha256 = ? AND ordinal > 0 ORDER BY ordinal ASC LOCK IN SHARE MODE')
                    return writable().journal.filter(r => r.planSha256 === v[0] && r.ordinal > 0).sort((a, b) => a.ordinal - b.ordinal) as R
                }
                expect(q).toBe('SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = ? ORDER BY ordinal ASC')
                const rows = (staged ?? this.state).journal.filter(r => r.planSha256 === v[0]).sort((a, b) => a.ordinal - b.ordinal).map(r => ({ ...r }))
                if (this.fault === 'sealReadback') rows.at(-1)!.bodyJson += '!'
                return rows as R
            },
            $executeRaw: async (template, ...v) => {
                const q = norm(template)
                sql.push(q)
                if (q.startsWith('INSERT INTO NewsletterRetentionLargeJournal')) {
                    expect(q).toContain('UTC_TIMESTAMP(3)')
                    const header = q.includes("'sealed'")
                    if (header) await lock()
                    const rows = writable().journal
                    const row = { planSha256: String(v[0]), ordinal: header ? 0 : Number(v[1]), siteId: header ? String(v[1]) : null,
                        batchId: header ? String(v[2]) : null, entrySha256: String(v[header ? 3 : 2]), bodyJson: String(v[header ? 4 : 3]),
                        rowCount: header ? 0 : Number(v[4]), status: header ? 'sealed' : 'pending', createdAtUtc: created, committedAtUtc: null, affectedRows: null }
                    if (rows.some(r => r.planSha256 === row.planSha256 && r.ordinal === row.ordinal || header && r.siteId === row.siteId && r.batchId === row.batchId)) throw Error('duplicate key')
                    if (row.ordinal === 2 && this.fault === 'lateInsert') throw Error('insert rejected')
                    rows.push(row); return 1
                }
                expect(q).toBe("UPDATE NewsletterRetentionLargeJournal SET status = 'committed', committedAtUtc = UTC_TIMESTAMP(3), affectedRows = ? WHERE planSha256 = ? AND ordinal = ? AND entrySha256 = ? AND rowCount = ? AND status = 'pending' AND committedAtUtc IS NULL AND affectedRows IS NULL")
                const [affected, sha, ordinal, digest, count] = v
                const row = writable().journal.find(r => r.planSha256 === sha && r.ordinal === ordinal && r.entrySha256 === digest && r.rowCount === count && r.status === 'pending' && r.affectedRows === null && r.committedAtUtc === null)
                if (!row || this.fault === 'receiptWrite') return 0
                Object.assign(row, { status: 'committed', committedAtUtc: created, affectedRows: affected }); return 1
            },
            mark(part) {
                const { parentId, table, rows } = JSON.parse(part.bodyJson)
                expect(parentId).toBe('b'); expect(JSON.parse(part.headerJson).scope.siteId).toBe(siteId)
                return (rows as string[][]).filter(([id]) => writable().present.delete(`${table}:${parentId}:${id}`)).length
            }
        }
        try {
            const result = await fn(tx)
            if (staged) this.state = staged
            if (this.fault === 'lostAck') throw privateDriverError()
            return result
        } finally { closed = true; release?.() }
    }
}
const mark: ScopedPartMutation<FakeTx> = (tx, part) => Promise.resolve(tx.mark(part))

describe('large journal (offline)', () => {
    it('declares one additive InnoDB table with the uniqueness constraints modeled below', () => {
        const ddl = readFileSync('prisma/migrations/20261209120000_add_newsletter_retention_large_journal/migration.sql', 'utf8')
            .replace(/--[^\n]*/g, '').trim()
        expect(ddl.split(';').filter(s => s.trim())).toHaveLength(1)
        expect(ddl).toMatch(/^CREATE TABLE `NewsletterRetentionLargeJournal`/)
        expect(ddl).toMatch(/ENGINE=InnoDB\b/)
        expect(ddl).toContain('PRIMARY KEY (`planSha256`, `ordinal`)')
        expect(ddl).toContain('UNIQUE INDEX `uq_retention_large_campaign` (`siteId`, `batchId`)')
        expect(ddl).toMatch(/`ordinal` > 0 AND [^\n]*`rowCount` BETWEEN 1 AND 500 AND/)
    })
    it.each([
        { problem: 'wrong database', rows: [{ ...identity, databaseName: 'Proxy' }] },
        { problem: 'wrong server', rows: [{ ...identity, serverUuid: 'other' }] },
        { problem: 'null database', rows: [{ ...identity, databaseName: null }] },
        { problem: 'missing UUID', rows: [{ databaseName: 'proxy' }] },
        { problem: 'missing identity', rows: [] },
        { problem: 'ambiguous identity', rows: [identity, identity] }
    ])('refuses writes and nonempty independent readback: $problem', async ({ rows }) => {
        const db = new Model(), plan = fixture(), mutate = vi.fn(mark)
        db.identityRows = rows
        await expect(persistLargePlan(db, plan)).rejects.toThrow('instance binding mismatch')
        expect(db.transactions.at(-1)?.sql).toEqual([identityQuery]); expect(db.state.journal).toEqual([])
        db.identityRows = [identity]; await persistLargePlan(db, plan)
        db.identityRows = rows; const before = structuredClone(db.state)
        await expect(applyLargeJournalPart(db, plan, 1, mutate)).rejects.toThrow('instance binding mismatch')
        expect(db.transactions.at(-1)?.sql).toEqual([identityQuery]); expect(mutate).not.toHaveBeenCalled()
        const observer = new Model(); observer.state = before; observer.identityRows = rows
        await expect(readLargeJournal(observer, plan.planSha256)).rejects.toThrow('instance binding mismatch')
        // Without a header there is no authoritative identity or rollback proof.
        expect(await readLargeJournal(observer, hash('absent'))).toBeNull()
        expect(db.state).toEqual(before)
    })
    it('sets explicit acquisition and run budgets around all checks and mutations', async () => {
        const db = new Model(), plan = fixture()
        await persistLargePlan(db, plan); await applyLargeJournalPart(db, plan, 1, mark); await readLargeJournal(db, plan.planSha256)
        expect(db.transactions).toHaveLength(3)
        for (const [i, { options, sql }] of db.transactions.entries()) {
            expect(options.maxWait).toBeGreaterThan(0); expect(options.timeout).toBeGreaterThan(0)
            expect(options.maxWait + options.timeout).toBeLessThanOrEqual(i === 1 ? 8_000 : 120_000)
            expect(sql).toContain(identityQuery)
        }
    })
    it('rejects a transaction provider that returns without running its callback', async () => {
        const db: JournalDatabase<FakeTx> = { $transaction: async <T>() => undefined as T }
        const plan = fixture(), fn = vi.fn(mark)
        await expect(persistLargePlan(db, plan)).rejects.toThrow('write callback did not finish')
        await expect(applyLargeJournalPart(db, plan, 1, fn)).rejects.toThrow('write callback did not finish')
        await expect(readLargeJournal(db, plan.planSha256)).rejects.toThrow('read callback did not finish')
        expect(fn).not.toHaveBeenCalled()
    })
    it('does not expose driver or adapter errors, including forged journal messages', async () => {
        const db = new Model(), plan = fixture(), fn = vi.fn(mark); await persistLargePlan(db, plan)
        const checkError = async (result: Promise<unknown>, message: string) => {
            await expect(result).rejects.toThrow(`retention journal: ${message}`)
            await expect(result).rejects.not.toHaveProperty('cause'); await expect(result).rejects.not.toHaveProperty('meta')
            await expect(result).rejects.not.toThrow('private')
        }
        await checkError(applyLargeJournalPart(db, plan, 1, async () => { throw privateDriverError() }), 'write failed')
        db.fault = 'identityRead'
        await checkError(applyLargeJournalPart(db, plan, 1, fn), 'write failed'); expect(fn).not.toHaveBeenCalled()
        await checkError(readLargeJournal(db, plan.planSha256), 'read failed')
    })
    it('persists exact sealed bytes and rejects competing manifests and duplicate inserts', async () => {
        const db = new Model(), plan = fixture(), other = fixture('competing')
        expect(await readLargeJournal(db, plan.planSha256)).toBeNull()
        const race = await Promise.allSettled([persistLargePlan(db, plan), persistLargePlan(db, other)])
        expect(race.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
        await expect(persistLargePlan(db, plan)).rejects.toThrow('write failed')
        expect(await readLargeJournal(db, plan.planSha256)).toEqual({ plan, receipts: [], nextOrdinal: 1 })
        expect(await readLargeJournal(db, other.planSha256)).toBeNull()
    })
    it.each(['lateInsert', 'sealReadback'] as const)('rolls back the entire seal on %s', async fault => {
        const db = new Model(); db.fault = fault
        await expect(persistLargePlan(db, fixture())).rejects.toThrow()
        expect(db.state.journal).toEqual([])
    })
    it('locks the exact scope, processes in order, and returns identical receipts without double-running', async () => {
        const db = new Model(), plan = fixture(), fn = vi.fn(mark)
        await persistLargePlan(db, plan)
        await expect(applyLargeJournalPart(db, plan, 2, fn)).rejects.toThrow('previous part')
        expect(fn).not.toHaveBeenCalled()
        const [first, duplicate] = await Promise.all([applyLargeJournalPart(db, plan, 1, fn), applyLargeJournalPart(db, plan, 1, fn)])
        expect(first.outcome).toBe('committed'); expect(duplicate).toEqual({ outcome: 'alreadyCommitted', receipt: first.receipt })
        expect(fn).toHaveBeenCalledTimes(1); expect(first.receipt).toMatchObject({ ordinal: 1, affectedRows: 2, partSha256: plan.parts[0].partSha256 })
        expect(db.state.present).toEqual(new Set(['B:b:b', unrelated]))
        const final = await applyLargeJournalPart(db, plan, 2, fn)
        expect(await readLargeJournal(db, plan.planSha256)).toEqual({ plan, nextOrdinal: null, receipts: [first.receipt, final.receipt] })
        expect(db.state.present).toEqual(new Set([unrelated]))
        await expect(persistLargePlan(db, fixture('after-completion'))).rejects.toThrow('write failed')
    })
    it.each(['badCount', 'receiptWrite', 'receiptReadback', 'exception'] as const)('rolls back scoped mutations and receipt on %s', async fault => {
        const db = new Model(), plan = fixture(); await persistLargePlan(db, plan)
        const before = structuredClone(db.state)
        if (fault === 'receiptWrite' || fault === 'receiptReadback') db.fault = fault
        await expect(applyLargeJournalPart(db, plan, 1, async (tx, part) => {
            const actual = tx.mark(part)
            if (fault === 'exception') throw Error('adapter failed')
            return fault === 'badCount' ? actual - 1 : actual
        })).rejects.toThrow()
        expect(db.state).toEqual(before)
    })
    it.each(['bodyJson', 'entrySha256', 'rowCount', 'binding', 'missing', 'invalidPlan'] as const)('refuses %s drift before mutation', async field => {
        const db = new Model(), plan = fixture(), fn = vi.fn(mark); await persistLargePlan(db, plan)
        if (field === 'binding') db.state.journal[0].batchId += 'other'
        else if (field === 'missing') db.state.journal.splice(1, 1)
        else if (field === 'invalidPlan') plan.parts[0].rowCount++
        else if (field === 'rowCount') db.state.journal[1].rowCount++
        else db.state.journal[1][field] += '!'
        await expect(applyLargeJournalPart(db, plan, 1, fn)).rejects.toThrow(); expect(fn).not.toHaveBeenCalled()
    })
    it('does not retry lost commit acknowledgement; independent read reconciles the exact receipt', async () => {
        const db = new Model(), plan = fixture(), fn = vi.fn(mark); await persistLargePlan(db, plan)
        db.fault = 'lostAck'
        const result = applyLargeJournalPart(db, plan, 1, fn)
        await expect(result).rejects.toBeInstanceOf(JournalCommitUnknown)
        await expect(result).rejects.toMatchObject({ planSha256: plan.planSha256, ordinal: 1 })
        await expect(result).rejects.not.toHaveProperty('cause'); await expect(result).rejects.not.toHaveProperty('meta')
        db.fault = ''; expect(fn).toHaveBeenCalledTimes(1)
        expect(await readLargeJournal(db, plan.planSha256)).toMatchObject({ nextOrdinal: 2, receipts: [{ ordinal: 1, affectedRows: 2 }] })
        expect(db.state.present).toEqual(new Set(['B:b:b', unrelated]))
    })
    it('refuses a provider replay after the first callback rolled back', async () => {
        const model = new Model(), plan = fixture(); await persistLargePlan(model, plan)
        const before = structuredClone(model.state)
        const retrying: JournalDatabase<FakeTx> = {
            async $transaction(fn, options) {
                try { return await model.$transaction(fn, options) } catch { return model.$transaction(fn, options) }
            }
        }
        const mutate = vi.fn(async () => { throw privateDriverError() })
        await expect(applyLargeJournalPart(retrying, plan, 1, mutate)).rejects.toThrow('transaction replay refused')
        expect(mutate).toHaveBeenCalledTimes(1); expect(model.state).toEqual(before)
        expect(model.transactions.at(-1)?.sql).toEqual([])
    })
    it('rejects inconsistent receipt history during readback', async () => {
        const db = new Model(), plan = fixture(); await persistLargePlan(db, plan)
        Object.assign(db.state.journal[2], { status: 'committed', affectedRows: 1, committedAtUtc: created })
        await expect(readLargeJournal(db, plan.planSha256)).rejects.toThrow('non-prefix receipt')
        const fn = vi.fn(mark)
        await expect(applyLargeJournalPart(db, plan, 1, fn)).rejects.toThrow('invalid receipt prefix')
        expect(fn).not.toHaveBeenCalled()
    })
})
