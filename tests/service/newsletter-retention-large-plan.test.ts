import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { sealAttestedPlan, sealPlan, verifyPlanHeader, verifySealedPlan, type LargePlanRows, type LargePlanScope, type SealedPlan } from '../../service/newsletter-retention-large-plan.js'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const created = new Date('2026-01-01T00:00:00.000Z'), cutoffUtc = '2026-01-01T00:00:00.001Z'
const siteId = 'site', batchId = 'campaign'
const tables = ['N', 'E', 'M', 'B'] as const
type Rows = { [K in keyof LargePlanRows]: LargePlanRows[K][number][] }
function fixture(parents = 2, messages = 1, errors = 1, notifications = 1) {
    const rows: Rows = { B: [], M: [], E: [], N: [] }
    for (let i = 0; i < parents; i++) {
        const parent = `p-${i}`
        rows.B.push({ id: parent, siteId, batchId, created })
        for (const [t, count] of [['E', errors], ['M', messages]] as const) for (let j = 0; j < count; j++) {
            const id = `${parent}-${t}-${j}`
            rows[t].push({ id, newsletterBatchId: parent, messageId: `ses:${id}`, created })
        }
        for (let j = 0; j < notifications; j++) {
            const id = `${parent}-N-${j}`
            rows.N.push({ id, notificationId: `sns:${id}`, messageId: `ses:${parent}-M-${j % messages}`, created, timestamp: created })
        }
    }
    const scope: LargePlanScope = { siteId, batchId, campaignSha256: hash(batchId), manifestSha256: hash('manifest'),
        ghostStateSha256: hash('state'), databaseName: 'proxy', serverUuid: 'server', cutoffUtc,
        expected: { B: parents, M: rows.M.length, E: rows.E.length, N: rows.N.length } }
    return { scope, rows }
}
type Fixture = ReturnType<typeof fixture>
function small() { const { scope, rows } = fixture(); return sealPlan(scope, rows) }

