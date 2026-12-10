import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runBatch } from '../../scripts/retention-batch.mjs'
import { expect, test, vi } from 'vitest'
import type { PrismaClient } from '../../lib/generated/index.js'
import { runSingleCampaign } from '../../service/newsletter-retention-single-campaign'
import { campaignErrorFrom, campaignFailure } from '../../service/newsletter-retention-diagnostic.mjs'
import { campaignFits, writerTimeoutMs } from '../../service/newsletter-retention-campaign-budget.mjs'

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

type Table = 'newsletterBatch' | 'newsletterMessages' | 'newsletterErrors' | 'newsletterNotifications' | 'systemMails' | 'newsletterNotificationOrphan'
type State = Record<Table, Row[]>
type Options = {
    claimFailure?: unknown; reservationRows?: unknown; small?: boolean; perDeleteMs?: number; legacy?: boolean; wrongCount?: boolean
    beforeProof?: (draft: State, reader: boolean) => void; afterCommit?: () => void; atGhost?: () => void
}
// Publish only a resolved writer callback. Virtual DML cost is not a MySQL measurement.
function fixture(opts: Options = {}) {
    const parents = opts.small ? batches.slice(0, 2) : batches
    const selected = opts.small ? messages.slice(0, 2) : messages
    const errors = opts.small ? [{ ...selected[0], id: 'error', messageId: 'failed-attempt' }] : []
    const events = opts.small ? notifications.slice(0, 2) : notifications
    const expected = {batches:parents.length, messages:selected.length, errors:errors.length, notifications:events.length}
    const snapshot = opts.small ? {recipients:ghost.recipients.slice(0,2), totals:{recipients:2, delivered:2, failed:0, opened:2}} : ghost
    let committed: State = structuredClone({ newsletterBatch: [...parents, { ...parents[0], id: 'outside', batchId: 'other' }], newsletterMessages: selected,
        newsletterErrors: errors, newsletterNotifications: events, systemMails: [], newsletterNotificationOrphan: [] })
    const calls: { reader: boolean; timeout: number }[] = [], deletedParents: string[] = []
    const proofs = { writer: [] as string[], reader: [] as string[] }
    let dml = 0, reserved = false
    const client = (reader: boolean) => ({ async $transaction(cb: (tx: object) => Promise<unknown>, txOpts: { timeout: number; maxWait: number; isolationLevel: string }) {
        expect(txOpts).toMatchObject({ isolationLevel: 'Serializable', maxWait: 5000 })
        calls.push({reader, timeout: txOpts.timeout}); const draft = structuredClone(committed); let elapsed = 0
        if (reader) opts.beforeProof?.(draft, true)
        const tables = Object.fromEntries((Object.keys(draft) as Table[]).map(k => [k, {
            findMany: ({where, take}: {where: Where; take: number}) => draft[k].filter(predicate(where)).slice(0,take),
            // Deliberately no `count` delegate. All existence probes must use
            // just one predicate (except exact tenant/campaign) and project only id.
            findFirst: ({where, select}: {where: Where; select: unknown}) => {
                expect(select).toEqual({id:true}); expect(where).not.toHaveProperty('OR')
                if (!('siteId' in where)) expect(Object.keys(where)).toHaveLength(1)
                for (const value of Object.values(where)) if (value && typeof value === 'object' && 'in' in value) {
                    expect(value.in.length).toBeGreaterThan(0); expect(value.in.length).toBeLessThanOrEqual(1000)
                }
                if (dml || reader) proofs[reader ? 'reader' : 'writer'].push(`${k}:${JSON.stringify(where)}`)
                const row = draft[k].find(predicate(where)); return row ? {id:row.id} : null
            },
            deleteMany: ({where}: {where: Where}) => {
                expect(reader).toBe(false); dml++; elapsed += opts.perDeleteMs ?? 0
                if (elapsed >= (opts.legacy ? 30_000 : txOpts.timeout)) throw Object.assign(new Error('campaign_budget_exceeded'), {code:'P2028'})
                const match = predicate(where), n = draft[k].length
                draft[k] = draft[k].filter(r => !match(r)); const count = n - draft[k].length
                if (k === 'newsletterBatch') {
                    deletedParents.push(String(where.id))
                    if (deletedParents.length === parents.length) opts.beforeProof?.(draft, false)
                }
                return { count: opts.wrongCount && k === 'newsletterNotifications' && deletedParents.length === 2 ? count + 1 : count }
            },
        }]))
        let draftReserved = reserved
        const result = await cb({ ...tables, $executeRaw(parts: TemplateStringsArray, ...values: unknown[]) {
            expect(parts.join('?')).toContain('INSERT INTO NewsletterRetentionLargeJournal'); expect(values.at(-1)).toBe('small_done'); expect(reader).toBe(false)
            expect(JSON.parse(String(values[4]))).toEqual({format:'newsletter-retention/small/v2',siteId:scope.siteId,batchId:'campaign',origin:'small'})
            if (opts.claimFailure) throw opts.claimFailure
            if (draftReserved) throw Object.assign(Error('private key'), {errno:1062})
            draftReserved = true; return 1
        }, $queryRaw(parts: TemplateStringsArray) {
            const sql = parts.join('?')
            if (sql.includes('CONNECTION_ID()')) return [{db: 'fixture', version: '8.4.7', sessionId: reader ? 2 : 1, cutoffMs: Date.UTC(2025,0,1)}]
            if (sql.includes('@@server_uuid')) return [{identity: 'fixture-server'}]
            if (sql.includes('information_schema.TABLES')) return Array.from({length:6}, () => ({engine:'InnoDB'}))
            if (sql.includes('SELECT status, siteId, batchId, entrySha256, bodyJson')) {
                const bodyJson = JSON.stringify({format:'newsletter-retention/small/v2',siteId:scope.siteId,batchId:'campaign',origin:'small'})
                return reserved ? [{status:'small_done',siteId:scope.siteId,batchId:'campaign',entrySha256:sha(bodyJson),bodyJson}] : []
            }
            if (sql.includes('SELECT ordinal FROM NewsletterRetentionLargeJournal')) {
                if (opts.claimFailure) throw opts.claimFailure
                return 'reservationRows' in opts ? opts.reservationRows : reserved ? [{ordinal:0}] : []
            }
            if (sql.includes('SELECT batchId')) return [{batchId: 'campaign'}]
            throw new Error('unsupported fixture query')
        } })
        if (!reader) { reserved = draftReserved; committed = draft; opts.afterCommit?.() }
        return result
    } }) as unknown as PrismaClient
    return { calls, deletedParents, proofs, claimed: () => reserved, simulateCompetingSeal: () => { reserved = true }, mutations: () => dml, rows: () => committed,
        run: (override = expected, apply = true) => runSingleCampaign({scope:{...scope, expected:override}, proxy:client(false), readback:client(true), readGhost:async () => { opts.atGhost?.(); return snapshot }, apply, ghostSource:'snapshot-file'}) }
}

