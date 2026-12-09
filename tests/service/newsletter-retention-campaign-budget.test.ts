import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import type { PrismaClient } from '../../lib/generated/index.js'
import { runSingleCampaign } from '../../service/newsletter-retention-single-campaign'
import { writerTimeoutMs } from '../../service/newsletter-retention-campaign-budget.mjs'

const counts = { batches: 4, messages: 2762, errors: 0, notifications: 7034 }
const old = new Date('2020-01-01T00:00:00Z'), sha = (s: string) => createHash('sha256').update(s).digest('hex')
const scope = { siteId: 'site', campaignSha256: sha('campaign'), databaseName: 'fixture', serverUuid: 'fixture-server', expected: counts }
const batches = Array.from({length: counts.batches}, (_, i) => ({ id: `p${i}`, siteId: 'site', batchId: 'campaign', created: old }))
const messages = Array.from({length: counts.messages}, (_, i) => ({ id: `m${i}`, messageId: `ses${i}`, newsletterBatchId: batches[i % batches.length].id, toEmail: `r${i}@example.invalid`, created: old }))
const notifications = Array.from({length: counts.notifications}, (_, i) => ({ id: `n${i}`, notificationId: `event${i}`, messageId: messages[i % messages.length].messageId, type: i < messages.length ? 'delivered' : 'opened', timestamp: old, created: old }))
const ghost = { recipients: messages.map(m => ({ digest: sha(m.toEmail), deliveredAt: old.toISOString(), failedAt: null, openedAt: old.toISOString() })), totals: { recipients: messages.length, delivered: messages.length, failed: 0, opened: messages.length } }

type Row = Record<string, string | Date>
type Where = { [key: string]: string | Date | null | { in: string[] } | Where[] }
function predicate(where: Where): (row: Row) => boolean {
    const checks = Object.entries(where).map(([k, v]) => {
        if (k === 'OR' && Array.isArray(v)) { const subs = v.map(predicate); return (r: Row) => subs.some(f => f(r)) }
        if (v instanceof Date) return (r: Row) => Number(r[k]) === Number(v)
        if (v === null || typeof v === 'string') return (r: Row) => r[k] === v
        if (!Array.isArray(v)) { const set = new Set(v.in); return (r: Row) => set.has(String(r[k])) }
        throw new Error('unsupported fixture predicate')
    })
    return row => checks.every(f => f(row))
}

// No DB, sleep or global clock: stage mutations on a private copy and publish only if
// the real campaign callback resolves. Virtual elapsed time is not a MySQL measurement.
function fixture(perDeleteMs: number, legacy = false, wrongCount = false) {
    const state = { newsletterBatch: [...batches, { ...batches[0], id: 'outside', batchId: 'other' }], newsletterMessages: messages,
        newsletterErrors: [] as Row[], newsletterNotifications: notifications, systemMails: [] as Row[], newsletterNotificationOrphan: [] as Row[] }
    let committed: Record<keyof typeof state, Row[]> = structuredClone(state)
    const calls: { reader: boolean; timeout: number }[] = [], deletedParents: string[] = []
    const client = (reader: boolean) => ({ async $transaction(cb: (tx: object) => Promise<unknown>, opts: { timeout: number; maxWait: number; isolationLevel: string }) {
        expect(opts).toMatchObject({ isolationLevel: 'Serializable', maxWait: 5000 })
        calls.push({reader, timeout: opts.timeout}); const draft = structuredClone(committed); let elapsed = 0
        const tables = Object.fromEntries((Object.keys(draft) as (keyof typeof state)[]).map(k => [k, {
            findMany: ({where, take}: {where: Where; take: number}) => draft[k].filter(predicate(where)).slice(0,take),
            count: ({where}: {where: Where}) => draft[k].filter(predicate(where)).length,
            deleteMany: ({where}: {where: Where}) => {
                expect(reader).toBe(false); elapsed += perDeleteMs
                if (elapsed >= (legacy ? 30_000 : opts.timeout)) throw new Error('simulated interactive transaction expiry')
                const match = predicate(where), n = draft[k].length
                draft[k] = draft[k].filter(r => !match(r)); const count = n - draft[k].length
                if (k === 'newsletterBatch') deletedParents.push(String(where.id))
                return { count: wrongCount && k === 'newsletterNotifications' && deletedParents.length === 2 ? count + 1 : count }
            },
        }]))
        const result = await cb({ ...tables, $queryRaw(parts: TemplateStringsArray) {
            const sql = parts.join('?')
            if (sql.includes('CONNECTION_ID()')) return [{db: 'fixture', version: '8.4.7', sessionId: reader ? 2 : 1, cutoffMs: Date.UTC(2025,0,1)}]
            if (sql.includes('@@server_uuid')) return [{identity: 'fixture-server'}]
            if (sql.includes('information_schema.TABLES')) return Array.from({length:5}, () => ({engine:'InnoDB'}))
            if (sql.includes('SELECT batchId')) return [{batchId: 'campaign'}]
            throw new Error('unsupported fixture query')
        } })
        if (!reader) committed = draft
        return result
    } }) as unknown as PrismaClient
    return { calls, deletedParents, rows: () => committed, run: () => runSingleCampaign({scope, proxy:client(false), readback:client(true), readGhost:async () => ghost, apply:true, ghostSource:'snapshot-file'}) }
}

test('budget scales independently with parents and children, retaining a floor and a hard cap', () => {
    const small = { batches: 1, messages: 480, errors: 0, notifications: 1311 }
    expect(writerTimeoutMs(small, true)).toBe(30_000)
    expect(writerTimeoutMs({ ...small, batches: 2 }, true)).toBe(60_000)
    expect(writerTimeoutMs({ ...small, notifications: 4000 }, true)).toBe(90_000)
    expect(writerTimeoutMs({ ...small, notifications: 20_000 }, true)).toBe(120_000)
    expect(writerTimeoutMs(counts, false)).toBe(30_000)
})

test('same interleaved four-parent campaign: legacy budget expires after DML; scoped budget allows commit and independent readback', async () => {
    const before = fixture(2500, true), original = structuredClone(before.rows())
    await expect(before.run()).rejects.toThrow(/^delete_failed$/)
    expect(before.deletedParents).toEqual(['p0','p1']); expect(before.rows()).toEqual(original); expect(before.calls).toHaveLength(1)
    const after = fixture(2500)
    await expect(after.run()).resolves.toEqual({state:'committed_proxy_verified_ghost_pending', counts})
    expect(after.deletedParents).toEqual(['p0','p1','p2','p3'])
    expect(after.calls).toEqual([{reader:false, timeout:120_000},{reader:true, timeout:30_000}])
    expect(after.rows().newsletterBatch.map(b => b.id)).toEqual(['outside'])
    expect(after.rows().newsletterMessages).toHaveLength(0); expect(after.rows().newsletterNotifications).toHaveLength(0)
})

test.each([[8000,false],[0,true]] as const)('bounded expiry or affected-count mismatch discards earlier parents: %s ms, mismatch %s', async (ms, mismatch) => {
    const f = fixture(ms, false, mismatch), original = structuredClone(f.rows())
    await expect(f.run()).rejects.toThrow(/^delete_failed$/)
    expect(f.deletedParents.length).toBeGreaterThan(0); expect(f.rows()).toEqual(original); expect(f.calls).toHaveLength(1)
})
