import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '../../lib/generated/index.js'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { executeLargePlan, partReadbackComplete } from '../../service/newsletter-retention-large-executor.js'
import { checkPilotReport } from '../../service/newsletter-retention-pilot-report.mjs'
import { pilotWindow } from '../../scripts/retention-pilot-live.mjs'
import { pilotUsefulMs } from '../../service/newsletter-retention-campaign-budget.mjs'
import { runLargePilotNight, type PilotGate, type PilotOptions } from '../../service/newsletter-retention-large-pilot.js'
import { partStateHash, sealAttestedPlan } from '../../service/newsletter-retention-large-plan.js'
import { JournalCommitUnknown, applyLargeJournalPart, persistLargePlan, readLargeJournal, resumeLargeJournal, suspendLargeJournal } from '../../service/newsletter-retention-large-journal.js'
import { SealedResidualDrift } from '../../service/newsletter-retention-large-proof.js'
import { assertLargeResidual, prepareLargeParts } from '../../service/newsletter-retention-large-residual.js'
import { batchId, created, fixture, hash, mark, Model, type FakeTx, type Options } from './newsletter-retention-large-journal-model.js'

// Exercise the real seal, journal, file reader and executor. Only the separate
// row/lock-proof module is replaced; its SQL has its own tests and hosted fixture.
vi.mock('../../service/newsletter-retention-large-residual.js', () => ({ assertLargeResidual: vi.fn(), prepareLargeParts: vi.fn() }))
const deleteLargePart = vi.fn<ReturnType<typeof prepareLargeParts>['remove']>()
const readPart = vi.fn<ReturnType<typeof prepareLargeParts>['readback']>()
const clean: string[] = []
afterEach(async () => { vi.resetAllMocks(); await Promise.all(clean.splice(0).map(p => rm(p, { recursive:true, force:true }))) })
async function scenario(attested = true, afterCloseCommit?: (w: Model) => void, extraParts: boolean | { messages: number[]; partSize?: 100 | 500 } = false) {
    const w = new Model(), r = new Model(), ids = new WeakMap<object, 'reader' | 'writer'>()
    r.sessionId = BigInt(2)
    const pins = { campaignSha256:hash(batchId), databaseName:'ghost', serverUuid:'ghost-id', expected:{ recipients:1, delivered:1, failed:0, opened:0 } }
    const recipients = [{ digest:hash('one recipient'), deliveredAt:created.toISOString(), failedAt:null, openedAt:null }]
    let plan = fixture('manifest', ghostStateSha256(pins, {totals:pins.expected,recipients}), undefined, attested)
    if (extraParts) {
        const scope = JSON.parse(plan.headerJson).scope
        const sizes = extraParts === true ? [901,1] : extraParts.messages
        const B = sizes.map((_,i) => ({ id:String.fromCharCode(98+i), siteId:scope.siteId, batchId, created }))
        let index = 0
        const M = sizes.flatMap((length,parent) => Array.from({length}, () => { const i = index++
            return { id:'m'+i, messageId:'s'+i, newsletterBatchId:B[parent].id, created, digest:hash('one recipient') }
        }))
        plan = sealAttestedPlan({ ...scope, partSize:extraParts === true ? 100 : extraParts.partSize ?? 100, expected:{ B:B.length, M:M.length, E:0, N:0 } }, {B,M,E:[],N:[]})
        w.state.present = new Set([...B.map(b=>'B:'+b.id+':'+b.id), ...M.map(m=>'M:'+m.newsletterBatchId+':'+m.id)])
    }
    const dir = await mkdtemp(join(tmpdir(),'executor-')); clean.push(dir)
    r.now = new Date(Date.now() - 3_000); w.now = new Date(r.now.getTime() + 2_000)
    const flags = { paused:false, stale:false, drift:false, loseNextPartAck:false, loseCloseAck:false, loseSuspendAck:false }
    const control = { isPaused:vi.fn(async () => flags.paused), pause:vi.fn(async () => { flags.paused = true }) }
    const ghost = { pins, collect:vi.fn(async () => {
        const path = join(dir,'private.json')
        const readAtUtc = (flags.stale ? r.now : new Date(r.now.getTime() + 1_000)).toISOString()
        await writeFile(path, JSON.stringify({ version:1, campaignSha256:pins.campaignSha256, databaseName:pins.databaseName,
            serverUuid:pins.serverUuid, readAtUtc, totals:pins.expected, recipients:flags.drift ? [{...recipients[0],digest:hash('different')}] : recipients }), { mode:0o600 })
        return path
    }) }
    await persistLargePlan(w, plan); w.transactions.length = 0
    const hooks: { afterCommit?: (sql: string) => void; beforeRead?: (db: Model) => void; beforeWrite?: (db: Model, opts: Options) => void } = {}
    const disconnect = vi.fn(async () => {})
    const writer = { $disconnect:disconnect, async $transaction<T>(fn: (tx: FakeTx) => Promise<T>, opts: Options) {
        hooks.beforeWrite?.(w, opts)
        const result = await w.$transaction(tx => { ids.set(tx,'writer'); return fn(tx) }, opts)
        const sql = w.transactions.at(-1)!.sql.join(' ')
        hooks.afterCommit?.(sql) // actual model commit, before delivery of the writer ACK
        if (flags.loseNextPartAck && sql.includes("SET status = 'committed'")) throw new Error('private ACK')
        if (sql.includes("SET status = 'closed'")) {
            afterCloseCommit?.(w)
            if (flags.loseCloseAck) throw new Error('private ACK')
        }
        if (flags.loseSuspendAck && sql.includes('SET status = ?')) throw new Error('private ACK')
        return result
    } } as unknown as PrismaClient
    const reader = { $transaction<T>(fn: (tx: FakeTx) => Promise<T>, opts: Options) {
        r.state = structuredClone(w.state); hooks.beforeRead?.(r)
        return r.$transaction(tx => { ids.set(tx,'reader'); return fn(tx) }, opts)
    } } as unknown as PrismaClient
    const calls: string[] = []
    vi.mocked(assertLargeResidual).mockImplementation(async (tx, current, prefix) => {
        expect(current.planSha256).toBe(plan.planSha256)
        calls.push(`${ids.get(tx)}:${prefix}`)
        if (ids.get(tx) === 'reader' && !extraParts) {
            expect(r.state.present.has('M:b:m1')).toBe(prefix === 0)
            expect(r.state.present.has('B:b:b')).toBe(prefix < 2)
        }
    })
    vi.mocked(prepareLargeParts).mockImplementation(current => {
        expect(current.planSha256).toBe(plan.planSha256)
        return { endsParent: ordinal => JSON.parse(current.parts[ordinal-1].bodyJson).table === 'B', remove:deleteLargePart, readback:readPart }
    })
    deleteLargePart.mockImplementation(async (tx, ordinal, beforeDelete) => {
        await beforeDelete?.()
        calls.push(`${ids.get(tx)}:local:${ordinal}`)
        return mark(tx as unknown as FakeTx, { ...plan.parts[ordinal-1], ...plan })
    })
    readPart.mockImplementation(async (tx, ordinal) => {
        calls.push(`${ids.get(tx)}:absence:${ordinal}`)
        const part = JSON.parse(plan.parts[ordinal-1].bodyJson)
        for (const [id] of part.rows) expect(r.state.present.has(`${part.table}:${part.parentId}:${id}`)).toBe(false)
    })
    const opts = { writer, reader, control, ghost, maxParts:1, planSha256:plan.planSha256, manifestSha256:hash('manifest') }
    const run = (maxParts=1) => executeLargePlan({ ...opts, maxParts })
    return { run, opts, plan, w, r, flags, calls, ghost, control, disconnect, hooks }
}

