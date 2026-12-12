import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { executorSeedRows, scaleEvent, timingStats } from './large-executor-mysql84'
import { exerciseLargePilot } from './large-pilot-mysql84'
import { snapshotSeed } from './large-snapshot-mysql84'
import { sealAttestedPlan, verifySealedPlan } from '../../service/newsletter-retention-large-plan'

// DB-free validation of the oracle only. MySQL semantics are exercised by the hosted hook.
describe('hosted large snapshot fixture oracle', () => {
    it('uses the exact executor admission ceiling with real multi-parent linkage and multibyte payloads', () => {
        const { B,M,E,N,siteId,address } = executorSeedRows('scale',true)
        const expected = { B:B.length, M:M.length, E:E.length, N:N.length }
        expect(expected).toEqual({ B:13, M:10800, E:13, N:49187 })
        const hash = (s: string) => createHash('sha256').update(s).digest('hex')
        const digest = (r: typeof M[number]) => ({ ...r, digest:hash(address(r.id)) })
        const plan = sealAttestedPlan({ siteId, batchId:'scale', campaignSha256:hash('scale'), manifestSha256:hash('manifest'),
            databaseName:'test',serverUuid:'test',ghostStateSha256:hash('state'),cutoffUtc:'2021-01-01T00:00:00.000Z',partSize:500,expected },
        { B,M:M.map(digest),E:E.map(digest),N }); verifySealedPlan(plan)
        expect(plan.parts).toHaveLength(158)
        expect(JSON.parse(plan.headerJson).parents.map(({counts:c}: { counts: typeof expected }) => c.M+c.E+c.N)).toEqual([36000,...Array(12).fill(2000)])
        for (const n of [N[0],N.at(-1)!]) {
            const event = scaleEvent(n); expect(Buffer.byteLength(event)).toBe(5120); expect(event.length).toBeLessThan(5120)
            expect(JSON.parse(event)).toMatchObject({ notificationId:n.notificationId,mail:{ messageId:n.messageId } })
        }
    })
    it('seals the hosted routine fixture with an indivisible overflow and an exactly full second night', () => {
        expect(typeof exerciseLargePilot).toBe('function') // import-only; never boot a DB here
        const batchId = 'exec-pilot-budget', {B,M,E,N,siteId,address} = executorSeedRows(batchId,false,false,[3,19896])
        const hash = (s:string) => createHash('sha256').update(s).digest('hex')
        const digest = (r:typeof M[number]) => ({...r,digest:hash(address(r.id))})
        const plan = sealAttestedPlan({siteId,batchId,campaignSha256:hash(batchId),manifestSha256:hash('manifest'),
            databaseName:'test',serverUuid:'test',ghostStateSha256:hash('state'),cutoffUtc:'2021-01-01T00:00:00.000Z',
            expected:{B:B.length,M:M.length,E:E.length,N:N.length},partSize:100},{B,M:M.map(digest),E:E.map(digest),N})
        verifySealedPlan(plan)
        const sizes = plan.parts.map(p => p.rowCount)
        expect(sizes.slice(0,4)).toEqual([3,1,2,1]); expect(sizes[103]).toBe(100)
        expect(sizes.slice(0,103).reduce((a,b) => a+b,0)).toBe(9907)
        expect(sizes.slice(103).reduce((a,b) => a+b,0)).toBe(10000)
        expect(Math.max(...sizes)).toBe(100)
    })
    it('reports the first sample, nearest-rank p95 and worst without dropping the first part or rounding down', () => {
        expect(timingStats([5000.01,...Array.from({length:19},(_,i) => i+1)])).toEqual({ n:20,firstMs:5001,p95Ms:19,worstMs:5001 })
        expect(timingStats([2.1])).toEqual({ n:1,firstMs:3,p95Ms:3,worstMs:3 })
    })
    it('has 12 linked parents, exactly 30k children, both final states, and a multi-page event group', () => {
        const { rows, totals, recipients } = snapshotSeed(), [b] = rows.B
        const counts = { B: rows.B.length, M: rows.M.length, E: rows.E.length, N: rows.N.length }
        expect(counts).toEqual({ B: 12, M: 12000, E: 12, N: 17988 })
        expect(counts.M + counts.E + counts.N).toBe(30000)
        expect(new Set(recipients.map(r => r.digest)).size).toBe(recipients.length)
        expect(totals).toEqual({ recipients: recipients.length, delivered: recipients.filter(r => r.deliveredAt).length,
            failed: recipients.filter(r => r.failedAt).length, opened: recipients.filter(r => r.openedAt).length })
        const firstGroup = new Set(rows.M.slice(0, 128).map(m => m.messageId))
        expect(rows.N.filter(n => firstGroup.has(n.messageId)).length).toBeGreaterThan(512)
        const digest = (s: string) => createHash('sha256').update(s).digest('hex')
        const plan = sealAttestedPlan({ siteId: b.siteId, batchId: b.batchId, campaignSha256: digest(b.batchId),
            databaseName: 'fixture', serverUuid: 'fixture', ghostStateSha256: digest('state'), manifestSha256: digest('manifest'),
            partSize: 500, cutoffUtc: '2021-01-01T00:00:00.000Z', expected: counts }, rows)
        verifySealedPlan(plan)
        expect(plan.parts.reduce((n, p) => n + p.rowCount, 0)).toBe(30012)
    })
})
