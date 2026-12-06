import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { runBatch } from '../scripts/retention-batch.mjs'

const digest = (n: number) => n.toString(16).padStart(64, '0')
const campaign = (id: number, messages = 10, errors = 0, notifications = 10) => ({ campaignSha256: digest(id),
    counts: { batches: 1, messages, errors, notifications }, ghost: { recipients: messages, delivered: messages, failed: 0, opened: 0 } })
type Campaign = ReturnType<typeof campaign>
const receipt = (c: Campaign, mode: string) => ({
    state: mode === 'simulate' ? 'preflight_ok' : 'committed_proxy_verified_ghost_pending', counts: { ...c.counts },
    ghostSnapshotSha256: digest(101), ghostStateSha256: digest(102),
})
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'retention-batch-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
function fixture(campaigns = [campaign(1), campaign(2)], mode = 'apply') {
    return { manifest: { campaigns, skips: [] as {reason: string, count: number}[] }, mode, lockPath: join(dir, 'lock'), pausePath: join(dir, 'pause'),
        gate: vi.fn<(c: Campaign) => Promise<boolean>>().mockResolvedValue(true), execute: vi.fn(async (c: Campaign, m: string) => receipt(c, m)),
        postVerify: vi.fn<(c: Campaign, r: unknown) => Promise<boolean>>().mockResolvedValue(true),
        report: vi.fn<(summary: unknown) => Promise<void>>().mockResolvedValue(undefined) }
}
const moduleUrl = pathToFileURL(resolve('scripts/retention-batch.mjs')).href
function childProgram(f: ReturnType<typeof fixture>, mode: string, gate: string) {
    return `import {runBatch} from ${JSON.stringify(moduleUrl)};
        const s=await runBatch({...${JSON.stringify({ manifest: f.manifest, lockPath: f.lockPath, pausePath: f.pausePath, mode })},
        gate: ${gate}, execute:()=>{throw Error('unexpected')},postVerify:()=>false,report:()=>{}});console.log(JSON.stringify(s));`
}