describe('single-lane large executor (offline)', () => {
    it('emits timing boundaries only after the independently verified local/full readback, not on terminal replay', async () => {
        const f = await scenario(), marks: unknown[] = []
        const record = (part: unknown) => marks.push({ part, proof:f.calls.at(-1) })
        partReadbackComplete.subscribe(record)
        try {
            await f.run(2); await f.run(1)
            expect(marks).toEqual([{ part:{ ordinal:1,checkpoint:false }, proof:'reader:absence:1' },
                { part:{ ordinal:2,checkpoint:true }, proof:'reader:2' }])
        } finally { partReadbackComplete.unsubscribe(record) }
    })
    it('can inspect a previously admitted v2 seal of 60,001 children but not persist, resume or execute it', async () => {
        const f = await scenario(), [headerRow,partRow] = f.w.state.journal
        const h = JSON.parse(f.plan.headerJson), template = JSON.parse(f.plan.parts[0].bodyJson)
        h.scope.expected.M = h.parents[0].counts.M = 60_001; h.scope.partSize = 500
        // Model already-persisted historical bytes without passing through current admission.
        const parts: typeof f.plan.parts = []
        for (let i=0; i<h.scope.expected.M; i+=500) {
            const ordinal = parts.length+1, rows = Array.from({length:Math.min(500,h.scope.expected.M-i)},(_,k) => {
                const id = String(i+k).padStart(5,'0'); return [id,'ses:'+id]
            })
            const bodyJson = JSON.stringify({ ...template,ordinal,rows,stateSha256:partStateHash('M','b',ordinal,rows.map(() => [hash('one recipient')])) })
            parts.push({ ordinal,bodyJson,partSha256:hash(bodyJson),rowCount:rows.length })
        }
        const ordinal = parts.length+1, b = JSON.parse(f.plan.parts[1].bodyJson)
        const bodyJson = JSON.stringify({ ...b,ordinal,stateSha256:partStateHash('B','b',ordinal,[]) })
        parts.push({ ordinal,bodyJson,partSha256:hash(bodyJson),rowCount:1 })
        h.partHashes = parts.map(p => p.partSha256)
        const headerJson = JSON.stringify(h), planSha256 = hash(headerJson), legacy = { headerJson,planSha256,parts }
        f.w.state.journal = [{ ...headerRow,planSha256,entrySha256:planSha256,bodyJson:headerJson },
            ...parts.map(p => ({ ...partRow,planSha256,ordinal:p.ordinal,entrySha256:p.partSha256,bodyJson:p.bodyJson,rowCount:p.rowCount }))]
        f.opts.planSha256 = planSha256
        const inspection = await readLargeJournal(f.w,planSha256); expect(inspection?.plan).toEqual(legacy)
        await expect(persistLargePlan(f.w,legacy)).rejects.toThrow('invalid sealed plan')
        await expect(applyLargeJournalPart(f.w,legacy,1,mark)).rejects.toThrow('invalid sealed plan')
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended')
        expect(f.ghost.collect).not.toHaveBeenCalled(); expect(assertLargeResidual).not.toHaveBeenCalled(); expect(deleteLargePart).not.toHaveBeenCalled()
        await expect(resumeLargeJournal(f.w,legacy,1)).rejects.toThrow('invalid sealed plan')
        expect((await readLargeJournal(f.w,planSha256))?.state).toBe('suspended')
    })
    it('inspects but cannot execute an otherwise valid legacy journal', async () => {
        const f = await scenario(false)
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended')
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','pending','pending'])
        expect(assertLargeResidual).not.toHaveBeenCalled(); expect(deleteLargePart).not.toHaveBeenCalled()
    })
    it('verifies partial, resumes only from a proved prefix, closes, and re-verifies a terminal receipt without replay', async () => {
        const f = await scenario()
        expect(await f.run()).toEqual({ state:'partial', committedThisRun:1, committedParts:1 })
        expect(f.calls).toEqual(['reader:0','writer:local:1','reader:absence:1','reader:1'])
        expect(f.ghost.collect).toHaveBeenCalledTimes(2)
        expect(await f.run()).toEqual({ state:'closed', committedThisRun:1, committedParts:2 })
        expect(f.calls).toContain('writer:local:2'); expect(f.ghost.collect).toHaveBeenCalledTimes(4)
        const evidence = f.w.state.journal[0].finalEvidenceJson; expect(evidence).toBeTruthy()
        expect(await f.run()).toEqual({ state:'closed', committedThisRun:0, committedParts:2 })
        expect(f.ghost.collect).toHaveBeenCalledTimes(5); expect(f.w.state.journal[0].finalEvidenceJson).toBe(evidence)
        expect(deleteLargePart).toHaveBeenCalledTimes(2); expect(f.control.pause).not.toHaveBeenCalled(); expect(f.disconnect).toHaveBeenCalledTimes(3)
        for (const { options, sql } of f.w.transactions) {
            expect(sql[0]).toBe('SET SESSION innodb_lock_wait_timeout = 1, SESSION lock_wait_timeout = 1')
            expect(sql[1]).toContain('@@session.innodb_lock_wait_timeout'); expect(sql[1]).toContain('@@session.lock_wait_timeout')
            expect(sql.filter(q => q.startsWith('SET '))).toHaveLength(1)
            expect(options.isolationLevel).toBe('RepeatableRead')
            if (sql.some(q => q.includes("SET status = 'committed'"))) expect(options).toMatchObject({maxWait:1000,timeout:7000})
            else if (sql.some(q => q.includes("SET status = 'closed'"))) {
                expect(options).toMatchObject({maxWait:1000,timeout:30_000})
                // The longer deadline permits a journal-only CAS, not source DML or locking source reads.
                expect(sql.filter(q => /^(UPDATE|DELETE|INSERT|REPLACE)\b/i.test(q))).toEqual([
                    expect.stringMatching(/^UPDATE NewsletterRetentionLargeJournal SET status = 'closed', .* AND ordinal = 0 AND /)])
                for (const q of sql.filter(q => /FOR (UPDATE|SHARE)|LOCK IN SHARE MODE/i.test(q)))
                    expect(q).toContain('FROM NewsletterRetentionLargeJournal WHERE planSha256 = ')
            } else expect(options).toMatchObject({maxWait:2000,timeout:118_000}) // terminal replay
        }
        for (const { options, sql } of f.r.transactions) {
            expect(options).toEqual({isolationLevel:'RepeatableRead',maxWait:2000,timeout:118_000})
            expect(sql[0]).toBe('SET SESSION lock_wait_timeout = 1'); expect(sql[1]).toContain('@@session.lock_wait_timeout')
        }
    })
    it.each([8,11])('stops global drift at the exact checkpoint %s, before the next write', async limit => {
        const f = await scenario(true,undefined,true), full = vi.mocked(assertLargeResidual).getMockImplementation()!
        vi.mocked(assertLargeResidual).mockImplementation(async (...args) => {
            await full(...args); if (args[2] === limit) throw Error('drift on another parent')
        })
        await expect(f.run(13)).rejects.toThrow('PAUSE verified; suspended')
        expect(deleteLargePart).toHaveBeenCalledTimes(limit)
        expect(f.calls.filter(c=>/^reader:\d+$/.test(c))).toEqual(limit === 8 ? ['reader:0','reader:8'] : ['reader:0','reader:8','reader:11'])
        expect(f.calls.some(c=>/^writer:\d+$/.test(c))).toBe(false)
        expect(f.w.state.journal.filter(r=>r.status === 'committed').map(r=>r.ordinal)).toEqual(Array.from({length:limit},(_,i)=>i+1))
        expect(f.w.state.present.has('M:c:m901')).toBe(true)
    })
    it('can never return partial on global drift visible after targeted readback', async () => {
        const f = await scenario(), full = vi.mocked(assertLargeResidual).getMockImplementation()!
        vi.mocked(assertLargeResidual).mockImplementation(async (...args) => {
            await full(...args); if (args[2] === 1) throw Error('unrelated drift')
        })
        await expect(f.run(1)).rejects.toThrow('PAUSE verified; suspended')
        expect(f.calls).toEqual(['reader:0','writer:local:1','reader:absence:1','reader:1'])
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','committed','pending'])
    })
    it('authenticates partial readback without loading every body or taking a read lock', async () => {
        const f = await scenario(); await f.run()
        const t = f.r.transactions.filter(t=>t.sql.some(q=>q.includes('AND ordinal IN (0, ?)')))
        expect(t).toHaveLength(1)
        expect(t[0].sql.some(q=>q.startsWith('SELECT ordinal, entrySha256') && q.endsWith('ORDER BY ordinal ASC'))).toBe(true)
        expect(t[0].sql.some(q=>q.startsWith('SELECT * FROM NewsletterRetentionLargeJournal') && !q.includes('AND ordinal IN'))).toBe(false)
        expect(t[0].sql.some(q=>/FOR UPDATE|LOCK IN SHARE MODE|FOR SHARE/.test(q))).toBe(false)
    })
    it.each(['header generation','part bytes','previously pending successor','receipt time'] as const)('rejects independent part readback with changed %s', async which => {
        const f = await scenario()
        f.hooks.beforeRead = db => {
            const [header,current,next] = db.state.journal
            if (current.status !== 'committed') return
            delete f.hooks.beforeRead
            if (which === 'header generation') header.stateVersion++
            if (which === 'part bytes') current.bodyJson += ' '
            if (which === 'previously pending successor') Object.assign(next, {status:'committed', committedAtUtc:new Date(1), affectedRows:next.rowCount})
            if (which === 'receipt time') current.committedAtUtc = new Date(1)
        }
        await expect(f.run(2)).rejects.toThrow('PAUSE verified; suspended')
        expect(deleteLargePart).toHaveBeenCalledOnce(); expect(readPart).not.toHaveBeenCalled()
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','committed','pending'])
    })
    it('suspends independently when both PAUSE callbacks never settle', async () => {
        const f = await scenario()
        f.control.isPaused.mockImplementation(() => new Promise<boolean>(() => {}))
        f.control.pause.mockImplementation(() => new Promise<void>(() => {}))
        await expect(f.run()).rejects.toThrow('PAUSE unverified; suspended')
        expect(f.w.state.journal[0].status).toBe('suspended'); expect(deleteLargePart).not.toHaveBeenCalled()
    })
    it.each(['already paused','suspended','manifest','stale Ghost','Ghost drift','invalid limit'] as const)('does not execute on %s', async which => {
        const f = await scenario()
        if (which === 'already paused') f.flags.paused = true
        if (which === 'suspended') await suspendLargeJournal(f.w, f.plan, 0)
        if (which === 'manifest') f.opts.manifestSha256 = hash('another manifest')
        if (which === 'stale Ghost') f.flags.stale = true
        if (which === 'Ghost drift') f.flags.drift = true
        await expect(f.run(which === 'invalid limit' ? 0 : 1)).rejects.toThrow('PAUSE verified; suspended')
        expect(f.w.state.journal[0]).toMatchObject({status:'suspended',stateVersion:1}); expect(deleteLargePart).not.toHaveBeenCalled()
        expect(f.flags.paused).toBe(true); expect(f.disconnect).toHaveBeenCalledOnce()
    })
    it.each(['same connection','non-RR','wrong timeout','wrong writer MDL','wrong reader MDL','wrong primary'] as const)('rejects %s before the first journal lock', async which => {
        const f = await scenario()
        if (which === 'same connection') f.w.sessionId = f.r.sessionId
        if (which === 'non-RR') f.w.isolationLevel = 'READ-COMMITTED'
        if (which === 'wrong timeout') f.w.ignoreSet = true
        if (which === 'wrong writer MDL') f.w.ignoreMdlSet = true
        if (which === 'wrong reader MDL') f.r.ignoreMdlSet = true
        if (which === 'wrong primary') f.w.readOnly = 1
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspension unverified')
        expect(f.w.transactions.every(t => !t.sql.some(q => q.includes('NewsletterRetentionLargeJournal')))).toBe(true)
        if (which === 'wrong reader MDL') expect(f.r.transactions.every(t => !t.sql.some(q => q.includes('NewsletterRetentionLargeJournal')))).toBe(true)
        expect(deleteLargePart).not.toHaveBeenCalled()
    })
    it.each(['row','metadata'] as const)('refuses closure before opening a table when its %s wait is not 1s', async which => {
        const f = await scenario()
        f.hooks.beforeWrite = (w, opts) => {
            // Simulate a fresh pooled close session where SET fails to take effect.
            w.ignoreSet = opts.timeout === 30_000 && which === 'row'
            w.ignoreMdlSet = opts.timeout === 30_000 && which === 'metadata'
            if (w.ignoreSet) w.timeout = 50
            if (w.ignoreMdlSet) w.mdlTimeout = 30
        }
        await expect(f.run(2)).rejects.toThrow('PAUSE verified; suspended')
        const attempts = f.w.transactions.filter(tx => tx.options.timeout === 30_000)
        expect(attempts).toHaveLength(1)
        expect(attempts[0].sql).toEqual(['SET SESSION innodb_lock_wait_timeout = 1, SESSION lock_wait_timeout = 1',
            expect.stringMatching(/^SELECT CONNECTION_ID\(\).*@@session.innodb_lock_wait_timeout.*@@session.lock_wait_timeout/)])
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','committed','committed'])
        expect(f.w.state.journal[0].finalEvidenceJson).toBeNull()
    })
    it.each(['generation','duplicate'] as const)('fences intervening %s after the independent snapshot but before mutation', async which => {
        const f = await scenario(), collect = f.ghost.collect.getMockImplementation()!
        f.ghost.collect.mockImplementationOnce(async () => {
            if (which === 'generation') { await suspendLargeJournal(f.w,f.plan,0); await resumeLargeJournal(f.w,f.plan,1) }
            else await applyLargeJournalPart(f.w,f.plan,1,mark)
            return collect()
        })
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended'); expect(deleteLargePart).not.toHaveBeenCalled()
        expect(f.w.state.journal[0].stateVersion).toBe(which === 'generation' ? 3 : 1)
    })
    it('rechecks the sealed cutoff against the primary clock inside the writer transaction', async () => {
        const f = await scenario(); f.w.now = new Date('2025-01-02T00:00:00Z')
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended'); expect(deleteLargePart).not.toHaveBeenCalled()
    })
    it('rolls back a part if PAUSE is asserted during its DML', async () => {
        const f = await scenario(), del = deleteLargePart.getMockImplementation()!
        vi.mocked(deleteLargePart).mockImplementationOnce(async (...args) => { const n = await del(...args); f.flags.paused = true; return n })
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended')
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','pending','pending']); expect(f.w.state.present.has('M:b:m1')).toBe(true)
    })
    it('does not replay an unknown ACK even when a new primary snapshot sees the committed receipt', async () => {
        const f = await scenario(); f.flags.loseNextPartAck = true
        await expect(f.run(2)).rejects.toThrow('commit outcome unknown; PAUSE verified; suspended')
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','committed','pending']); expect(deleteLargePart).toHaveBeenCalledOnce()
    })
    it.each(['during Ghost', 'before close BEGIN', 'after close commit'] as const)('pauses instead of returning closed on a late source arrival %s', async when => {
        const preClose = when !== 'after close commit'
        // New parent with the same textual campaign, or a late SES orphan on a
        // retained message. The independent reader copies committed state per tx.
        const late = preClose ? `B:${batchId}:new-parent` : 'O:ses:m2:new-notification'
        const f = await scenario(true, w => { if (!preClose) w.state.present.add(late) })
        const collect = f.ghost.collect.getMockImplementation()!
        f.ghost.collect.mockImplementationOnce(collect).mockImplementationOnce(async () => {
            const file = await collect()
            if (when === 'during Ghost') f.w.state.present.add(late)
            if (when === 'before close BEGIN') f.hooks.beforeWrite = w => {
                expect(f.r.probes.at(-1)).toEqual(['SystemMails','messageId',['ses:m1','ses:m2']])
                w.state.present.add(late); delete f.hooks.beforeWrite
            }
            return file
        })
        const table = preClose ? 'NewsletterBatch' : 'NewsletterNotificationOrphan'
        const field = preClose ? 'siteId,batchId' : 'messageId'
        const observed = vi.fn()
        for (const [lane,db] of [['reader',f.r],['writer',f.w]] as const) db.absentResidual = (t,col) => {
            if (t !== table || col !== field || !db.state.present.has(late)) return false
            observed(lane,db.probes.at(-1)); return true
        }
        await expect(f.run(2)).rejects.toThrow(preClose ? 'PAUSE verified; suspended' : 'PAUSE verified; already closed')
        expect(observed.mock.calls).toEqual([[preClose ? 'writer' : 'reader',[table,field,preClose ? ['site',batchId] : ['ses:m1','ses:m2']]]])
        expect(f.control.pause).toHaveBeenCalledOnce(); expect(f.flags.paused).toBe(true)
        expect(f.w.state.journal.map(r => r.status)).toEqual([preClose ? 'suspended' : 'closed','committed','committed'])
        expect(f.w.state.present.has(late)).toBe(true); expect(deleteLargePart).toHaveBeenCalledTimes(2)
        const proofs = f.w.transactions.filter(t => t.sql.includes('SELECT id FROM ? WHERE ? LIMIT 1'))
        expect(proofs).toHaveLength(1); expect(proofs[0].options).toEqual({isolationLevel:'RepeatableRead',maxWait:1000,timeout:30_000})
        expect(proofs[0].sql.some(q => q.includes("SET status = 'closed'"))).toBe(!preClose)
        expect(f.w.transactions.filter(t => t.sql.some(q => q.includes("SET status = 'closed'")))).toHaveLength(preClose ? 0 : 1)
    })
    it('cannot suspend a terminal header after a lost close ACK; reports the latch, not success', async () => {
        const f = await scenario(); f.flags.loseCloseAck = true
        await expect(f.run(2)).rejects.toThrow('commit outcome unknown; PAUSE verified; already closed; primary prefix verified; operator reconciliation required; do not retry')
        expect(f.w.transactions.filter(tx => tx.options.timeout === 30_000)).toHaveLength(1)
        expect(f.w.state.journal.map(r => r.status)).toEqual(['closed','committed','committed'])
        expect(f.flags.paused).toBe(true); expect(deleteLargePart).toHaveBeenCalledTimes(2)
    })
    it('requires an exact prior receipt even between independent readback and the next part', async () => {
        const f = await scenario(); await f.run(); const collect = f.ghost.collect.getMockImplementation()!
        f.ghost.collect.mockImplementationOnce(async () => { f.w.state.journal[1].committedAtUtc = new Date(1); return collect() })
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended'); expect(deleteLargePart).toHaveBeenCalledOnce()
    })
    it('stops after the actual commit on readback failure; never advances to the next part', async () => {
        const f = await scenario()
        readPart.mockRejectedValueOnce(Error('private residual'))
        await expect(f.run(2)).rejects.toThrow('PAUSE verified; suspended')
        expect(deleteLargePart).toHaveBeenCalledOnce(); expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','committed','pending'])
    })
    it('retains the committed prefix and pauses if readback cannot bound its new session MDL wait', async () => {
        const f = await scenario(), del = deleteLargePart.getMockImplementation()!
        vi.mocked(deleteLargePart).mockImplementationOnce(async (...args) => {
            const n = await del(...args); f.r.mdlTimeout = 30; f.r.ignoreMdlSet = true; return n
        })
        await expect(f.run(2)).rejects.toThrow('PAUSE verified; suspension unverified')
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','committed','pending'])
        for (const t of f.r.transactions.slice(1)) expect(t.sql).toHaveLength(2) // SET + verification, no table open
        expect(deleteLargePart).toHaveBeenCalledOnce(); expect(f.disconnect).toHaveBeenCalledOnce()
    })
    it('attempts both fences independently and never exports driver data', async () => {
        const f = await scenario(); f.flags.loseSuspendAck = true
        f.control.pause.mockRejectedValue(Error('secret path')); vi.mocked(deleteLargePart).mockRejectedValue(Error('sensitive SQL'))
        const fault = await f.run().catch((err:unknown) => err)
        expect(fault).toMatchObject({message:'large executor stopped: PAUSE unverified; suspension unverified; operator reconciliation required; do not retry'})
        expect(fault).not.toHaveProperty('cause'); expect(fault).not.toHaveProperty('meta'); expect(f.disconnect).toHaveBeenCalledOnce()
        expect(f.w.transactions.filter(tx => tx.sql.some(q => q.includes('SET status = ?')))).toHaveLength(1)
    })
    it('reads back the latch even if the PAUSE acknowledgement was lost', async () => {
        const f = await scenario(); f.flags.drift = true
        f.control.pause.mockImplementation(async () => { f.flags.paused = true; throw Error('private ACK') })
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended'); expect(f.control.pause).toHaveBeenCalledOnce()
    })
    it('latches without writing any journal row when the trusted seal is unavailable', async () => {
        const f = await scenario(); f.opts.planSha256 = hash('missing')
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspension unverified'); expect(f.w.transactions).toHaveLength(0)
        expect(f.disconnect).toHaveBeenCalledOnce(); expect(deleteLargePart).not.toHaveBeenCalled()
    })
})