test('small path refuses a competing seal for both preflight and apply without deleting a row', async () => {
    const f = fixture({small:true}), before = structuredClone(f.rows()); f.simulateCompetingSeal()
    await expect(f.run(undefined,false)).rejects.toMatchObject({message:'campaign_reserved',diagnostic:{phase:'preflight',parent:0}})
    await expect(f.run()).rejects.toMatchObject({message:'campaign_reserved',diagnostic:{phase:'reservation',parent:0}})
    expect(f.mutations()).toBe(0); expect(f.rows()).toEqual(before)
})

test.each([
    [{code:'P2010',meta:{code:'1062'}}, 'campaign_reserved'],
    [{code:'P2010',meta:{driverAdapterError:{cause:{originalCode:'1062'}}}}, 'campaign_reserved'],
    [{code:'P2010',meta:{code:'23000'}}, 'reservation_write_failed'],
    [{errno:1452,sqlState:'23000'}, 'reservation_write_failed'],
    [{code:'P2002'}, 'reservation_write_failed'],
    [{code:'P2010',meta:{}}, 'reservation_write_failed'],
    [{cause:{errno:1062}}, 'reservation_write_failed'],
    [{code:'P2010',meta:{message:'Duplicate entry, errno 1062'}}, 'reservation_write_failed'],
    [{errno:1213}, 'reservation_write_failed'],
    [{errno:1062,code:'P2010',meta:{code:'1062',driverAdapterError:{cause:{originalCode:1062}}}}, 'campaign_reserved'],
    [{errno:1062,code:'P2010',meta:{code:'1213'}}, 'reservation_write_failed'],
    [{errno:1213,code:'P2010',meta:{driverAdapterError:{cause:{originalCode:'1062'}}}}, 'reservation_write_failed'],
    [{code:'P2010',meta:{code:'1062',driverAdapterError:{cause:{originalCode:'1213'}}}}, 'reservation_write_failed'],
    [{code:'P2010',meta:{code:'1062',driverAdapterError:{cause:{originalCode:undefined}}}}, 'reservation_write_failed'],
    [{code:'P2010',meta:{code:'1062',driverAdapterError:null}}, 'reservation_write_failed'],
    [{code:'P2010',meta:{code:' 1062'}}, 'reservation_write_failed'],
    [{errno:1062,code:'P2010',meta:Object.defineProperty({}, 'code', {get: () => '1062'})}, 'reservation_write_failed'],
] as const)('reports only an exact header duplicate as reserved: %#', async (driver, state) => {
    const f = fixture({small:true, claimFailure:Object.assign(Error('private SQL'), driver)}), before = structuredClone(f.rows())
    await expect(f.run()).rejects.toMatchObject({message:state,diagnostic:{phase:'reservation',parent:0}})
    expect(f.claimed()).toBe(false); expect(f.rows()).toEqual(before); expect(f.mutations()).toBe(0); expect(f.calls).toHaveLength(1)
})