describe('bounded sequential retention batch', () => {
    it('sorts by messages + errors, then notifications and hash; gate skips consume attempts', async () => {
        const f = fixture([campaign(3, 2, 2, 1), campaign(2, 4, 0, 1), campaign(1, 4, 0, 2), campaign(4, 1, 7, 0)])
        f.manifest.skips = [{ reason: 'orphan', count: 3 }, { reason: 'orphan', count: 1 }]
        f.gate.mockRejectedValueOnce(new Error('recent_batches'))
        const s = await runBatch({ ...f, limit: 2 })
        expect(f.gate.mock.calls.map(([c]) => c.campaignSha256)).toEqual([digest(2), digest(3)])
        expect(f.execute).toHaveBeenCalledTimes(1); expect(f.postVerify).toHaveBeenCalledTimes(1)
        expect(s).toMatchObject({ status: 'completed', eligible: 4, attempted: 2, succeeded: 1, skipped: 5,
            skips: { recent_batches: 1, orphan: 4 }, counts: campaign(3, 2, 2, 1).counts,
            receipts: [{ ...receipt(campaign(3, 2, 2, 1), 'apply'), campaignSha256: digest(3), ghostVerified: true }] })
        expect(f.report.mock.calls).toEqual([[s]])
    })
    it('defaults to ten attempts and passes simulate through to the gated preflight executor only', async () => {
        const f = fixture(Array.from({ length: 11 }, (_, i) => campaign(i)), 'simulate')
        const s = await runBatch(f)
        expect(s).toMatchObject({ limit: 10, attempted: 10, succeeded: 10, status: 'completed' })
        expect(f.gate).toHaveBeenCalledTimes(10); expect(f.execute.mock.calls.map(([, mode]) => mode)).toEqual(Array(10).fill('simulate'))
        expect(f.postVerify).not.toHaveBeenCalled()
    })
    it.each([-1, 0, 101, 1.5, NaN])('rejects invalid limit %s before executing', async limit => {
        const f = fixture(); expect(await runBatch({ ...f, limit })).toMatchObject({ status: 'halted', reason: 'invalid_input' })
        expect(f.gate).not.toHaveBeenCalled(); expect(f.report).toHaveBeenCalledOnce()
    })
    it('rejects duplicate commitments, bad counts, invalid hash and missing postVerify before any apply', async () => {
        for (const f of [fixture([campaign(1), campaign(1)]), fixture([campaign(1), campaign(2, -1)]),
            fixture([{ ...campaign(1), campaignSha256: `${digest(1)}\n` }]), { ...fixture(), postVerify: undefined }]) {
            expect(await runBatch(f)).toMatchObject({ status: 'halted', attempted: 0 }); expect(f.execute).not.toHaveBeenCalled()
        }
    })
    it.each(['initial', 'after_gate', 'between_campaigns'])('honors pause %s and reports without another DML', async point => {
        const f = fixture(); const pause = () => writeFileSync(f.pausePath, '')
        if (point === 'initial') pause()
        if (point === 'after_gate') f.gate.mockImplementationOnce(async () => { pause(); return true })
        if (point === 'between_campaigns') f.postVerify.mockImplementationOnce(async () => { pause(); return true })
        const s = await runBatch(f)
        expect(s).toMatchObject({ status: 'paused', attempted: point === 'initial' ? 0 : 1, succeeded: point === 'between_campaigns' ? 1 : 0 })
        expect(f.execute).toHaveBeenCalledTimes(s.succeeded); expect(f.report.mock.calls).toEqual([[s]]); expect(existsSync(f.lockPath)).toBe(false)
    })
    it('skips exact pre-DML executor failures only and redacts non-enumerated manifest reasons', async () => {
        const f = fixture(); f.execute.mockRejectedValueOnce(new Error('preflight_failed: Ghost parity'))
        f.manifest.skips.push({ reason: 'private@example.invalid', count: 2 })
        const s = await runBatch(f)
        expect(s).toMatchObject({ status: 'completed', skipped: 3, skips: { ghost_parity: 1, other_manifest_skip: 2 }, succeeded: 1 })
        expect(JSON.stringify(s)).not.toContain('private@'); expect(existsSync(f.pausePath)).toBe(false)
    })
    it('keeps mixed operational skips distinct and refuses a non-true gate response', async () => {
        const f = fixture([campaign(1), campaign(2), campaign(3)], 'simulate')
        f.gate.mockRejectedValueOnce(Error('newsletter_notifications_over_limit'))
            .mockRejectedValueOnce(Error('transactionalNotificationsDlq_unavailable')).mockResolvedValueOnce(false)
        expect(await runBatch(f)).toMatchObject({ status: 'halted', reason: 'gate_failed', attempted: 3,
            skipped: 2, skips: { newsletter_notifications_over_limit: 1, transactionalNotificationsDlq_unavailable: 1 } })
        expect(f.execute).not.toHaveBeenCalled()
    })
    it('retains the lock if an uncertain apply cannot set the pause latch', async () => {
        const f = fixture(); const parent = join(dir, 'controls'); mkdirSync(parent, { mode: 0o700 }); f.pausePath = join(parent, 'pause')
        f.execute.mockImplementationOnce(async () => { rmSync(parent, { recursive: true }); throw Error('commit_unknown') })
        expect(await runBatch(f)).toMatchObject({ status: 'halted', reason: 'commit_unknown' }); expect(existsSync(f.lockPath)).toBe(true)
        mkdirSync(parent, { mode: 0o700 }); expect(await runBatch(f)).toMatchObject({ status: 'locked', attempted: 0 })
        expect(f.execute).toHaveBeenCalledOnce()
    })
    it.each(['commit_unknown', 'preflight_failed: Ghost parity private@example.invalid', 'queue_busy'])('never retries uncertain apply %s', async error => {
        const f = fixture(); f.execute.mockRejectedValueOnce(new Error(error))
        const s = await runBatch(f)
        expect(s).toMatchObject({ status: 'halted', reason: error === 'commit_unknown' ? error : 'execution_failed', attempted: 1, succeeded: 0,
            stoppedCampaignSha256: digest(1) }); expect(JSON.stringify(s)).not.toContain('private@'); expect(f.report.mock.calls).toEqual([[s]])
        expect(f.postVerify).not.toHaveBeenCalled(); expect(await runBatch(f)).toMatchObject({ status: 'paused', attempted: 0 })
        expect(f.execute).toHaveBeenCalledOnce(); expect(existsSync(f.lockPath)).toBe(false)
    })
    it.each(['counts', 'state', 'snapshot', 'stateHash', 'campaign'])('halts on malformed %s receipt before another campaign', async bad => {
        const f = fixture(); const r = receipt(campaign(1), 'apply')
        if (bad === 'counts') r.counts.messages++
        if (bad === 'state') r.state = 'preflight_ok'
        if (bad === 'snapshot') r.ghostSnapshotSha256 = `${r.ghostSnapshotSha256}\n`
        if (bad === 'stateHash') r.ghostStateSha256 = 'private@example.invalid'
        if (bad === 'campaign') Object.assign(r, { campaignSha256: digest(2) })
        f.execute.mockResolvedValueOnce(r)
        expect(await runBatch(f)).toMatchObject({ status: 'halted', reason: 'invalid_receipt', attempted: 1, succeeded: 0, receipts: [] })
        expect(f.postVerify).not.toHaveBeenCalled(); expect(existsSync(f.pausePath)).toBe(true)
    })
    it.each(['mismatch', 'exception'])('postreadback %s reports pending receipt without claiming success or retrying', async fail => {
        const f = fixture(); const r = { ...receipt(campaign(1), 'apply'), recipient: 'private@example.invalid' }; f.execute.mockResolvedValueOnce(r)
        if (fail === 'exception') f.postVerify.mockRejectedValueOnce(Error(r.recipient)); else f.postVerify.mockResolvedValueOnce(false)
        const s = await runBatch(f)
        expect(s).toMatchObject({ status: 'halted', reason: 'ghost_readback_failed', succeeded: 0, counts: { messages: 0 }, receipts: [{ ghostVerified: false }] })
        expect(f.postVerify.mock.calls[0]).toEqual([campaign(1), { ...receipt(campaign(1), 'apply'), campaignSha256: digest(1) }])
        expect(f.execute).toHaveBeenCalledOnce(); expect(JSON.stringify(s)).not.toContain(r.recipient); expect(existsSync(f.pausePath)).toBe(true)
    })
    it('unknown gate failure is sanitized, and lock is released on both gate and reporting exceptions', async () => {
        const f = fixture(); f.gate.mockRejectedValueOnce(new Error('private@example.invalid'))
        const s = await runBatch(f); expect(s).toMatchObject({ status: 'halted', reason: 'gate_failed' }); expect(f.execute).not.toHaveBeenCalled()
        expect(JSON.stringify(s)).not.toContain('private@'); expect(existsSync(f.lockPath)).toBe(false)
        f.report.mockRejectedValueOnce(new Error('private@example.invalid')); await expect(runBatch(f)).rejects.toThrow(/^report_failed$/)
        expect(existsSync(f.lockPath)).toBe(false); expect(existsSync(f.pausePath)).toBe(true)
    })
    it('requires a private non-symlink control directory; a dangling pause symlink still pauses', async () => {
        const f = fixture(); const nested = join(dir, 'nested'); mkdirSync(nested); chmodSync(nested, 0o755)
        expect(await runBatch({ ...f, lockPath: join(nested, 'lock') })).toMatchObject({ status: 'halted' })
        chmodSync(nested, 0o700); symlinkSync(nested, join(dir, 'link'))
        expect(await runBatch({ ...f, pausePath: join(dir, 'link', 'pause') })).toMatchObject({ status: 'halted' })
        symlinkSync(join(dir, 'missing'), f.pausePath); expect(await runBatch(f)).toMatchObject({ status: 'paused' }); expect(f.gate).not.toHaveBeenCalled()
    })
    it('a separate process cannot acquire during reporting, including when the holder then throws', async () => {
        const f = fixture([campaign(1)], 'simulate')
        let entered!: () => void, release!: () => void
        const reporting = new Promise<void>(r => { entered = r }), hold = new Promise<void>(r => { release = r })
        f.report.mockImplementationOnce(async () => { entered(); await hold; throw Error('private@example.invalid') })
        const holder = runBatch(f); await reporting
        try {
            const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', childProgram(f, 'apply', '()=>true')])
            expect(JSON.parse(stdout)).toMatchObject({ status: 'locked', attempted: 0, receipts: [] }); expect(existsSync(f.lockPath)).toBe(true)
        } finally { release(); await expect(holder).rejects.toThrow(/^report_failed$/) }
        expect(await runBatch(f)).toMatchObject({ status: 'completed' })
    })
    it('SIGKILL of the owning process leaves an unreclaimed lock even for simulations', async () => {
        const f = fixture([campaign(1)], 'simulate')
        const child = spawn(process.execPath, ['--input-type=module', '-e', childProgram(f, 'apply',
            'async()=>{process.send("locked"); await new Promise(()=>setInterval(()=>{},60000))}')], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
        const exit = once(child, 'exit')
        try {
            expect(await Promise.race([once(child, 'message'), exit])).toEqual(['locked', undefined])
            expect(await runBatch(f)).toMatchObject({ status: 'locked' })
        } finally { child.kill('SIGKILL'); await exit }
        expect(await runBatch(f)).toMatchObject({ status: 'locked', attempted: 0 }); expect(existsSync(f.lockPath)).toBe(true)
        expect(f.report).toHaveBeenCalledTimes(2); expect(f.execute).not.toHaveBeenCalled()
    })
})
