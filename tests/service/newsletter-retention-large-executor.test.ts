import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '../../lib/generated/index.js'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { executeLargePlan } from '../../service/newsletter-retention-large-executor.js'
import { applyLargeJournalPart, persistLargePlan, resumeLargeJournal, suspendLargeJournal } from '../../service/newsletter-retention-large-journal.js'
import { assertLargeResidual, deleteLargePart } from '../../service/newsletter-retention-large-residual.js'
import { batchId, created, fixture, hash, mark, Model, type FakeTx, type Options } from './newsletter-retention-large-journal-model.js'

// Exercise the real seal, journal, file reader and executor. Only the separate
// row/lock-proof module is replaced; its SQL has its own tests and hosted fixture.
vi.mock('../../service/newsletter-retention-large-residual.js', () => ({ assertLargeResidual: vi.fn(), deleteLargePart: vi.fn() }))
const clean: string[] = []
afterEach(async () => { vi.resetAllMocks(); await Promise.all(clean.splice(0).map(p => rm(p, { recursive:true, force:true }))) })
async function scenario(attested = true) {
    const w = new Model(), r = new Model(), ids = new WeakMap<object, 'reader' | 'writer'>()
    r.sessionId = BigInt(2)
    const pins = { campaignSha256:hash(batchId), databaseName:'ghost', serverUuid:'ghost-id', expected:{ recipients:1, delivered:1, failed:0, opened:0 } }
    const recipients = [{ digest:hash('one recipient'), deliveredAt:created.toISOString(), failedAt:null, openedAt:null }]
    const plan = fixture('manifest', ghostStateSha256(pins, {totals:pins.expected,recipients}), undefined, attested)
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
    const disconnect = vi.fn(async () => {})
    const writer = { $disconnect:disconnect, async $transaction<T>(fn: (tx: FakeTx) => Promise<T>, opts: Options) {
        const result = await w.$transaction(tx => { ids.set(tx,'writer'); return fn(tx) }, opts)
        const sql = w.transactions.at(-1)!.sql.join(' ')
        if (flags.loseNextPartAck && sql.includes("SET status = 'committed'")) throw new Error('private ACK')
        if (flags.loseCloseAck && sql.includes("SET status = 'closed'")) throw new Error('private ACK')
        if (flags.loseSuspendAck && sql.includes('SET status = ?')) throw new Error('private ACK')
        return result
    } } as unknown as PrismaClient
    const reader = { $transaction<T>(fn: (tx: FakeTx) => Promise<T>, opts: Options) {
        r.state = structuredClone(w.state)
        return r.$transaction(tx => { ids.set(tx,'reader'); return fn(tx) }, opts)
    } } as unknown as PrismaClient
    const calls: string[] = []
    vi.mocked(assertLargeResidual).mockImplementation(async (tx, current, prefix) => {
        expect(current.planSha256).toBe(plan.planSha256)
        calls.push(`${ids.get(tx)}:${prefix}`)
        if (ids.get(tx) === 'reader') {
            expect(r.state.present.has('M:b:m1')).toBe(prefix === 0)
            expect(r.state.present.has('B:b:b')).toBe(prefix < 2)
        }
    })
    vi.mocked(deleteLargePart).mockImplementation(async (tx, current, ordinal) => {
        expect(calls.at(-1)).toBe(`writer:${ordinal - 1}`)
        return mark(tx as unknown as FakeTx, { ...current.parts[ordinal-1], ...current })
    })
    const opts = { writer, reader, control, ghost, maxParts:1, planSha256:plan.planSha256, manifestSha256:hash('manifest') }
    const run = (maxParts=1) => executeLargePlan({ ...opts, maxParts })
    return { run, opts, plan, w, r, flags, calls, ghost, control, disconnect }
}

describe('single-lane large executor (offline)', () => {
    it('inspects but cannot execute an otherwise valid legacy journal', async () => {
        const f = await scenario(false)
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended')
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','pending','pending'])
        expect(assertLargeResidual).not.toHaveBeenCalled(); expect(deleteLargePart).not.toHaveBeenCalled()
    })
    it('verifies partial, resumes only from a proved prefix, closes, and re-verifies a terminal receipt without replay', async () => {
        const f = await scenario()
        expect(await f.run()).toEqual({ state:'partial', committedThisRun:1, committedParts:1 })
        expect(f.calls).toEqual(['reader:0','writer:0','reader:1','reader:1'])
        expect(f.ghost.collect).toHaveBeenCalledTimes(2)
        expect(await f.run()).toEqual({ state:'closed', committedThisRun:1, committedParts:2 })
        expect(f.calls).toContain('writer:1'); expect(f.ghost.collect).toHaveBeenCalledTimes(4)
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
        }
        for (const { sql } of f.r.transactions) {
            expect(sql[0]).toBe('SET SESSION lock_wait_timeout = 1'); expect(sql[1]).toContain('@@session.lock_wait_timeout')
        }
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
        const f = await scenario(), del = vi.mocked(deleteLargePart).getMockImplementation()!
        vi.mocked(deleteLargePart).mockImplementationOnce(async (...args) => { const n = await del(...args); f.flags.paused = true; return n })
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended')
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','pending','pending']); expect(f.w.state.present.has('M:b:m1')).toBe(true)
    })
    it('does not replay an unknown ACK even when a new primary snapshot sees the committed receipt', async () => {
        const f = await scenario(); f.flags.loseNextPartAck = true
        await expect(f.run(2)).rejects.toThrow('commit outcome unknown; PAUSE verified; suspended')
        expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','committed','pending']); expect(deleteLargePart).toHaveBeenCalledOnce()
    })
    it('cannot suspend a terminal header after a lost close ACK; reports the latch, not success', async () => {
        const f = await scenario(); f.flags.loseCloseAck = true
        await expect(f.run(2)).rejects.toThrow('commit outcome unknown; PAUSE verified; already closed'); expect(deleteLargePart).toHaveBeenCalledTimes(2)
    })
    it('requires an exact prior receipt even between independent readback and the next part', async () => {
        const f = await scenario(); await f.run(); const collect = f.ghost.collect.getMockImplementation()!
        f.ghost.collect.mockImplementationOnce(async () => { f.w.state.journal[1].committedAtUtc = new Date(1); return collect() })
        await expect(f.run()).rejects.toThrow('PAUSE verified; suspended'); expect(deleteLargePart).toHaveBeenCalledOnce()
    })
    it('stops after the actual commit on readback failure; never advances to the next part', async () => {
        const f = await scenario()
        const prove = vi.mocked(assertLargeResidual).getMockImplementation()!
        vi.mocked(assertLargeResidual).mockImplementation(async (...args) => { await prove(...args); if (f.calls.at(-1) === 'reader:1') throw Error('private residual') })
        await expect(f.run(2)).rejects.toThrow('PAUSE verified; suspended')
        expect(deleteLargePart).toHaveBeenCalledOnce(); expect(f.w.state.journal.map(r => r.status)).toEqual(['suspended','committed','pending'])
    })
    it('retains the committed prefix and pauses if readback cannot bound its new session MDL wait', async () => {
        const f = await scenario(), del = vi.mocked(deleteLargePart).getMockImplementation()!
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
