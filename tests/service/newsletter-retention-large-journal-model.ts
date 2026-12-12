import { createHash } from 'node:crypto'
import { expect } from 'vitest'
import { Prisma } from '../../lib/generated/index.js'
import { sealAttestedPlan, sealPlan } from '../../service/newsletter-retention-large-plan.js'
import type { JournalDatabase, JournalTx, ScopedPartMutation } from '../../service/newsletter-retention-large-journal.js'

export const hash = (s: string) => createHash('sha256').update(s).digest('hex')
export const created = new Date('2024-01-01T00:00:00Z'), siteId = 'site', batchId = 'campaign'
export function fixture(manifest = 'manifest', ghost = hash('ghost-state'), scope = {siteId, batchId}, attested = false) {
    return (attested ? sealAttestedPlan : sealPlan)({ ...scope, campaignSha256: hash(scope.batchId), manifestSha256: hash(manifest),
        ghostStateSha256: ghost, databaseName: 'proxy', serverUuid: 'server', cutoffUtc: '2025-01-01T00:00:00.000Z',
        expected: { B: 1, M: 2, E: 0, N: 0 } }, {
        B: [{ id: 'b', ...scope, created }], M: ['m1', 'm2'].map(id => ({ id, messageId: `ses:${id}`, newsletterBatchId: 'b', created, digest: hash('one recipient') })), E: [], N: []
    })
}

type Row = {
    planSha256: string; ordinal: number; siteId: string | null; batchId: string | null; entrySha256: string; bodyJson: string
    rowCount: number; status: string; stateVersion: number; finalEvidenceJson: string | null; createdAtUtc: Date; affectedRows: number | null; committedAtUtc: Date | null
}
// Row IDs are only unique within a table. Keep a colliding ID on a different
// table and parent in the model so scope is more than a count assertion.
export const unrelated = 'E:other-parent:m1'
type State = { journal: Row[]; present: Set<string> }
const norm = (sql: TemplateStringsArray) => sql.join('?').replace(/\s+/g, ' ').trim()
export type FakeTx = JournalTx & { mark(scope: Parameters<ScopedPartMutation<JournalTx>>[1]): number }
export type Options = Parameters<JournalDatabase['$transaction']>[1]
export const identityQuery = 'SELECT DATABASE() AS databaseName, @@server_uuid AS serverUuid'
export const identity = { databaseName: 'proxy', serverUuid: 'server' }
export const privateDriverError = () => Object.assign(Error('retention journal: private SQL', { cause: Error('private cause') }), { meta: 'private driver data' })

/** In-memory transactional model, not an SQL engine. Locking reads / exclusive
 * header insert acquire the model writer mutex BEFORE taking the working copy;
 * nonlocking reads see only committed state. Failed callbacks discard BOTH
 * staged business-row changes and receipts. No global-client mutation method. */
