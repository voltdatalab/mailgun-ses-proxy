import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '../../lib/generated/index.js'
import { inspectPilotSeal, recordApprovedPilotSeal } from '../../scripts/retention-pilot-preseal'
import { loadLargeCampaignPlan, type LargeSnapshotInput } from '../../service/newsletter-retention-large-snapshot'
import { verifySealedPlan } from '../../service/newsletter-retention-large-plan'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const wire = '2024-01-01T10:01:02.321000Z', iso = '2024-01-01T10:01:02.999Z'
const tables = ['NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications','NewsletterNotificationOrphan','SystemMails']
const [B,M,E,N,O,S] = tables
const campaignSha256 = sha('campaign'), denied = 'large campaign snapshot rejected'
const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
type Row = Record<string, string>
type Sql = { sql: string; values: unknown[] }
function schema() {
    const engines = tables.map(name => ({ name, engine: 'InnoDB', kind: 'BASE TABLE' }))
    const stats = tables.flatMap(tbl => {
        const ids = [['id', 'PRIMARY']]
        if (tbl === B) ids.push(['siteId','NewsletterBatch_siteId'])
        if (tbl === M || tbl === E) ids.push(['newsletterBatchId',tbl + '_newsletterBatchId_fkey'])
        if (tbl !== B) ids.push(['messageId', tbl === O ? 'idx_newsletter_notification_orphans_message_reconciled_created'
            : tbl === N ? tbl + '_messageId_fkey' : tbl + '_messageId_key'])
        if (tbl === N || tbl === O) ids.push(['notificationId',tbl + '_notificationId_key'])
        return ids.map(([col, idx]) => ({ tbl, col, idx, seq: 1, nu: Number(idx !== 'PRIMARY' && !idx.endsWith('_key')),
            prefixLen: null as number | null, direction: 'A', visible: 'YES', indexType: 'BTREE' }))
    })
    const columns = [...stats.map(({ tbl, col }) => ({ tbl, col })), { tbl: B, col: 'batchId' },
        ...[B,M,E,N].map(tbl => ({ tbl, col: 'created' })), { tbl: N, col: 'timestamp' }].map(r =>
        ({ ...r, dtype: ['created','timestamp'].includes(r.col) ? 'datetime' : 'varchar', precisionMs: 3, coll: 'utf8mb4_unicode_ci' }))
    return { engines, stats, columns }
}
async function fixture() {
    const dir = await mkdtemp(join(tmpdir(), 'large-snapshot-test-')); dirs.push(dir)
    const path = join(dir, 'synthetic.json')
    const snap = { version: 1, campaignSha256, databaseName: 'ghost_fixture', serverUuid: 'fixture-ghost',
        readAtUtc: '2026-01-01T00:00:00.000Z', recipients: [
            { digest: sha('a@example.invalid'), deliveredAt: iso as string | null, failedAt: null as string | null, openedAt: iso as string | null },
            { digest: sha('b@example.invalid'), deliveredAt: null as string | null, failedAt: null as string | null, openedAt: null as string | null },
        ], totals: { recipients: 2, delivered: 1, failed: 0, opened: 1 } }
    const scope = { siteId: 'site', batchId: 'campaign', campaignSha256, databaseName: 'proxy_fixture', serverUuid: 'fixture-proxy',
        manifestSha256: sha('synthetic-manifest'), ghostStateSha256: '', cutoffUtc: '2025-01-01T00:00:00.000Z', expected: { B: 1, M: 1, E: 1, N: 1 } }
    async function publish() {
        scope.ghostStateSha256 = ghostStateSha256(snap, snap)
        await writeFile(path, JSON.stringify(snap), { mode: 0o600 })
    }
    await publish()
    const id = { db: scope.databaseName, uuid: scope.serverUuid, version: '8.4.0', vendor: 'MySQL Community Server - GPL', zone: 'SYSTEM', systemZone: 'UTC', nowUtc: '2026-01-01T00:02:00.000000Z' }
    const meta = schema()
    const rows: Record<string, Row[]> = {
        [B]: [{ id: 'b-1', siteId: 'site', batchId: 'campaign', created: wire }],
        [M]: [{ id: 'm-1', newsletterBatchId: 'b-1', messageId: 'msg-1', digest: snap.recipients[0].digest, created: wire }],
        [E]: [{ id: 'e-1', newsletterBatchId: 'b-1', messageId: 'err-1', digest: snap.recipients[1].digest, created: wire }],
        [N]: [{ id: 'n-1', notificationId: 'note', messageId: 'msg-1', type: 'delivered', timestamp: wire, created: wire }], [O]: [], [S]: [],
    }
    const calls: Sql[] = []
    const transaction = vi.fn(async (fn: (tx: object) => Promise<unknown>) => fn({ $queryRaw: async (q: Sql | TemplateStringsArray) => {
        const { sql, values: binds } = 'sql' in q ? q : { sql: q.join('?'), values: [] }
        const raw = sql.replace(/\s+/g,' ').trim(); calls.push({ sql: raw, values: binds })
        const values = [...binds]; let slot = 0
        const text = raw.replace(/CONVERT\(UNHEX\(\?\) USING utf8mb4\) COLLATE `utf8mb4_unicode_ci`|\?/g, token => {
            if (token !== '?') values[slot] = Buffer.from(String(binds[slot]), 'hex').toString('utf8')
            slot++; return '?'
        })
        if (text.startsWith('SELECT HEX(CONVERT(DATABASE()')) return [{ ...id, dbHex: Buffer.from(id.db).toString('hex').toUpperCase() }]
        if (text.endsWith(' LIMIT 0')) return []
        if (text.includes('information_schema.TABLES')) return meta.engines
        if (text.includes('information_schema.STATISTICS')) return meta.stats.filter(r =>
            (!text.includes("IS_VISIBLE = 'YES'") || r.visible === 'YES') && (!text.includes("INDEX_TYPE = 'BTREE'") || r.indexType === 'BTREE'))
        if (text.includes('information_schema.COLUMNS')) return meta.columns
        const tbl = text.match(/FROM `(\w+)` FORCE INDEX/)?.[1]
        if (!tbl || !rows[tbl] || !text.startsWith('SELECT ')) throw Error('unexpected fixture statement')
        const same = (a: string, b: unknown) => a.toLowerCase() === String(b).toLowerCase()
        if (text.startsWith('SELECT 1 AS excess')) {
            if (!text.endsWith('WHERE siteId = ? LIMIT 1 OFFSET 100000')) throw Error('unbounded tenant admission')
            return rows[B].filter(r => same(r.siteId, values[0])).length > 100_000 ? [{ excess: 1 }] : []
        }
        const filter = text.match(/WHERE `?(\w+)`? IN \(([?,]+)\)/)
        if (text.startsWith('SELECT 1 FROM ')) {
            if (!filter) throw Error('unbounded absence probe')
            return rows[tbl].some(r => values.some(v => same(r[filter[1]] ?? '', v))) ? [{ witness: 1 }] : []
        }
        const limit = Number(values.at(-1)), col = filter?.[1] ?? 'siteId'
        const matches = !filter ? rows[tbl].filter(r => same(r.siteId, values[0]) && same(r.batchId, values[1]))
            : rows[tbl].filter(r => values.slice(0, filter[2].split(',').length).some(v => same(r[col], v)))
        const ordered = matches.sort((a,b) => a[col].localeCompare(b[col]) || a.id.localeCompare(b.id))
        const offset = text.includes('id > ?') ? ordered.findIndex(r => r.id === values.at(-2)) + 1 : 0
        return ordered.slice(offset, offset + limit).map(r => {
            const wire = { ...r }
            const projection = text.replace('CONVERT(`type` USING utf8mb4)', '`type`')
            for (const [, col] of projection.matchAll(/HEX\(`(\w+)`\) AS `\1Hex`/g)) {
                wire[col + 'Hex'] = Buffer.from(r[col]).toString('hex').toUpperCase(); delete wire[col]
            }
            return wire
        })
    } }))
    const input: LargeSnapshotInput = { proxy: { $transaction: transaction } as unknown as LargeSnapshotInput['proxy'], scope,
        ghost: { path, pins: { campaignSha256, serverUuid: snap.serverUuid, databaseName: snap.databaseName, expected: snap.totals } } }
    const run = (priorPlanSha256?: string) => loadLargeCampaignPlan({ ...input, priorPlanSha256 })
    return { rows, snap, meta, scope, publish, run, calls, transaction, id, input }
}