describe('sealPlan', () => {
    it('matches the v1 journal wire-format vector', () => {
        const { scope, rows } = fixture(1, 0, 1, 0)
        const plan = sealPlan(scope, rows)
        expect(plan.parts.map(p => p.partSha256)).toEqual([
            '168589131e2ddb1c29e2add80463b00e4408d86b79dbf43a24c73a7835639aa3',
            '7eb5d5348ca1d831db67e713072bb5bbab6bbb452dc52bd3bd9e8d575e8e9202',
        ])
        expect(plan.planSha256).toBe('a9fddd2c39c0a4d0eafd1999340bc3d4ee3fb33111330b58a01f85c45bd85e0f')
        expect(sealPlan({ ...scope, partSize: 100 }, rows)).toEqual(plan)
        const regime = sealPlan({ ...scope, partSize: 500 }, rows)
        expect(regime.parts).toEqual(plan.parts) // Identical tiny bodies still get distinct policy seals.
        expect(regime.planSha256).toBe('a59b24d5ffe97cb9886a2281b102aaa2a9ba9bf50c539012f65a57304b8e8aa0')
    })
    it.each([
        { partSize: 100, p: 12, m: 1000, e: 0, n: 1500 },
        { partSize: 500, p: 19, m: 1001, e: 499, n: 1650 },
    ] as const)('covers all recovery keys at $partSize rows per part for $p parents', ({ partSize, p, m, e, n }) => {
        const { scope, rows } = fixture(p, m, e, n)
        if (partSize === 500) scope.partSize = partSize // Exercise the default pilot without an override.
        const plan = sealPlan(scope, rows), h = verifyPlanHeader(plan.planSha256, plan.headerJson)
        verifySealedPlan(plan)
        expect(h.scope).toEqual({ ...scope, partSize })
        expect(hash(plan.headerJson)).toBe(plan.planSha256)
        const parentOf = new Map(rows.M.map(r => [r.messageId, r.newsletterBatchId]))
        let ordinal = 0
        for (const [i, parent] of rows.B.map(b => b.id).sort().entries()) {
            expect(h.parents[i]).toEqual({ parentId: parent, counts: { B: 1, M: m, E: e, N: n } })
            for (const t of tables) {
                const keys = t === 'B' ? [[parent]] : t === 'N' ? rows.N.filter(r => parentOf.get(r.messageId) === parent)
                    .map(r => [r.id, r.messageId, r.notificationId]) : rows[t].filter(r => r.newsletterBatchId === parent).map(r => [r.id, r.messageId])
                // All identifiers in this fixture are ASCII; check order independently.
                keys.sort((a, b) => a[0] < b[0] ? -1 : 1)
                for (let j = 0; j < keys.length; j += partSize, ordinal++) {
                    const part = plan.parts[ordinal], body = JSON.parse(part.bodyJson), slice = keys.slice(j, j + partSize)
                    expect([part.ordinal, body.ordinal, part.rowCount, body.parentId, body.table]).toEqual([ordinal + 1, ordinal + 1, slice.length, parent, t])
                    expect(body.rows).toEqual(slice)
                    expect(h.partHashes[ordinal]).toBe(hash(part.bodyJson))
                }
            }
        }
        expect(plan.parts).toHaveLength(ordinal)
        for (const t of tables) rows[t].reverse()
        const again = sealPlan(scope, rows)
        expect(again.planSha256).toBe(plan.planSha256)
        expect(again.parts.map(p => p.bodyJson === plan.parts[p.ordinal - 1].bodyJson).every(Boolean)).toBe(true)
    }, 20_000)

    it('uses UTF-8 byte order rather than locale or UTF-16 order; admits errors-only parents', () => {
        const { scope, rows } = fixture(2, 0, 1, 0)
        for (const [i, id] of ['\u{10000}', '\ue000'].entries()) {
            rows.B[i].id = rows.E[i].newsletterBatchId = id
        }
        for (const [id, messageId] of [['\ue000', 'A'], ['\u{10000}', 'a']]) rows.E.push({ ...rows.E[0], id, messageId })
        scope.expected.E += 2
        const plan = sealPlan(scope, rows)
        verifySealedPlan(plan)
        expect(JSON.parse(plan.headerJson).parents.map((p: { parentId: string }) => p.parentId)).toEqual(['\ue000', '\u{10000}'])
        expect(JSON.parse(plan.parts[2].bodyJson).rows.map(([id]: string[]) => id)).toEqual(['p-0-E-0', '\ue000', '\u{10000}'])
    })

    it('projects out payload and dates, canonicalizes property order, and does not alias source data', () => {
        const { scope, rows } = fixture(), plan = sealPlan(scope, rows)
        for (const t of tables) for (const row of rows[t]) Object.assign(row, { rawEvent: 'PRIVATE', toEmail: 'PRIVATE' })
        const again = sealPlan({ ...scope, expected: { N: 2, E: 2, M: 2, B: 2 } }, rows)
        expect(again).toEqual(plan)
        rows.N[0].notificationId += '!'; scope.manifestSha256 = hash('changed')
        expect(sealPlan(scope, rows).planSha256).not.toBe(plan.planSha256)
        verifySealedPlan(plan)
        expect(plan.parts.some(p => /PRIVATE|created|timestamp/.test(p.bodyJson))).toBe(false)
    })

    it('refuses 60,001 aggregate children before reading candidate rows', () => {
        const { scope } = fixture(); scope.expected = { B:2, M:20_000, E:1, N:40_000 }
        const rows = new Proxy({} as Rows,{ get() { throw Error('traversed rows before admission') } })
        expect(() => sealPlan(scope,rows)).toThrow('invalid counts')
    })
    it.each([0, 99, 101, 501, '100', null])('rejects unsupported input part size %j', partSize => {
        const { scope, rows } = fixture()
        expect(() => sealPlan(Object.assign(scope, { partSize }), rows)).toThrow('invalid part size')
    })

    const invalid: [string, (f: Fixture) => void][] = [
        ['wrong site', f => { f.rows.B[0].siteId += '?' }], ['wrong campaign', f => { f.rows.B[0].batchId += '?' }],
        ['wrong campaign digest', f => { f.scope.campaignSha256 = hash('other') }],
        ['manifest digest', f => { f.scope.manifestSha256 = f.scope.manifestSha256.toUpperCase() }],
        ['missing ghost digest', f => { f.scope.ghostStateSha256 = '' }], ['missing identity', f => { f.scope.serverUuid = '' }],
        ['noncanonical cutoff', f => { f.scope.cutoffUtc = '2026-01-01' }], ['rollover cutoff', f => { f.scope.cutoffUtc = '2026-02-31T00:00:00.000Z' }],
        ['count drift', f => { f.scope.expected.E++ }], ['fractional', f => { f.scope.expected.M = 0.1 }],
        ['negative', f => { f.scope.expected.N = -1 }], ['oversize count', f => { f.scope.expected.N = 1e6; f.rows.N.length = 1e6 }],
        ['no parents', f => { f.scope.expected.B = f.rows.B.length = 0 }],
        ['empty parent', f => { for (const t of ['M', 'E'] as const) f.rows[t][1].newsletterBatchId = f.rows.B[0].id }],
        ['oversize key', f => { f.rows.M[0].id = 'é'.repeat(385) }], ['unpaired surrogate', f => { f.rows.B[0].id = '\ud800' }],
        ['unknown M parent', f => { f.rows.M[0].newsletterBatchId = batchId }], ['unknown E parent', f => { f.rows.E[0].newsletterBatchId = batchId }],
        ['unknown N message', f => { f.rows.N[0].messageId = f.rows.M[0].id }], ['N linked to E', f => { f.rows.N[0].messageId = f.rows.E[0].messageId }],
        ['duplicate SNS key', f => { f.rows.N[1].notificationId = f.rows.N[0].notificationId }],
        ['duplicate M key', f => { f.rows.M[1].messageId = f.rows.M[0].messageId }],
        ['duplicate E key', f => { f.rows.E[1].messageId = f.rows.E[0].messageId }],
        ['E/M alias', f => { f.rows.E[1].messageId = f.rows.M[0].messageId }],
        ['invalid Date', f => { f.rows.M[0].created = new Date(NaN) }], ['late event', f => { f.rows.N[0].timestamp = new Date(cutoffUtc) }],
    ]
    for (const t of tables) invalid.push([`duplicate ${t} id`, f => { f.rows[t][1].id = f.rows[t][0].id }],
        [`late ${t} insertion`, f => { f.rows[t][0].created = new Date(cutoffUtc) }])
    it.each(invalid)('refuses %s', (_, mutate) => {
        const f = fixture(); mutate(f); expect(() => sealPlan(f.scope, f.rows)).toThrow()
    })
})