test.each([
    [{claimFailure:Object.assign(new Error('private driver error'), {errno:1213})}, '1213'],
    [{claimFailure:{errno:1062}}, 'UNKNOWN'], // a SELECT error is never a duplicate header INSERT
    [{reservationRows:null}, 'UNKNOWN'], [{reservationRows:[{}]}, 'UNKNOWN'], [{reservationRows:[{ordinal:1}]}, 'UNKNOWN'],
] as const)('an unreadable reservation in simulate is a preflight read failure: %#', async (opts, code) => {
    const atGhost = vi.fn(), f = fixture({small:true, atGhost, ...opts})
    const error = await f.run(undefined,false).catch((e: unknown) => e)
    const diagnostic = {phase:'preflight',parent:0,elapsedMs:expect.any(Number),code}
    expect(error).toMatchObject({message:'reservation_read_failed',diagnostic})
    const wire = campaignFailure(error, 2, false)
    expect(wire).toEqual({state:'reservation_read_failed',diagnostic})
    expect(campaignErrorFrom(wire)).toMatchObject({message:'reservation_read_failed',diagnostic})
    expect(atGhost).not.toHaveBeenCalled(); expect(f.mutations()).toBe(0); expect(f.claimed()).toBe(false); expect(f.calls).toHaveLength(1)
})

test.each([['reservation_read_failed','reservation'], ['reservation_write_failed','preflight']])('rejects a %s diagnostic from %s', (state, phase) => {
    const diagnostic = {phase,parent:0,elapsedMs:0,code:'UNKNOWN'}
    expect(campaignErrorFrom({state,diagnostic})).toBeNull()
    expect(campaignFailure(Object.assign(new Error(state), {diagnostic}), 2, false)).toBeNull()
})