describe('large campaign snapshot loader (injected proxy, synthetic Ghost file)', () => {
    it('inspects the byte-bound five-parent selection and refuses same-count key drift on publication before INSERT',async()=>{
        const f=await fixture()
        for (let i=2;i<=5;i++) {
            f.rows[B].push({...f.rows[B][0],id:`b-${i}`})
            f.rows[M].push({...f.rows[M][0],id:`m-${i}`,newsletterBatchId:`b-${i}`,messageId:`msg-${i}`})
        }
        const createdAtUtc='2026-01-01T00:00:00.000Z'
        const scope={...f.scope,cutoffUtc:new Date(Date.parse(createdAtUtc)-90*86400_000).toISOString(),expected:{B:5,M:5,E:1,N:1},partSize:100 as const}
        const raw=JSON.stringify({version:1,siteId:scope.siteId,databaseName:scope.databaseName,serverUuid:scope.serverUuid,
            createdAtUtc,cutoffUtc:scope.cutoffUtc,campaigns:[{campaignSha256,counts:{batches:5,messages:5,errors:1,notifications:1},ghost:f.snap.totals}],skips:[]})+'\n'
        scope.manifestSha256=sha(raw)
        const i={...f.input,scope,manifestBytes:Buffer.from(raw)}, candidate=await inspectPilotSeal(i)
        expect(candidate.state).toBe('candidate_v2')
        f.rows[M][1].id='changed-key'
        const tx=vi.fn()
        await expect(recordApprovedPilotSeal(i,{$transaction:tx} as unknown as PrismaClient,candidate.planSha256)).rejects.toThrow(denied)
        expect(tx).not.toHaveBeenCalled()
        f.rows[M].pop(); await expect(inspectPilotSeal(i)).rejects.toThrow(denied)
    })
    it('preparation checks manifest freshness against the primary clock inside its snapshot',async()=>{
        const f=await fixture()
        for (const created of ['2025-12-31T00:02:00.000Z','2026-01-01T00:02:00.001Z']) {
            f.input.manifestCreatedAtUtc=created
            await expect(f.run()).rejects.toThrow(denied)
        }
        f.input.manifestCreatedAtUtc='2025-12-31T00:02:00.001Z'
        await expect(f.run()).resolves.toHaveProperty('planSha256')
    })
    it('uses one ordinary RR transaction, emits a verified seal, and never projects payloads or recipient addresses', async () => {
        const f = await fixture(), plan = await f.run()
        verifySealedPlan(plan)
        expect(f.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.objectContaining({ isolationLevel: 'RepeatableRead' }))
        expect(f.calls.every(q => q.sql.startsWith('SELECT '))).toBe(true)
        const sql = f.calls.map(q => q.sql).join('\n')
        const refs = tables.map(t => `\`${t}\``)
        expect(f.calls.filter(q => q.sql.endsWith(' LIMIT 0')).map(q => q.sql)).toEqual([
            `SELECT ${refs.map(t => `${t}.\`id\``).join(', ')} FROM ${refs.join(', ')} LIMIT 0`,
        ])
        for (const q of f.calls.filter(q => q.sql.includes('information_schema.'))) expect(q.values).toEqual(tables)
        expect(sql).not.toMatch(/FOR (UPDATE|SHARE)|LOCK IN SHARE|rawEvent|recipientData|formatedContents|\bcontents\b|SELECT\s+\*/i)
        expect(sql.replaceAll('SHA2(LOWER(TRIM(toEmail)), 256)', '')).not.toContain('toEmail')
        expect(sql).toContain('WHERE siteId = ? AND batchId = ?'); expect(sql).not.toContain(f.scope.batchId)
        expect(sql).not.toMatch(/WHERE (?:created|timestamp)\s*</)
        expect(JSON.parse(plan.headerJson).domain).toBe('newsletter-retention/large-plan/header/v2')
        const states = [ [[f.rows[M][0].digest, Buffer.from(f.rows[N][0].type).toString('hex').toUpperCase(), wire]],
            [[f.rows[E][0].digest]], [[f.rows[M][0].digest]], [] ]
        for (const [i, p] of plan.parts.entries()) {
            const b = JSON.parse(p.bodyJson)
            expect(b.domain).toBe('newsletter-retention/large-plan/part/v2')
            expect(b.stateSha256).toBe(sha(JSON.stringify(['newsletter-retention/large-plan/parity/v1', b.table, b.parentId, b.ordinal, states[i]])))
            for (const privateValue of [f.rows[M][0].digest, f.rows[E][0].digest, wire]) expect(p.bodyJson).not.toContain(privateValue)
        }
        await expect(f.run(plan.planSha256)).resolves.toEqual(plan)
    })
    it('a still-old millisecond change leaves Ghost parity intact but invalidates the pinned seal', async () => {
        const f = await fixture(), original = await f.run()
        f.rows[N][0].timestamp = '2024-01-01T10:01:02.322000Z'
        const updated = await f.run()
        expect(updated.parts[0].partSha256).not.toBe(original.parts[0].partSha256)
        expect(updated.parts.slice(1)).toEqual(original.parts.slice(1))
        await expect(f.run(original.planSha256)).rejects.toThrow(denied)
    })
    it('transports Unicode key bytes and binds them under the verified indexed collation', async () => {
        const f = await fixture(), nid = '\uFEFF東京 ' // preserve an actual leading BOM and trailing space
        f.rows[N][0].notificationId = nid
        const plan = await f.run(); verifySealedPlan(plan)
        expect(plan.parts.some(p => JSON.parse(p.bodyJson).rows.some((r: string[]) => r[2] === nid))).toBe(true)
        const q = f.calls.find(q => q.sql.includes('`notificationId` IN (CONVERT(UNHEX(?) USING utf8mb4) COLLATE `utf8mb4_unicode_ci`)'))
        expect(q?.values).toEqual([Buffer.from(nid).toString('hex')])
        f.rows[O].push({ id: 'outside', messageId: 'unrelated', notificationId: nid })
        await expect(f.run()).rejects.toThrow(denied)
    })
    it('binds replay to the selected part size even when no part crosses either limit', async () => {
        const f = await fixture(), pilot = await f.run()
        f.input.scope.partSize = 500
        const regime = await f.run()
        expect(JSON.parse(regime.headerJson).scope.partSize).toBe(500)
        expect(regime.parts).toEqual(pilot.parts)
        await expect(f.run(pilot.planSha256)).rejects.toThrow(denied)
        await expect(f.run(regime.planSha256)).resolves.toEqual(regime)
    })
    it('rejects the first unbenchmarked aggregate before opening the proxy or reading Ghost', async () => {
        const f = await fixture(); f.input.scope.expected = { B:13, M:10_800, E:13, N:49_188 }
        await expect(f.run()).rejects.toThrow(denied); expect(f.transaction).not.toHaveBeenCalled()
    })
    it('rejects unsupported part sizes before opening a snapshot', async () => {
        const f = await fixture(); Object.assign(f.input.scope, { partSize: 250 })
        await expect(f.run()).rejects.toThrow(denied)
        expect(f.transaction).not.toHaveBeenCalled()
    })
    it('uses the validated site index on both parent reads, independently across concurrent snapshots', async () => {
        const [prod, alternate] = await Promise.all([fixture(), fixture()])
        const site = alternate.meta.stats.find(r => r.tbl === B && r.col === 'siteId')!
        alternate.meta.stats.push({ ...site, idx: 'NewsletterBatch_siteId_idx' }); site.direction = 'D'
        const [a, b] = await Promise.all([prod.run(), alternate.run()]); expect(a.planSha256).toBe(b.planSha256)
        for (const [f, idx] of [[prod, 'NewsletterBatch_siteId'], [alternate, 'NewsletterBatch_siteId_idx']] as const) {
            const reads = f.calls.filter(q => q.sql.includes('FROM `NewsletterBatch` FORCE INDEX'))
            expect(reads).toHaveLength(2)
            for (const q of reads) expect(q.sql).toContain(`FORCE INDEX (\`${idx}\`)`)
        }
    })
    it.each(['unknown name','wrong column','wrong sequence','unique','prefix','descending','composite','invisible','not BTREE'])('rejects %s site index before reading plan rows', async which => {
        const f = await fixture(), site = f.meta.stats.find(r => r.tbl === B && r.col === 'siteId')!
        switch (which) {
            case 'unknown name': site.idx += '_other'; break
            case 'wrong column': site.col = 'batchId'; break
            case 'wrong sequence': site.seq = 2; break
            case 'unique': site.nu = 0; break
            case 'prefix': site.prefixLen = 4; break
            case 'descending': site.direction = 'D'; break
            case 'composite': f.meta.stats.push({ ...site, seq: 2, col: 'batchId' }); break
            case 'invisible': site.visible = 'NO'; break
            case 'not BTREE': site.indexType = 'HASH'; break
        }
        await expect(f.run()).rejects.toThrow(denied)
        expect(f.calls.some(q => q.sql.includes('FORCE INDEX'))).toBe(false)
    })
    it('walks a multi-page parent, bounds every IN, and detects a replacement even when counts and parity stay fixed', async () => {
        const f = await fixture()
        for (let i = 0; i < 521; i++) f.rows[M].push({ ...f.rows[M][0], id: `m-more-${i}`, messageId: `more-${i}` })
        f.scope.expected.M = f.rows[M].length
        const plan = await f.run(); verifySealedPlan(plan)
        expect(f.calls.some(q => q.sql.includes('`newsletterBatchId` > ?') && q.sql.includes('AND id > ?'))).toBe(true)
        for (const q of f.calls) {
            const group = q.sql.match(/WHERE `?\w+`? IN \(([?,]+)\)/)?.[1]
            if (group) expect(group.split(',').length).toBeLessThanOrEqual(128)
            if (q.sql.endsWith('LIMIT ?')) expect(Number(q.values.at(-1))).toBeLessThanOrEqual(512)
        }
        f.rows[M][4].id = 'replacement-id'
        await expect(f.run(plan.planSha256)).rejects.toThrow(denied)
        expect((await f.run()).planSha256).not.toBe(plan.planSha256)
    })
    it('observes excess rows even at a full-page boundary', async () => {
        const f = await fixture()
        for (let i = 0; i < 512; i++) f.rows[M].push({ ...f.rows[M][0], id: `row-${i}`, messageId: `msg-more-${i}` })
        f.scope.expected.M = 512
        await expect(f.run()).rejects.toThrow(denied)
        expect(f.calls.at(-1)?.values.at(-1)).toBe(1)
    })
    it('refuses tenant-wide work past the scan budget before selecting any plan rows', async () => {
        const f = await fixture(), unrelated = { ...f.rows[B][0], batchId: 'other' }
        f.rows[B] = f.rows[B].concat(Array<Row>(100_000).fill(unrelated))
        await expect(f.run()).rejects.toThrow(denied)
        expect(f.calls.at(-1)?.sql).toContain('SELECT 1 AS excess')
    })
    it('discovers all scoped parents; a different tenant or campaign is not included', async () => {
        const f = await fixture()
        f.rows[B].push({ ...f.rows[B][0], id: 'b-2' }, { ...f.rows[B][0], id: 'b-3', siteId: 'other' }, { ...f.rows[B][0], id: 'b-4', batchId: 'other' })
        f.rows[E][0].newsletterBatchId = 'b-2'; f.scope.expected.B++
        f.rows[M].push({ ...f.rows[M][0], id: 'excluded', messageId: 'other-key', newsletterBatchId: 'b-3' })
        const plan = await f.run(); verifySealedPlan(plan)
        expect(JSON.parse(plan.headerJson).parents.map((p: { parentId: string }) => p.parentId)).toEqual(['b-1', 'b-2'])
        expect(JSON.stringify(plan)).not.toContain('excluded')
    })
    it.each(['database','uuid','mariadb','vendor','non-UTC','engine','missing table','missing index','nonunique','collation','date precision','future cutoff','bad cutoff','partial parent','case alias','FK alias','event alias','same-count recipient','digest-only','stale','wrong Ghost pins','duplicate final state'])('refuses %s', async which => {
        const f = await fixture()
        switch (which) {
            case 'database': f.id.db += 'other'; break
            case 'uuid': f.id.uuid += 'other'; break
            case 'mariadb': f.id.version = '10.11.0-MariaDB'; break
            case 'vendor': f.id.vendor = 'Percona Server'; break
            case 'non-UTC': f.id.systemZone = 'EST'; break
            case 'engine': f.meta.engines.find(r => r.name === S)!.engine = 'MyISAM'; break
            case 'missing table': f.meta.engines[0] = f.meta.engines[1]; break
            case 'missing index': f.meta.stats.pop(); break
            case 'nonunique': f.meta.stats.find(r => r.tbl === M && r.col === 'messageId')!.nu = 1; break
            case 'collation': f.meta.columns.find(r => r.tbl === O && r.col === 'messageId')!.coll = 'utf8mb4_bin'; break
            case 'date precision': f.meta.columns.find(r => r.tbl === N && r.col === 'timestamp')!.precisionMs = 6; break
            case 'future cutoff': f.scope.cutoffUtc = '2025-12-01T00:00:00.000Z'; break
            case 'bad cutoff': f.scope.cutoffUtc = '2025-02-31T00:00:00.000Z'; break
            case 'partial parent': f.rows[B].push({ ...f.rows[B][0], id: 'b-2' }); break
            case 'case alias': f.rows[B][0].batchId = 'CAMPAIGN'; break
            case 'FK alias': f.rows[E][0].newsletterBatchId = 'B-1'; break
            case 'event alias': f.rows[N][0].messageId = 'MSG-1'; break
            case 'same-count recipient': f.rows[M][0].digest = sha('unrelated'); break
            case 'digest-only': f.scope.ghostStateSha256 = sha('unrelated'); break
            case 'stale': f.snap.readAtUtc = '2025-12-31T22:00:00.000Z'; await f.publish(); break
            case 'wrong Ghost pins': f.input.ghost.pins.databaseName = 'unrelated'; break
            case 'duplicate final state': f.rows[N].push({ ...f.rows[N][0], id: 'n-2', notificationId: 'another', timestamp: '2024-01-01T10:01:03.321000Z' }); f.scope.expected.N++; break
        }
        await expect(f.run()).rejects.toThrow(denied)
    })
    it('does not equate aggregate delivered counts with per-recipient final states', async () => {
        const f = await fixture(); f.snap.recipients[0].deliveredAt = null; f.snap.recipients[1].deliveredAt = iso
        await f.publish(); await expect(f.run()).rejects.toThrow(denied)
    })
    it.each([[B,'created'],[E,'created'],[M,'created'],[N,'created'],[N,'timestamp']])('validates %s.%s at strict UTC cutoff', async (table, col) => {
        const f = await fixture(); f.rows[table][0][col] = '2025-01-01T00:00:00.000000Z'
        await expect(f.run()).rejects.toThrow(denied)
        f.rows[table][0][col] = '2024-02-31T00:00:00.000000Z'; await expect(f.run()).rejects.toThrow(denied)
    })
    it.each([[M,'messageId','ERR-1'],[E,'messageId','MSG-1'],[O,'messageId','ERR-1'],[S,'messageId','MSG-1'],
        [N,'messageId','ERR-1'],[O,'notificationId','NOTE']])('refuses collation collision in %s.%s (%s)', async (tbl, col, value) => {
        const f = await fixture(); f.rows[tbl].push({ [col]: value, id: 'unrelated', siteId: 'other', newsletterBatchId: 'other' })
        await expect(f.run()).rejects.toThrow(denied)
    })
})