// Real executor, seal, Ghost files, receipt and independent primary model; no
// mocked runner, global timing subscriber, DB client creation or runtime flag.
async function pilotFixture(messages = [1,1,1,1,1], partSize: 100 | 500 = 100) {
    const f = await scenario(true, undefined, { messages, partSize })
    const time = { ms:0 }, sample = { ok:true, reason:'ok', waits:0 } as const
    const gate = vi.fn<() => Promise<PilotGate>>(async () => sample)
    const options: PilotOptions = { ...f.opts, campaignSha256:hash(batchId), proxyPins:{ siteId:'site',databaseName:'proxy',serverUuid:'server' },
        expectedCounts:{ B:messages.length,M:messages.reduce((a,b)=>a+b),E:0,N:0 }, gate,recheckBeforeWrite:() => true,nowMs:() => time.ms }
    const pilot = async () => {
        const report = await runLargePilotNight(options)
        expect(checkPilotReport(report)).toEqual(report)
        return report
    }
    return { ...f, gate, options, time, pilot, sample }
}

describe('large pilot policy over the single-lane executor', () => {
    it('reports only this invocation, from independent readbacks, including full close; terminal verification is receipt-only', async () => {
        const f = await pilotFixture([1,1,1,1,11]), del = deleteLargePart.getMockImplementation()!
        deleteLargePart.mockImplementation(async (...args) => { f.time.ms += args[1]; return del(...args) })
        const collect = f.ghost.collect.getMockImplementation()!
        f.ghost.collect.mockImplementation(async () => { f.time.ms += 20; return collect() })
        const result = await f.pilot()
        expect(result).toEqual({ mode:'pilot',status:'completed',state:'closed',reason:'ok',parts:10,rows:20,partP95Ms:10,partMaxMs:10,
            writeDispatched:true,partWriterMaxMs:10,closeMs:20,waits:0,backlogStart:null,backlogEnd:null,backlogNet:null,pauseVerified:false,prefixReconciled:false,quarantineWriter:false })
        expect(f.calls.filter(c=>c === 'reader:0')).toHaveLength(1)
        expect(await f.pilot()).toMatchObject({status:'completed',parts:0,rows:0,partP95Ms:null,partMaxMs:null,closeMs:null,backlogNet:null})
    })
    it.each([2_000, 2_000.1])('measures through part COMMIT ACK, excludes readback, and exempts a 3s close (%s ms)', async duration => {
        const f = await pilotFixture()
        f.hooks.afterCommit = sql => {
            if (sql.includes("SET status = 'committed'")) f.time.ms += duration
            if (sql.includes("SET status = 'closed'")) f.time.ms += 3_000
        }
        f.hooks.beforeRead = () => { f.time.ms += 2_100 }
        f.gate.mockResolvedValue({ok:true,reason:'ok',waits:0}) // no producer required
        const result = await f.pilot()
        expect(result).toMatchObject({writeDispatched:true,partWriterMaxMs:Math.ceil(duration),backlogNet:null})
        expect(result.partMaxMs!).toBeGreaterThan(result.partWriterMaxMs!)
        if (duration > 2_000) {
            expect(result).toMatchObject({status:'halted',reason:'delete_slow',state:'suspended',parts:1,rows:1,prefixReconciled:true,pauseVerified:true})
            expect(f.calls).toContain('reader:absence:1'); expect(deleteLargePart).toHaveBeenCalledOnce()
        } else {
            expect(result).toMatchObject({status:'completed',state:'closed',parts:10,rows:10})
            expect(result.closeMs!).toBeGreaterThanOrEqual(3_000); expect(f.control.pause).not.toHaveBeenCalled()
        }
    })
    it.each(['before', 'after'] as const)('a red gate %s close-only dispatch uses this night, not historical parts', async when => {
        const f = await pilotFixture(), collect = f.ghost.collect.getMockImplementation()!
        f.ghost.collect.mockImplementationOnce(collect).mockImplementationOnce(async () => { f.time.ms = pilotUsefulMs-1_000; return collect() })
        expect(await f.pilot()).toMatchObject({status:'partial',parts:10,closeMs:null})
        const prefix = structuredClone(f.w.state.journal)
        f.ghost.collect.mockClear(); f.w.transactions.length = 0
        f.gate.mockImplementation(async () => (when === 'before' ? f.ghost.collect.mock.calls.length >= 2 : f.w.state.journal[0].status === 'closed')
            ? {...f.sample,ok:false,reason:'queue'} : f.sample)
        expect(await f.pilot()).toMatchObject({status:when === 'before'?'skipped':'halted',state:when === 'before'?'not_started':'closed',
            reason:'queue',parts:0,rows:0,writeDispatched:when === 'after',pauseVerified:when === 'after'})
        if (when === 'before') { expect(f.w.state.journal).toEqual(prefix); expect(f.w.transactions).toHaveLength(0) }
        expect(deleteLargePart).toHaveBeenCalledTimes(10)
    })
    it.each(['first part','second part','close only'] as const)('rechecks local consent after the green gate, before %s DML', async when => {
        const f = await pilotFixture()
        if (when === 'close only') {
            const collect = f.ghost.collect.getMockImplementation()!
            f.ghost.collect.mockImplementationOnce(collect).mockImplementationOnce(async () => { f.time.ms = pilotUsefulMs-1000; return collect() })
            expect(await f.pilot()).toMatchObject({status:'partial',parts:10}); f.w.transactions.length = 0
        }
        const before = structuredClone(f.w.state), count = when === 'second part' ? 1 : 0
        let writes = 0, revoked = false
        f.hooks.beforeWrite = () => { if (++writes === count+1) revoked = true }
        f.options.recheckBeforeWrite = () => !revoked
        const out = await f.pilot()
        expect(out).toMatchObject({status:count?'halted':'skipped',state:count?'suspended':'not_started',reason:'approval_invalid',
            parts:count,rows:count,pauseVerified:Boolean(count),writeDispatched:Boolean(count)})
        expect(f.w.transactions.flatMap(t=>t.sql).some(q=>q.includes("SET status = 'closed'"))).toBe(false)
        if (!count) expect(f.w.state).toEqual(before)
        else expect(f.w.state.journal.filter(r=>r.status==='committed')).toHaveLength(1)
    })
    it.each(['small','part size','site','schema','uuid','campaign','manifest','counts','missing counts'] as const)('does not even suspend the wrong scope: %s', async which => {
        const f = await pilotFixture(which === 'small' ? [10] : undefined, which === 'part size' ? 500 : 100)
        if (which === 'site') f.options.proxyPins.siteId += 'x'
        if (which === 'schema') f.options.proxyPins.databaseName += 'x'
        if (which === 'uuid') f.options.proxyPins.serverUuid += 'x'
        if (which === 'campaign') f.options.campaignSha256 = hash('wrong')
        if (which === 'manifest') f.options.manifestSha256 = hash('wrong')
        if (which === 'counts') f.options.expectedCounts.N++
        if (which === 'missing counts') Reflect.deleteProperty(f.options,'expectedCounts')
        expect(await f.pilot()).toMatchObject({status:'skipped',state:'not_started',reason:'scope',parts:0,rows:0,pauseVerified:false})
        expect(f.w.transactions).toHaveLength(0); expect(f.ghost.collect).not.toHaveBeenCalled()
    })
    it.each(['suspended','sealed drift','SQL unavailable','Ghost unavailable','stale Ghost'] as const)('reports %s before the first write without changing a prior prefix', async which => {
        const f = await pilotFixture()
        await f.run(1)
        if (which === 'suspended') await suspendLargeJournal(f.w,f.plan,0)
        if (which === 'sealed drift') vi.mocked(assertLargeResidual).mockRejectedValueOnce(new SealedResidualDrift())
        if (which === 'SQL unavailable') vi.mocked(assertLargeResidual).mockRejectedValueOnce(Error('sealed_residual_drift private SQL'))
        if (which === 'Ghost unavailable') f.ghost.collect.mockRejectedValueOnce(Error('ghost_mismatch private path'))
        if (which === 'stale Ghost') { f.flags.stale = true; f.flags.drift = true }
        const state = structuredClone(f.w.state); f.w.transactions.length = 0
        const reason = which === 'suspended' ? 'plan_suspended' : which === 'sealed drift' ? 'sealed_residual_drift' : 'executor'
        const out = await f.pilot()
        expect(out).toMatchObject({status:'skipped',state:'not_started',reason,writeDispatched:false,parts:0,rows:0,pauseVerified:false})
        expect(JSON.stringify(out)).not.toContain('private'); expect(f.w.state).toEqual(state)
        expect(f.w.transactions).toHaveLength(0); expect(f.control.pause).not.toHaveBeenCalled()
    })
    it('reports the verified close Ghost mismatch after the prefix; never retries or attempts the close UPDATE', async () => {
        const f = await pilotFixture(), collect = f.ghost.collect.getMockImplementation()!
        f.ghost.collect.mockImplementationOnce(collect).mockImplementationOnce(async () => { f.flags.drift = true; return collect() })
        expect(await f.pilot()).toMatchObject({status:'halted',state:'suspended',reason:'ghost_mismatch',writeDispatched:true,parts:10,pauseVerified:true})
        expect(f.ghost.collect).toHaveBeenCalledTimes(2)
        expect(f.w.transactions.flatMap(t => t.sql).some(q => q.includes("SET status = 'closed'"))).toBe(false)
    })
    it.each(['campaign','Ghost schema','Ghost UUID','expected totals','original state'] as const)('refuses mismatched %s in fresh Ghost evidence', async which => {
        const f = await pilotFixture()
        const pins = structuredClone(f.ghost.pins)
        if (which === 'campaign') pins.campaignSha256 = hash('wrong')
        if (which === 'Ghost schema') pins.databaseName += 'x'
        if (which === 'Ghost UUID') pins.serverUuid += 'x'
        if (which === 'expected totals') pins.expected.opened++
        if (which === 'original state') f.flags.drift = true
        f.options.ghost = { pins, collect:f.ghost.collect }
        const reason = which === 'original state' || which === 'expected totals' ? 'ghost_mismatch' : 'executor'
        expect(await f.pilot()).toMatchObject({status:'skipped',state:'not_started',reason,writeDispatched:false,parts:0,rows:0,pauseVerified:false})
        expect(deleteLargePart).not.toHaveBeenCalled()
    })
    it.each(['queue','ingestion','lock_error','gate_unavailable','paused'] as const)('fresh %s failure after initial Ghost cannot dispatch the first part', async reason => {
        const f = await pilotFixture()
        f.gate.mockResolvedValueOnce(f.sample).mockImplementationOnce(async () => {
            expect(f.ghost.collect).toHaveBeenCalledOnce(); return { ...f.sample,ok:false,reason }
        })
        expect(await f.pilot()).toMatchObject({status:'skipped',state:'not_started',writeDispatched:false,reason,parts:0,rows:0,pauseVerified:false})
        expect(f.control.pause).not.toHaveBeenCalled(); expect(f.w.transactions).toHaveLength(0)
        expect(deleteLargePart).not.toHaveBeenCalled(); expect(f.gate).toHaveBeenCalledTimes(2)
    })
    it.each(['missing waits','positive waits','unsanitized error','unknown reason','contradiction'] as const)('stops on %s and retains the independently verified prefix', async which => {
        const f = await pilotFixture()
        f.gate.mockImplementation(async () => {
            if (!deleteLargePart.mock.calls.length) return f.sample
            expect(f.calls.at(-1)).toBe('reader:absence:1')
            if (which === 'unsanitized error') throw Error('private SQL')
            if (which === 'unknown reason') return { ...f.sample,ok:false,reason:'private SQL' } as unknown as PilotGate
            if (which === 'contradiction') return { ...f.sample,ok:true,reason:'ingestion' }
            return { ...f.sample, waits:which === 'missing waits' ? null : 1 }
        })
        const result = await f.pilot()
        expect(result).toMatchObject({status:'halted',state:'suspended',reason:which === 'positive waits' ? 'lock_wait':'gate_unavailable',parts:1,rows:1,prefixReconciled:true})
        expect(JSON.stringify(result)).not.toContain('private'); expect(deleteLargePart).toHaveBeenCalledOnce()
    })
    it.each(['pre-close Ghost','final readback'] as const)('an observation after %s cannot be bypassed or unclose a durable closure', async when => {
        const f = await pilotFixture()
        f.gate.mockImplementation(async () => {
            const stop = when === 'final readback' ? f.disconnect.mock.calls.length > 0 : f.ghost.collect.mock.calls.length >= 2
            return stop ? { ...f.sample,ok:false,reason:'queue' } : f.sample
        })
        expect(await f.pilot()).toMatchObject({status:'halted',state:when === 'final readback' ? 'closed':'suspended',reason:'queue',rows:10,parts:10,pauseVerified:true})
        expect(f.w.state.journal[0].status).toBe(when === 'final readback' ? 'closed':'suspended')
    })
    it('cleanly admits exactly 10,000 rows, then a later invocation gates its existing prefix before doing work', async () => {
        const f = await pilotFixture([9999,1,1,1,1])
        expect(await f.pilot()).toMatchObject({status:'partial',reason:'row_budget',state:'partial_verified',rows:10000,parts:101})
        expect(f.w.state.journal[0].status).toBe('open'); expect(f.control.pause).not.toHaveBeenCalled()
        f.gate.mockResolvedValueOnce({ ...f.sample,ok:false,reason:'queue' })
        expect(await f.pilot()).toMatchObject({status:'skipped',state:'not_started',reason:'queue',rows:0,parts:0,pauseVerified:false})
        expect(deleteLargePart).toHaveBeenCalledTimes(101)
    }, 60_000)
    it('refuses the whole next sealed part when the remaining budget cannot fit it', async () => {
        const f = await pilotFixture([9949,9993,1,1,1])
        expect(await f.pilot()).toMatchObject({status:'partial',reason:'row_budget',state:'partial_verified',rows:9950,parts:101})
        expect(await f.pilot()).toMatchObject({status:'completed',state:'closed',rows:10000,parts:107})
    }, 60_000)
    it.each(['Ghost','admission gate','pre-DML','short caller window'] as const)('charges the entire monotonic session including %s and returns a verified zero-DML partial', async when => {
        const f = await pilotFixture(), collect = f.ghost.collect.getMockImplementation()!, del = deleteLargePart.getMockImplementation()!
        if (when === 'Ghost') f.ghost.collect.mockImplementationOnce(async () => { f.time.ms = pilotUsefulMs-1_000; return collect() })
        if (when === 'admission gate') f.gate.mockResolvedValueOnce(f.sample).mockImplementationOnce(async () => { f.time.ms = pilotUsefulMs-1_000; return f.sample })
        if (when === 'short caller window') f.options.deadlineMs = 1_000
        if (when === 'pre-DML') deleteLargePart.mockImplementationOnce(async (...args) => { f.time.ms = pilotUsefulMs-1_000; await args[2]?.(); return del(...args) })
        const result = await f.pilot()
        expect(result).toMatchObject({status:'partial',state:'partial_verified',reason:'time_budget',rows:0,parts:0})
        expect(f.w.state.journal.every(r => r.status === (r.ordinal ? 'pending' : 'open'))).toBe(true)
        expect(f.calls).toEqual(['reader:0','reader:0']); expect(f.control.pause).not.toHaveBeenCalled()
    })
    it('stops cleanly even with every part committed if close preflight used the remaining admission time', async () => {
        const f = await pilotFixture(), collect = f.ghost.collect.getMockImplementation()!
        f.ghost.collect.mockImplementationOnce(collect).mockImplementationOnce(async () => { f.time.ms = pilotUsefulMs-1_000; return collect() })
        expect(await f.pilot()).toMatchObject({status:'partial',state:'partial_verified',parts:10,rows:10,reason:'time_budget',closeMs:null})
        expect(f.w.state.journal[0].status).toBe('open')
        expect(await f.pilot()).toMatchObject({status:'completed',state:'closed',parts:0,rows:0,closeMs:0})
    })
    it.each([1205,1213])('retains the driver lock error %s without counting the staged DELETE or trusting latches', async errno => {
        const f = await pilotFixture(), del = deleteLargePart.getMockImplementation()!
        deleteLargePart.mockImplementationOnce(async (...args) => { await del(...args); throw Object.assign(Error('private'),{code:'P2010',meta:{code:String(errno)}}) })
        f.control.pause.mockRejectedValue(Error('private')); f.flags.loseSuspendAck = true
        expect(await f.pilot()).toMatchObject({status:'halted',state:'unknown',reason:'lock_error',rows:0,parts:0,pauseVerified:false,
            backlogStart:null,waits:null,backlogEnd:null,backlogNet:null})
        expect(f.w.state.present.has('M:b:m0')).toBe(true); expect(deleteLargePart).toHaveBeenCalledOnce()
    })
    it.each([true,false])('unknown ACK never advances; only a reconciled prefix contributes a new part (reconciled=%s)', async reconcile => {
        const f = await pilotFixture(); f.flags.loseNextPartAck = true
        if (!reconcile) vi.mocked(assertLargeResidual).mockResolvedValueOnce(undefined).mockRejectedValue(Error('private'))
        expect(await f.pilot()).toMatchObject({status:'halted',state:'suspended',reason:'commit_unknown',rows:reconcile ? 1:null,parts:reconcile ? 1:null,
            prefixReconciled:reconcile,partMaxMs:null,pauseVerified:true,waits:null,backlogEnd:null,backlogNet:null})
        expect(deleteLargePart).toHaveBeenCalledOnce()
    })
    it('counts an ACKed part only after an exact independent recovery proof; rejects a lookalike commit error from normal readback', async () => {
        const f = await pilotFixture()
        // Part 2 ends parent B (full readback); part 3 is local again.
        readPart.mockReset().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new JournalCommitUnknown(f.plan.planSha256,3,null))
        const report = await f.pilot()
        expect(report).toMatchObject({status:'halted',reason:'executor',state:'suspended',parts:3,rows:3,prefixReconciled:true,waits:null,backlogEnd:null,backlogNet:null})
        expect(f.w.state.journal.filter(r => r.status === 'committed')).toHaveLength(3)
    })
    it('keeps an ACKed slow write unknown if both independent proofs fail; never fills counts from writer ACK', async () => {
        const f = await pilotFixture()
        f.hooks.afterCommit = sql => { if (sql.includes("SET status = 'committed'")) f.time.ms += 2_001 }
        readPart.mockRejectedValueOnce(Error('readback unavailable'))
        vi.mocked(assertLargeResidual).mockResolvedValueOnce(undefined).mockRejectedValue(Error('reconciliation unavailable'))
        expect(await f.pilot()).toMatchObject({status:'halted',state:'suspended',partWriterMaxMs:2001,partMaxMs:null,
            rows:null,parts:null,prefixReconciled:false,pauseVerified:true,writeDispatched:true})
        expect(deleteLargePart).toHaveBeenCalledOnce(); expect(f.w.state.journal[1].status).toBe('committed')
    })
    it('red after a verified budget exit and writer disposal suspends, verifies the prefix, and releases the fence connection', async () => {
        const f = await pilotFixture(), read = readPart.getMockImplementation()!
        readPart.mockImplementationOnce(async (...args) => { await read(...args); f.time.ms = pilotUsefulMs-100_000 })
        f.gate.mockImplementation(async () => f.disconnect.mock.calls.length ? {...f.sample,ok:false,reason:'queue'} : f.sample)
        expect(await f.pilot()).toMatchObject({status:'halted',state:'suspended',reason:'queue',rows:1,parts:1,prefixReconciled:true,
            writeDispatched:true,pauseVerified:true,quarantineWriter:false})
        expect(deleteLargePart).toHaveBeenCalledOnce(); expect(f.disconnect).toHaveBeenCalledTimes(2)
    })
    it('re-admits with a fresh gate even after a green post-part gate; no pilot timing enters the global fixture channel', async () => {
        const f = await pilotFixture(), globalMark = vi.fn()
        let done = 0
        f.gate.mockImplementation(async () => {
            if (deleteLargePart.mock.calls.length === 1 && ++done === 2) return { ...f.sample,ok:false,reason:'queue' }
            return f.sample
        })
        partReadbackComplete.subscribe(globalMark)
        try {
            expect(await f.pilot()).toMatchObject({status:'halted',state:'suspended',parts:1,rows:1,reason:'queue'})
            expect(done).toBe(2); expect(globalMark).not.toHaveBeenCalled()
        } finally { partReadbackComplete.unsubscribe(globalMark) }
    })
    it('close writer repeats the time check immediately before its UPDATE', async () => {
        const f = await pilotFixture()
        f.hooks.beforeWrite = (_,opts) => { if (opts.timeout === 30_000) f.time.ms = pilotUsefulMs-1_000 }
        expect(await f.pilot()).toMatchObject({status:'partial',state:'partial_verified',reason:'time_budget',closeMs:null,parts:10})
        expect(f.w.transactions.filter(tx=>tx.sql.some(q=>q.includes("SET status = 'closed'")))).toHaveLength(0)
        expect(f.w.state.journal[0].status).toBe('open')
    })
    it.each(['part','close'] as const)('wall expiry at the last %s DML guard refuses even while monotonic time is green', async kind => {
        const f = await pilotFixture(), day = '2026-01-03', start = Date.parse(day+'T12:00:00Z'), expiresMs = start+600_000
        let wall = start
        Object.assign(f.options,pilotWindow({day,expiresMs,deadlineMs:pilotUsefulMs,nowMs:() => f.time.ms,utcNow:() => wall}))
        expect(f.options.deadlineMs).toBe(600_000)
        if (kind === 'part') {
            const del = deleteLargePart.getMockImplementation()!
            deleteLargePart.mockImplementationOnce(async (...args) => { wall = expiresMs; await args[2]!(); return del(...args) })
        } else {
            f.w.absentResidual = () => { wall = expiresMs; return false } // during writer-side retained-key proof
        }
        expect(await f.pilot()).toMatchObject({status:kind === 'part' ? 'skipped':'halted',state:kind === 'part' ? 'not_started':'suspended',
            reason:'approval_invalid',writeDispatched:kind === 'close',pauseVerified:kind === 'close',parts:kind === 'part' ? 0 : 10})
        expect(wall).toBe(expiresMs); expect(f.time.ms).toBe(0)
        expect(f.w.transactions.flatMap(t => t.sql).some(q => q.includes("SET status = 'closed'"))).toBe(false)
        if (kind === 'part') expect(f.w.state.present.has('M:b:m0')).toBe(true)
    })
    it('observes PAUSE first established inside the close writer proof; never issues the closed UPDATE', async () => {
        const f = await pilotFixture()
        f.w.absentResidual = () => { f.flags.paused = true; return false }
        expect(await f.pilot()).toMatchObject({status:'halted',state:'suspended',reason:'paused',pauseVerified:true,parts:10})
        expect(f.w.probes.length).toBeGreaterThan(0)
        expect(f.w.transactions.flatMap(t => t.sql).some(q => q.includes("SET status = 'closed'"))).toBe(false)
        expect(f.w.state.journal[0].finalEvidenceJson).toBeNull()
    })
    it('records a part independently verified at the deadline, halts, and never dispatches its successor', async () => {
        const f = await pilotFixture(), read = readPart.getMockImplementation()!
        f.options.deadlineMs = 600_000
        readPart.mockImplementationOnce(async (...args) => { await read(...args); f.time.ms=600_000 })
        expect(await f.pilot()).toMatchObject({status:'halted',reason:'executor',state:'suspended',parts:1,rows:1,pauseVerified:true})
        expect(deleteLargePart).toHaveBeenCalledOnce(); expect(f.gate).toHaveBeenCalledTimes(2)
        expect(f.w.state.journal.filter(r => r.status === 'committed')).toHaveLength(1)
    })
    it.each(['green gate','partial cleanup'] as const)('overrun during %s halts instead of returning a clean time partial', async phase => {
        const f = await pilotFixture(); f.options.deadlineMs = 600_000
        if (phase === 'green gate') f.gate.mockResolvedValueOnce(f.sample).mockImplementationOnce(async () => { f.time.ms=600_000; return f.sample })
        else {
            f.time.ms=599_000 // still time to prove a clean partial, but not to admit the first part
            f.disconnect.mockImplementationOnce(async () => { f.time.ms=600_001 })
        }
        expect(await f.pilot()).toMatchObject({status:'skipped',reason:'executor',state:'not_started',parts:0,pauseVerified:false})
        expect(deleteLargePart).not.toHaveBeenCalled()
        expect(f.w.transactions.some(t => t.options.timeout === 7_000)).toBe(false)
    })
    it('exhausted reconciliation tail keeps PAUSE and reports uncertainty rather than dispatching a late fence', async () => {
        const f = await pilotFixture(); f.options.deadlineMs = 600_000
        f.gate.mockImplementation(async () => { if (deleteLargePart.mock.calls.length) f.time.ms=600_000; return f.sample })
        f.hooks.beforeRead = () => { if (f.flags.paused) f.time.ms=630_000 } // time spent acquiring the stop view
        expect(await f.pilot()).toMatchObject({status:'halted',reason:'executor',state:'unknown',parts:1,pauseVerified:true,prefixReconciled:false})
        expect(f.w.transactions).toHaveLength(1); expect(f.w.state.journal[0].status).toBe('open')
    })
    it('does not turn a lost close ACK into success or count the close as a part', async () => {
        const f = await pilotFixture(); f.flags.loseCloseAck = true
        expect(await f.pilot()).toMatchObject({status:'halted',state:'closed',reason:'commit_unknown',rows:10,parts:10,
            prefixReconciled:true,pauseVerified:true,closeMs:null,waits:null,backlogEnd:null,backlogNet:null})
    })
    it('does not claim timely completion if final cleanup overruns even the reserved tail', async () => {
        const f = await pilotFixture()
        f.disconnect.mockImplementationOnce(async () => { f.time.ms = 900_001 })
        expect(await f.pilot()).toMatchObject({status:'halted',state:'closed',reason:'executor',rows:10,parts:10,pauseVerified:true})
    })
    it('bounds a stuck initial gate without PAUSE or header mutation', async () => {
        const f = await pilotFixture(); let entered!: () => void
        const waiting = new Promise<void>(resolve => { entered=resolve })
        f.gate.mockImplementationOnce(() => { entered(); return new Promise(() => {}) })
        f.control.pause.mockRejectedValue(Error('private'))
        vi.useFakeTimers()
        try {
            const run = f.pilot(); await waiting; await vi.advanceTimersByTimeAsync(10_001)
            expect(await run).toMatchObject({status:'skipped',state:'not_started',reason:'gate_unavailable',parts:0,pauseVerified:false})
        } finally { vi.useRealTimers() }
    })
})