// Carry real executor refusals through both projections and the batch stop/skip decision.
// A journal SELECT runs only in simulation; an apply controller receiving its read
// failure must still preserve the halt and latch, never reinterpret it as a claim.
test.each(['simulate','apply'])('controller %s distinguishes a proven reservation from a failed journal read', async mode => {
    const apply = mode === 'apply', dir = mkdtempSync(join(tmpdir(), 'campaign-controller-'))
    const pausePath = join(dir,'pause'), lockPath = join(dir,'lock')
    const first = {campaignSha256:scope.campaignSha256,counts:{batches:2,messages:2,errors:1,notifications:2},ghost:{recipients:2,delivered:2,failed:0,opened:2}}
    const later = {...first,campaignSha256:'f'.repeat(64)}, manifest = {campaigns:[first,later],skips:[]}
    try {
        for (const unreadable of [false,true]) {
            const f = fixture({small:true,claimFailure:unreadable ? Object.assign(Error('private journal failure'),{errno:1205}) : undefined})
            if (!unreadable) f.simulateCompetingSeal()
            const gate = vi.fn(async () => true), execute = vi.fn(async (c: typeof first) => {
                if (c.campaignSha256 !== first.campaignSha256) return {state:apply ? 'committed_proxy_verified_ghost_pending' : 'preflight_ok',
                    counts:c.counts,ghostStateSha256:'a'.repeat(64),ghostSnapshotSha256:'b'.repeat(64)}
                const childApply = apply && !unreadable
                try { await f.run(undefined,childApply) } catch (error) {
                    const wire = JSON.stringify(campaignFailure(error,first.counts.batches,childApply))
                    throw campaignErrorFrom(JSON.parse(wire),first.counts.batches)
                }
                throw Error('expected executor refusal')
            })
            const s = await runBatch({manifest,mode,limit:2,pausePath,lockPath,gate,execute,postVerify:async () => true,report:async () => {}})
            if (unreadable) {
                expect(s).toMatchObject({status:'halted',reason:'reservation_read_failed',attempted:1,succeeded:0,skipped:0,receipts:[],
                    diagnostic:{phase:'preflight',parent:0,code:'1205'},stoppedCampaignSha256:first.campaignSha256})
            } else expect(s).toMatchObject({status:'completed',attempted:2,succeeded:1,skipped:1,skips:{campaign_reserved:1},receipts:[{campaignSha256:later.campaignSha256}]})
            expect(execute).toHaveBeenCalledTimes(unreadable ? 1 : 2); expect(f.mutations()).toBe(0); expect(f.calls).toHaveLength(1)
            expect(existsSync(pausePath)).toBe(apply && unreadable)
        }
    } finally { rmSync(dir,{recursive:true,force:true}) }
})

test('budget admits only the bounded apply and keeps the small floor and large cap', () => {
    const small = { batches: 1, messages: 480, errors: 0, notifications: 1311 }
    expect(writerTimeoutMs(small, true)).toBe(30_000)
    expect(writerTimeoutMs(counts, true)).toBe(45_000)
    expect(campaignFits(counts)).toBe(true)
    expect(campaignFits({batches:4, messages:1, errors:9999, notifications:0})).toBe(true)
    expect(campaignFits({batches:4, messages:1, errors:9999, notifications:1})).toBe(false)
    expect(writerTimeoutMs(counts, false)).toBe(30_000)
})

test('preflight keeps its original receipt and opens no readback or DML', async () => {
    const f = fixture({small:true}), original = structuredClone(f.rows())
    await expect(f.run(undefined, false)).resolves.toEqual({state:'preflight_ok',counts:{batches:2,messages:2,errors:1,notifications:2}})
    expect(f.mutations()).toBe(0); expect(f.rows()).toEqual(original); expect(f.calls).toEqual([{reader:false,timeout:30_000}])
})