// Model a writer that recomputed the checksums but persisted malformed data.
function reseal(p: SealedPlan) {
    const h = JSON.parse(p.headerJson)
    h.partHashes = p.parts.map(part => part.partSha256 = hash(part.bodyJson))
    p.headerJson = JSON.stringify(h); p.planSha256 = hash(p.headerJson)
}
describe('verifySealedPlan', () => {
    it('never promotes missing evidence or accepts mixed versions, even with recomputed hashes', () => {
        const { scope, rows } = fixture(1,1,1,1), legacy = sealPlan(scope,rows)
        const observed = { ...rows, M:rows.M.map(r => ({ ...r,digest:hash('m') })), E:rows.E.map(r => ({ ...r,digest:hash('e') })),
            N:rows.N.map(n => ({ ...n,type:'delivered' })) }
        expect(() => sealAttestedPlan(scope,{ ...observed,M:[{ ...observed.M[0],digest:'' }] })).toThrow()
        for (const mutate of [(b: Record<string,unknown>) => { delete b.stateSha256 },
            (b: Record<string,unknown>) => { b.stateSha256 = 'bogus' },
            (b: Record<string,unknown>) => { Object.assign(b,JSON.parse(legacy.parts[0].bodyJson)); delete b.stateSha256 }]) {
            const p = sealAttestedPlan(scope,observed), b = JSON.parse(p.parts[0].bodyJson); mutate(b)
            p.parts[0].bodyJson = JSON.stringify(b); reseal(p); expect(() => verifySealedPlan(p)).toThrow()
        }
    })
    it.each([undefined, null, 250, '500'])('rejects a rehashed header with missing or invalid part size %j', partSize => {
        const p = small(), h = JSON.parse(p.headerJson)
        h.scope.partSize = partSize
        const json = JSON.stringify(h)
        expect(() => verifyPlanHeader(hash(json), json)).toThrow()
    })
    it('rejects a rehashed 500-row policy on a 100-row layout', () => {
        const { scope, rows } = fixture(1, 101, 0, 0), p = sealPlan(scope, rows)
        const h = JSON.parse(p.headerJson); h.scope.partSize = 500
        const json = JSON.stringify(h)
        expect(() => verifyPlanHeader(hash(json), json)).toThrow('part count mismatch')
    })
    it('rejects rehashed parts with the right count but a noncanonical split', () => {
        const { scope, rows } = fixture(1, 101, 0, 0), p = sealPlan(scope, rows)
        const [first, second] = p.parts, a = JSON.parse(first.bodyJson), b = JSON.parse(second.bodyJson)
        b.rows.unshift(a.rows.pop()); first.rowCount--; second.rowCount++
        first.bodyJson = JSON.stringify(a); second.bodyJson = JSON.stringify(b); reseal(p)
        expect(() => verifySealedPlan(p)).toThrow('part metadata mismatch')
    })
    const corrupt: [string, (p: SealedPlan) => void][] = [
        ['header bytes', p => { p.headerJson += ' ' }], ['body bytes', p => { p.parts[0].bodyJson += ' ' }],
        ['plan hash', p => { p.planSha256 = hash('') }], ['part hash', p => { p.parts[0].partSha256 = hash('') }],
        ['missing part', p => { p.parts.pop() }], ['part order', p => { p.parts.reverse() }],
        ['row count', p => { p.parts[0].rowCount++ }], ['ordinal', p => { p.parts[0].ordinal++ }],
        ['noncanonical header', p => { p.headerJson += '\n'; p.planSha256 = hash(p.headerJson) }],
        ['noncanonical body', p => { p.parts[0].bodyJson += '\n'; reseal(p) }],
        ['inconsistent parent counts', p => { const h = JSON.parse(p.headerJson); h.parents[0].counts.N++; p.headerJson = JSON.stringify(h); reseal(p) }],
        ['wrong body count', p => { const b = JSON.parse(p.parts[0].bodyJson); b.rows = []; p.parts[0].bodyJson = JSON.stringify(b); reseal(p) }],
        ['wrong message owner', p => { p.parts[0].bodyJson = p.parts[0].bodyJson.replace('ses:p-0-M-0', 'ses:p-1-M-0'); reseal(p) }],
        ['logical key collision', p => { p.parts[1].bodyJson = p.parts[1].bodyJson.replace('ses:p-0-E-0', 'ses:p-0-M-0'); reseal(p) }],
        ['payload field', p => { const b = JSON.parse(p.parts[0].bodyJson); b.rawEvent = 'private'; p.parts[0].bodyJson = JSON.stringify(b); reseal(p) }],
    ]
    it.each(corrupt)('rejects %s', (_, mutate) => {
        const p = small(); mutate(p); expect(() => verifySealedPlan(p)).toThrow()
    })
})
