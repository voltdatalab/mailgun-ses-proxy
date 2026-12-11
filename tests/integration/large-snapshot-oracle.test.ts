import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { snapshotSeed } from './large-snapshot-mysql84'
import { sealAttestedPlan, verifySealedPlan } from '../../service/newsletter-retention-large-plan'

// DB-free validation of the oracle only. MySQL semantics are exercised by the hosted hook.
describe('hosted large snapshot fixture oracle', () => {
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