test.each(['newsletterMessages','newsletterErrors','systemMails','newsletterNotificationOrphan'] as const)('preflight rejects a logical-key collision in %s', async table => {
    const f = fixture({small:true})
    f.rows()[table].push({id:'outside', newsletterBatchId:'outside', messageId:table === 'newsletterErrors' ? 'ses1' : 'failed-attempt'})
    await expect(f.run(undefined, false)).rejects.toMatchObject({message:'preflight_failed: scope, count, age or correlation', diagnostic:{phase:'preflight',parent:0}})
    expect(f.mutations()).toBe(0)
})

test('same interleaved four-parent campaign: legacy budget expires after DML; scoped budget allows commit and independent readback', async () => {
    const before = fixture({perDeleteMs:2500, legacy:true}), original = structuredClone(before.rows())
    await expect(before.run()).rejects.toMatchObject({message:'delete_failed',diagnostic:{phase:'delete',parent:3,code:'P2028'}})
    expect(before.claimed()).toBe(false); expect(before.deletedParents).toEqual(['p0','p1']); expect(before.rows()).toEqual(original); expect(before.calls).toHaveLength(1)
    const after = fixture({perDeleteMs:2500})
    await expect(after.run()).resolves.toEqual({state:'committed_proxy_verified_ghost_pending', counts})
    expect(after.claimed()).toBe(true); expect(after.deletedParents).toEqual(['p0','p1','p2','p3'])
    expect(after.calls).toEqual([{reader:false, timeout:45_000},{reader:true, timeout:45_000}])
    expect(after.proofs.writer).toEqual(after.proofs.reader)
    expect(new Set(after.proofs.writer).size).toBe(after.proofs.writer.length)
    expect(after.proofs.writer.length).toBeLessThanOrEqual(45)
    expect(after.rows().newsletterBatch.map(b => b.id)).toEqual(['outside'])
    expect(after.rows().newsletterMessages).toHaveLength(0); expect(after.rows().newsletterNotifications).toHaveLength(0)
})

test.each([[8000,false,2,'P2028'],[0,true,3,'UNKNOWN']] as const)('bounded expiry or affected-count mismatch discards earlier parents: %s ms, mismatch %s', async (ms, mismatch, parent, code) => {
    const f = fixture({perDeleteMs:ms, wrongCount:mismatch}), original = structuredClone(f.rows())
    await expect(f.run()).rejects.toMatchObject({message:'delete_failed',diagnostic:{phase:'delete',parent,code}})
    expect(f.deletedParents.length).toBeGreaterThan(0); expect(f.rows()).toEqual(original); expect(f.calls).toHaveLength(1)
})

test.each([{...counts, batches:5}, {...counts, notifications:10_001}, {...counts, messages:20_001}])('out-of-policy apply is refused before opening the writer', async over => {
    const f = fixture({small:true})
    await expect(f.run(over)).rejects.toMatchObject({message:'campaign_budget_exceeded', diagnostic:{phase:'preflight',parent:0}})
    expect(f.mutations()).toBe(0); expect(f.calls).toEqual([])
})

test('a budget spent on preflight can skip only before the first delete', async () => {
    let elapsed = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
    try {
        const f = fixture({small:true, atGhost:() => { elapsed = 22_501 }})
        await expect(f.run()).rejects.toMatchObject({message:'campaign_budget_exceeded', diagnostic:{phase:'preflight',parent:0,elapsedMs:22_501}})
        expect(f.mutations()).toBe(0); expect(f.calls).toHaveLength(1)
    } finally { clock.mockRestore() }
})