export class Model implements JournalDatabase<FakeTx> {
    state: State = { journal: [], present: new Set(['B:b:b', 'M:b:m1', 'M:b:m2', unrelated]) }
    identityRows: unknown[] = [identity]
    sessionId = BigInt(1)
    now = new Date()
    attempted?: (kind: string) => void
    holdingClaim?: (kind: string) => Promise<void>
    timeout = 50
    mdlTimeout = 31536000
    ignoreMdlSet = false
    isolationLevel = 'REPEATABLE-READ'
    readOnly = 0
    ignoreSet = false
    absentResidual?: (table: string, field: string) => boolean
    probes: [string, string, string[]][] = []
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
                if (q === 'SELECT UTC_TIMESTAMP(3) AS at') return [{at:this.now}] as R
                if (q.startsWith('SELECT CONNECTION_ID() AS id, @@global.read_only AS ro,')) return [{id:this.sessionId,ro:this.readOnly,iso:this.isolationLevel,
                    db:identity.databaseName,uuid:identity.serverUuid,mdl:this.mdlTimeout,lk:this.timeout}] as R
                if (q === 'SELECT UTC_TIMESTAMP(3) AS nowUtc') return [{ nowUtc:this.now }] as R
                if (q === 'SELECT ordinal FROM NewsletterRetentionLargeJournal LIMIT 0') return [] as R
                if (q.startsWith('SELECT c.COLUMN_NAME AS col,')) return ['planSha256','entrySha256','status','siteId','batchId']
                    .map((col,i) => ({ col, coll:i < 3 ? 'ascii_bin' : 'utf8mb4_unicode_ci', engine:'InnoDB' })) as R
                if (q.includes('@@session.innodb_lock_wait_timeout')) return [{ sessionId:this.sessionId, lockSeconds:this.timeout, mdlSeconds:this.mdlTimeout,
                    isolationLevel:this.isolationLevel, readOnly:this.readOnly, nowUtc:this.now }] as R
                if (q.startsWith('SELECT ? FROM ? LIMIT 0')) return [] as R
                if (q === 'SELECT id FROM ? WHERE ? LIMIT 1') {
                    const sql = Prisma.sql(template, ...v as never[])
                    const table = /SELECT id FROM `([a-zA-Z]+)`/.exec(sql.sql)![1]
                    const field = /WHERE `([a-zA-Z]+)` IN/.exec(sql.sql)?.[1] ?? 'siteId,batchId'
                    expect(sql.sql.match(/CONVERT\(UNHEX\(\?\) USING utf8mb4\) COLLATE `utf8mb4_unicode_ci`/g)).toHaveLength(sql.values.length)
                    this.probes.push([table, field, sql.values.map(v => Buffer.from(String(v),'hex').toString('utf8'))])
                    return (this.absentResidual?.(table,field) ? [{id:'late'}] : []) as R
                }
                if (q.startsWith('SELECT c.TABLE_NAME AS tbl,')) {
                    const columns = {NewsletterBatch:['id','siteId','batchId'],NewsletterMessages:['id','messageId','newsletterBatchId'],
                        NewsletterErrors:['id','messageId','newsletterBatchId'],NewsletterNotifications:['id','messageId','notificationId'],
                        NewsletterNotificationOrphan:['notificationId','messageId'],SystemMails:['messageId'],NewsletterRetentionLargeJournal:['siteId','batchId']}
                    return Object.entries(columns).flatMap(([tbl,ns]) => ns.map(col => ({ tbl,col,coll:'utf8mb4_unicode_ci' }))) as R
                }
                if (q === 'SELECT CONNECTION_ID() AS sessionId, UTC_TIMESTAMP(3) AS nowUtc, @@global.read_only AS readOnly') {
                    return [{ sessionId: this.sessionId, nowUtc: this.now, readOnly: 0 }] as R
                }
                if (q === identityQuery) {
                    expect(v).toEqual([])
                    if (this.fault === 'identityRead') throw privateDriverError()
                    return this.identityRows as R
                }
                if (q.endsWith('FOR UPDATE')) {
                    expect(q).toBe('SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(? USING ascii) COLLATE ascii_bin AND ordinal = ? FOR UPDATE')
                    if (v[1] === 0) await lock()
                    const rows = writable().journal.filter(r => r.planSha256 === v[0] && r.ordinal === v[1]).map(r => ({ ...r }))
                    if (this.fault === 'receiptReadback' && rows[0]?.status === 'committed') rows[0].affectedRows = -1
                    return rows as R
                }
                if (q.endsWith('AND ordinal IN (0, ?) ORDER BY ordinal ASC')) {
                    expect(q).toBe('SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(? USING ascii) COLLATE ascii_bin AND ordinal IN (0, ?) ORDER BY ordinal ASC')
                    return this.state.journal.filter(r => r.planSha256 === v[0] && (r.ordinal === 0 || r.ordinal === v[1])).sort((a,b) => a.ordinal-b.ordinal) as R
                }
                if (q.startsWith('SELECT ordinal,') && q.endsWith('ORDER BY ordinal ASC')) {
                    expect(q).toBe('SELECT ordinal, entrySha256, rowCount, status, affectedRows, committedAtUtc FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(? USING ascii) COLLATE ascii_bin AND ordinal > 0 ORDER BY ordinal ASC')
                    return this.state.journal.filter(r => r.planSha256 === v[0] && r.ordinal > 0).sort((a,b) => a.ordinal-b.ordinal) as R
                }
                if (q.startsWith('SELECT ordinal,')) {
                    expect(q).toBe('SELECT ordinal, entrySha256, rowCount, status, affectedRows, committedAtUtc FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(? USING ascii) COLLATE ascii_bin AND ordinal > 0 ORDER BY ordinal ASC LOCK IN SHARE MODE')
                    return writable().journal.filter(r => r.planSha256 === v[0] && r.ordinal > 0).sort((a, b) => a.ordinal - b.ordinal) as R
                }
                expect(q).toBe('SELECT * FROM NewsletterRetentionLargeJournal WHERE planSha256 = CONVERT(? USING ascii) COLLATE ascii_bin ORDER BY ordinal ASC')
                const rows = (staged ?? this.state).journal.filter(r => r.planSha256 === v[0]).sort((a, b) => a.ordinal - b.ordinal).map(r => ({ ...r }))
                if (this.fault === 'sealReadback') rows.at(-1)!.bodyJson += '!'
                return rows as R
            },
            $executeRaw: async (template, ...v) => {
                const q = norm(template)
                sql.push(q)
                if (q === 'SET SESSION innodb_lock_wait_timeout = 1, SESSION lock_wait_timeout = 1' || q === 'SET SESSION lock_wait_timeout = 1') {
                    if (q.includes('innodb_lock_wait_timeout') && !this.ignoreSet) this.timeout = 1
                    if (!this.ignoreMdlSet) this.mdlTimeout = 1
                    return 0
                }
                if (q.startsWith('INSERT INTO NewsletterRetentionLargeJournal')) {
                    expect(q).toContain('UTC_TIMESTAMP(3)')
                    const status = q.includes('siteId, batchId') ? String(v[5]) : 'pending'
                    const header = status !== 'pending'
                    if (header) { this.attempted?.(status); await lock(); await this.holdingClaim?.(status) }
                    const rows = writable().journal
                    const row = { planSha256: String(v[0]), ordinal: header ? 0 : Number(v[1]), siteId: header ? String(v[1]) : null,
                        batchId: header ? String(v[2]) : null, entrySha256: String(v[header ? 3 : 2]), bodyJson: String(v[header ? 4 : 3]),
                        rowCount: header ? 0 : Number(v[4]), status, stateVersion: 0, finalEvidenceJson: null, createdAtUtc: created, committedAtUtc: null, affectedRows: null }
                    if (rows.some(r => r.planSha256 === row.planSha256 && r.ordinal === row.ordinal || header && r.siteId === row.siteId && r.batchId === row.batchId)) throw Object.assign(Error('private duplicate key'), { code:'P2010', meta:{driverAdapterError:{cause:{originalCode:'1062'}}} })
                    if (row.ordinal === 2 && this.fault === 'lateInsert') throw Error('insert rejected')
                    rows.push(row); return 1
                }
                if (q.includes('stateVersion = stateVersion + 1')) {
                    const close = q.includes("SET status = 'closed'")
                    const [sha, from, version] = close ? [v[1], 'open', v[2]] : v.slice(1)
                    const row = writable().journal.find(r => r.planSha256 === sha && r.ordinal === 0 && r.status === from && r.stateVersion === version)
                    if (!row) return 0
                    if (close) { row.finalEvidenceJson = String(v[0]); row.committedAtUtc = this.now }
                    row.status = close ? 'closed' : String(v[0]); row.stateVersion++; return 1
                }
                expect(q).toBe("UPDATE NewsletterRetentionLargeJournal SET status = 'committed', committedAtUtc = UTC_TIMESTAMP(3), affectedRows = ? WHERE planSha256 = CONVERT(? USING ascii) COLLATE ascii_bin AND ordinal = ? AND entrySha256 = CONVERT(? USING ascii) COLLATE ascii_bin AND rowCount = ? AND status = CONVERT('pending' USING ascii) COLLATE ascii_bin AND committedAtUtc IS NULL AND affectedRows IS NULL")
                const [affected, sha, ordinal, digest, count] = v
                const row = writable().journal.find(r => r.planSha256 === sha && r.ordinal === ordinal && r.entrySha256 === digest && r.rowCount === count && r.status === 'pending' && r.affectedRows === null && r.committedAtUtc === null)
                if (!row || this.fault === 'receiptWrite') return 0
                Object.assign(row, { status: 'committed', committedAtUtc: created, affectedRows: affected }); return 1
            },
            mark(part) {
                const { parentId, table, rows } = JSON.parse(part.bodyJson)
                expect(JSON.parse(part.headerJson).parents.map((p: {parentId:string}) => p.parentId)).toContain(parentId)
                expect(JSON.parse(part.headerJson).scope.siteId).toBe(siteId)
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
export const mark: ScopedPartMutation<FakeTx> = (tx, part) => Promise.resolve(tx.mark(part))