// Probe each retained column with all OTHER columns deliberately unselected.
// Reinserting the original row could pass even with missing predicates.
const residuals: [Table, Row, number][] = [
    ['newsletterBatch', {id:'p1', siteId:'other', batchId:'other'}, 2],
    ['newsletterBatch', {id:'fresh', siteId:'site', batchId:'campaign'}, 0],
    ['newsletterMessages', {id:'fresh', newsletterBatchId:'p1', messageId:'fresh'}, 2],
    ['newsletterErrors', {id:'fresh', newsletterBatchId:'p1', messageId:'fresh'}, 2],
    ['newsletterMessages', {id:'m1', newsletterBatchId:'outside', messageId:'fresh'}, 0],
    ['newsletterErrors', {id:'error', newsletterBatchId:'outside', messageId:'fresh'}, 0],
    ['newsletterMessages', {id:'fresh', newsletterBatchId:'outside', messageId:'failed-attempt'}, 0],
    ['newsletterErrors', {id:'fresh', newsletterBatchId:'outside', messageId:'ses1'}, 0],
    ['newsletterNotifications', {id:'fresh', notificationId:'fresh', messageId:'failed-attempt'}, 0],
    ['newsletterNotifications', {id:'n1', notificationId:'fresh', messageId:'fresh'}, 0],
    ['newsletterNotifications', {id:'fresh', notificationId:'event1', messageId:'fresh'}, 0],
    ['newsletterNotificationOrphan', {id:'fresh', messageId:'failed-attempt', reconciledAt:old}, 0],
]
test.each(residuals)('a residual in %s fails the writer or the independent readback', async (table, row, parent) => {
    for (const reader of [false, true]) {
        const f = fixture({small:true, beforeProof:(draft, isReader) => { if (isReader === reader) draft[table].push(row) }})
        const original = structuredClone(f.rows())
        await expect(f.run()).rejects.toMatchObject({
            message:reader ? 'committed_readback_failed' : 'delete_failed',
            diagnostic:{phase:reader ? 'readback' : parent ? 'postcondition' : 'requireAbsent',parent:reader ? 0 : parent,code:'UNKNOWN'},
        })
        expect(f.deletedParents).toEqual(['p0','p1'])
        if (reader) { expect(f.calls).toHaveLength(2); expect(f.rows().newsletterBatch.map(r => r.id)).toEqual(['outside']) }
        else { expect(f.calls).toHaveLength(1); expect(f.rows()).toEqual(original) }
    }
})

test('readback catches a re-keyed notification matched only by the last partial chunk', async () => {
    const last = notifications[notifications.length - 1]
    const f = fixture({ beforeProof:(draft, reader) => {
        if (reader) draft.newsletterNotifications.push({id:'outside',messageId:'outside',notificationId:last.notificationId})
    } })
    await expect(f.run()).rejects.toMatchObject({message:'committed_readback_failed',diagnostic:{phase:'readback',parent:0}})
    expect(f.deletedParents).toHaveLength(4); expect(f.calls).toHaveLength(2)
})

test('missing commit acknowledgement stays unknown even if the driver error names a pre-DML skip', async () => {
    const f = fixture({small:true, afterCommit:() => { throw Object.assign(new Error('campaign_budget_exceeded'), {errno:1213}) }})
    await expect(f.run()).rejects.toMatchObject({message:'commit_unknown', diagnostic:{phase:'commit',parent:0,code:'1213'}})
    expect(f.calls).toHaveLength(1); expect(f.rows().newsletterBatch.map(r => r.id)).toEqual(['outside'])
})

test('preflight emits only bounded driver diagnostics, not the underlying error', async () => {
    const privateText = 'private fixture payload'
    const f = fixture({small:true, atGhost:() => { throw Object.assign(new Error(privateText), {code:'P2028', sql:privateText}) }})
    const error = await f.run().catch((caught: Error) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({message:'preflight_failed: Ghost parity',diagnostic:{phase:'preflight',parent:0,code:'P2028',elapsedMs:expect.any(Number)}})
    expect(JSON.stringify(error)).not.toContain(privateText); expect(error).not.toHaveProperty('cause'); expect(f.mutations()).toBe(0)
})
