import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { Prisma } from '../../lib/generated/index.js'
import { SealedResidualDrift } from '../../service/newsletter-retention-large-proof'
import { assertLargeResidual, prepareLargeParts } from '../../service/newsletter-retention-large-residual'
import { sealAttestedPlan } from '../../service/newsletter-retention-large-plan'

const hex = (s: string) => Buffer.from(s).toString('hex').toUpperCase()
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const created = new Date('2020-01-01T00:00:00.001Z'), cutoffUtc = '2021-01-01T00:00:00.000Z'
const siteId = 'café', batchId = '東京', parent = 'p', mid = 'séS-key', nid = 'ñ-SNS'
const digest = sha('synthetic recipient'), type = 'delivered', eventTime = created.toISOString().replace('Z','000Z')
const plan = sealAttestedPlan({ siteId, batchId, campaignSha256: sha(batchId), manifestSha256: sha('manifest'), ghostStateSha256: sha('ghost'),
    databaseName: 'db', serverUuid: 'uuid', cutoffUtc, expected: { B: 1, M: 1, E: 1, N: 1 } }, {
    B: [{ id: parent, siteId, batchId, created }], M: [{ id: 'm', newsletterBatchId: parent, messageId: mid, digest, created }],
    E: [{ id: 'e', newsletterBatchId: parent, messageId: 'err', digest, created }], N: [{ id: 'n', messageId: mid, notificationId: nid, type, created, timestamp: created }],
})
const compiled = prepareLargeParts(plan)
const table = { B:'NewsletterBatch', M:'NewsletterMessages', E:'NewsletterErrors', N:'NewsletterNotifications', O:'NewsletterNotificationOrphan', S:'SystemMails' }
type Kind = 'B'|'M'|'E'|'N'
const indexes = {
    B: { id:'PRIMARY', siteId:'NewsletterBatch_siteId' }, M: { id:'PRIMARY', newsletterBatchId:table.M+'_newsletterBatchId_fkey', messageId:table.M+'_messageId_key' },
    E: { id:'PRIMARY', newsletterBatchId:table.E+'_newsletterBatchId_fkey', messageId:table.E+'_messageId_key' },
    N: { id:'PRIMARY', messageId:table.N+'_messageId_fkey', notificationId:table.N+'_notificationId_key' },
    O: { messageId:'idx_newsletter_notification_orphans_message_reconciled_created', notificationId:table.O+'_notificationId_key' }, S: { messageId:table.S+'_messageId_key' },
}
const tuple = (id: string, owner: string, link: string) => ({ idHex: hex(id), ownerHex: hex(owner), linkHex: hex(link), collision: 0, oldEnough: 1, digest, typeHex: hex(type), eventTime })
const wire = { B: tuple(parent, siteId, batchId), M: tuple('m', parent, mid), E: tuple('e', parent, 'err'), N: tuple('n', mid, nid) }
type Query = { sql: string; values: unknown[] }
function fixture(committed = 0, hook?: (q: Query) => unknown) {
    const calls: Query[] = []
    const stats = (Object.keys(indexes) as (keyof typeof indexes)[]).flatMap(t => Object.entries(indexes[t]).map(([col, idx]) =>
        ({ tbl:table[t], col, idx, pref:null, nu: Number(!(idx === 'PRIMARY' || idx.endsWith('_key'))), seq: 1 })))
    const cols = [...stats.map(({ tbl,col }) => ({ tbl,col })), { tbl:table.B,col:'batchId' },
        ...['B','M','E','N'].map(t => ({ tbl:table[t as Kind], col:'created' })), { tbl:table.N, col:'timestamp' }].map(r =>
        ({ ...r, dtype:['created','timestamp'].includes(r.col) ? 'datetime' : 'varchar', prec:3, collationName:'utf8mb4_unicode_ci' }))
    function issue(raw: Query) {
        const q = { sql: raw.sql.replace(/`/g,'').replace(/\s+/g,' ').trim(), values:raw.values }; calls.push(q)
        const override = hook?.(q); if (override !== undefined) return override
        const s = q.sql
        if (s.includes('information_schema.COLUMNS')) return cols
        if (s.includes('information_schema.STATISTICS')) return stats
        if (s.endsWith('LIMIT 0') || s.includes('OFFSET 100000') || s.startsWith('WITH retained') || s.startsWith('SELECT 1 AS drift')) return []
        if (s.includes(' AS keysSha')) {
            const t = (['N','E','M'] as const).find(t => s.includes(`${table[t]} AS t FORCE INDEX`))!
            return [{ n: committed < ['N','E','M'].indexOf(t) + 1 ? BigInt(1) : BigInt(0),
                keysSha: committed < ['N','E','M'].indexOf(t) + 1 ?
                    createHash('sha256').update(Buffer.from(sha(wire[t].idHex + ':' + wire[t].ownerHex),'hex')).digest('hex') : null }]
        }
        if (s.startsWith('DELETE t FROM ')) return 1
        const t = (Object.keys(wire) as Kind[]).find(t => s.includes(`${table[t]} AS t FORCE INDEX`))
        if (!t) throw new Error('unexpected SQL')
        const ordinal = ['N','E','M','B'].indexOf(t) + 1
        return ordinal <= committed ? [] : [{ ...wire[t] }]
    }
    const tx = { $queryRaw: issue, $executeRaw: issue } as unknown as Prisma.TransactionClient
    return { calls, tx }
}
const isProjection = (s: string, t: Kind) => s.startsWith('SELECT HEX(t.id)') && s.includes(`${table[t]} AS t FORCE INDEX`)

describe('indexed residual read view', () => {
    it('proves complete unmodified rows without locking the tenant, converting keys on the bind side only', async () => {
        const {tx,calls} = fixture(); await assertLargeResidual(tx,plan,0)
        expect(calls.every(q => !/FOR UPDATE|FOR SHARE|DELETE |rawEvent|toEmail|contents/i.test(q.sql.replace('SHA2(LOWER(TRIM(t.toEmail)), 256)', '')))).toBe(true)
        const scope = calls.find(q => isProjection(q.sql,'B'))!
        expect(scope.sql).toContain('t.siteId = CONVERT(UNHEX(?) USING utf8mb4) COLLATE utf8mb4_unicode_ci')
        expect(scope.values).toContain(hex(siteId)); expect(scope.values).toContain(hex(batchId))
        const events = calls.find(q => isProjection(q.sql,'N'))!
        expect(events.sql).toContain('STRAIGHT_JOIN NewsletterNotifications AS t FORCE INDEX (NewsletterNotifications_messageId_fkey)')
        expect(events.sql).toContain('t.messageId = m.messageId COLLATE utf8mb4_unicode_ci'); expect(events.sql).toContain('t.timestamp < CAST(? AS DATETIME(3))')
    })
    it.each([
        ['M', {idHex:hex('replacement')}], ['E',{ownerHex:hex('P ')}], ['B',{linkHex:hex('other')}],
        ['N',{ownerHex:hex('ses-key')}], ['N',{linkHex:hex('n-SNS')}], ['N',{oldEnough:0}], ['M',{collision:1}], ['E',{digest:sha('changed')}], ['M',{digest:sha('changed')}],
        ['N',{typeHex:hex('failed')}], ['N',{eventTime:'2020-01-02T00:00:00.001000Z'}],
    ] as const)('rejects equal counts with changed %s bytes, age or ownership', async (t,change) => {
        const {tx} = fixture(0, q => isProjection(q.sql,t) ? [{ ...wire[t], ...change }] : undefined)
        await expect(assertLargeResidual(tx, plan, 0)).rejects.toBeInstanceOf(SealedResidualDrift)
    })
    it('does not conflate unreadable metadata or a malformed source projection with observed drift', async () => {
        for (const hook of [(q:Query) => q.sql.includes('information_schema.COLUMNS') ? [] : undefined,
            (q:Query) => isProjection(q.sql,'M') ? [{}] : undefined,
            (q:Query) => { if (isProjection(q.sql,'M')) throw Error('large campaign residual rejected') }]) {
            const {tx} = fixture(0,hook)
            await expect(assertLargeResidual(tx,plan,0)).rejects.not.toBeInstanceOf(SealedResidualDrift)
        }
    })
    it.each([['N','n',nid], ['M','m',mid], ['E','e','err']] as const)('probes globally for former %s identities and collisions even after the owner has gone', async (t,id,logical) => {
        const {tx,calls} = fixture(4, q => q.sql.startsWith('WITH retained') && q.values.includes(hex(id)) ? [{ drift:1 }] : undefined)
        await expect(assertLargeResidual(tx,plan,4)).rejects.toThrow('residual rejected')
        const q = calls.at(-1)!; expect(q.values).toContain(hex(logical)); expect(q.sql).toContain(table[t]+' AS x FORCE INDEX (PRIMARY)')
        expect(q.sql).toContain(table.O+' AS x FORCE INDEX'); expect(q.sql).toContain('COLLATE utf8mb4_unicode_ci')
        if (t !== 'N') for (const other of ['M','E','N','S'] as const) expect(q.sql).toContain(table[other]+' AS x FORCE INDEX')
    })
    it('reads 1500 ordinary messages’ notifications in one parent-index join, without rebinding 1500 provider keys', async () => {
        const M = Array.from({ length: 1500 }, (_, i) => ({ id: 'm'+i, messageId:'s'+i, newsletterBatchId:parent, digest:sha('synthetic '+i), created }))
        const N = M.map((m,i) => ({ id:'n'+i, notificationId:'e'+i, messageId:m.messageId, type, created, timestamp:created }))
        const many = sealAttestedPlan({ ...JSON.parse(plan.headerJson).scope, expected:{ B:1,M:M.length,N:N.length,E:0 } }, { B:[{ id:parent,siteId,batchId,created }], M,N,E:[] })
        const {tx,calls} = fixture(0, q => isProjection(q.sql,'M') ? M.map(m=>({ ...tuple(m.id,parent,m.messageId), digest:m.digest })) : isProjection(q.sql,'E') ? [] :
            isProjection(q.sql,'N') ? N.map(n=>tuple(n.id,n.messageId,n.notificationId)).reverse() : undefined)
        await assertLargeResidual(tx,many,0)
        const events = calls.filter(q=>isProjection(q.sql,'N')); expect(events).toHaveLength(1)
        expect(events[0].sql).toContain('STRAIGHT_JOIN'); expect(events[0].values).toHaveLength(4)
    })
    it('pages a single hot message by the last exact notification PK, including its final event', async () => {
        const N = Array.from({ length:4097 }, (_,i) => ({ id:'n'+String(i).padStart(4,'0'), notificationId:'sns'+i, messageId:mid, type, created, timestamp:created }))
        const hot = sealAttestedPlan({ ...JSON.parse(plan.headerJson).scope, expected:{ B:1,M:1,N:N.length,E:0 } }, { B:[{ id:parent,siteId,batchId,created }],
            M:[{ id:'m', messageId:mid, newsletterBatchId:parent, digest, created }], N,E:[] })
        const {tx,calls} = fixture(0, q => isProjection(q.sql,'E') ? [] : isProjection(q.sql,'N') ?
            (q.sql.includes('t.id >') ? N.slice(4096) : N.slice(0,4096)).map(n=>tuple(n.id,n.messageId,n.notificationId)) : undefined)
        await assertLargeResidual(tx,hot,0)
        const pages = calls.filter(q=>isProjection(q.sql,'N')); expect(pages).toHaveLength(2); expect(pages[1].values).toContain(hex('n4095'))
    })
    it('still scans children by a removed parent when no message remains to join', async () => {
        const {tx} = fixture(4, q => isProjection(q.sql,'M') ? [wire.M] : undefined)
        await expect(assertLargeResidual(tx,plan,4)).rejects.toThrow('residual rejected')
    })
    it('refuses non-prefix input bounds without issuing SQL', async () => {
        const {tx,calls} = fixture(); await expect(assertLargeResidual(tx,plan,5)).rejects.toThrow(); expect(calls).toHaveLength(0)
    })
})

describe('current-parent guard and immediate independent readback', () => {
    it.each(['M','E','N'] as const)('rejects a new %s key or equal-count replacement before any DELETE', async t => {
        for (const [n,keysSha] of [[2, null], [1, sha('substitute')]]) {
            const {tx,calls} = fixture(0, q => q.sql.includes(' AS keysSha') && q.sql.includes(table[t] + ' AS t FORCE INDEX') ? [{ n, keysSha, cap:2_000_000 }] : undefined)
            await expect(compiled.remove(tx,1)).rejects.toBeInstanceOf(SealedResidualDrift)
            expect(calls.at(-1)?.sql).toContain('ORDER BY BINARY k.id DESC'); expect(calls.at(-1)?.values).toEqual([hex(parent),2])
            expect(calls.some(q => q.sql.startsWith('DELETE') || q.sql.includes('OFFSET 100000'))).toBe(false)
        }
    })
    it('does not diagnose a truncated membership hash as changed rows', async () => {
        const {tx,calls} = fixture(0, q => q.sql.includes(' AS keysSha') ? [{n:1,keysSha:sha('truncated'),cap:16}] : undefined)
        await expect(compiled.remove(tx,1)).rejects.not.toBeInstanceOf(SealedResidualDrift)
        expect(calls.some(q => q.sql.startsWith('DELETE'))).toBe(false)
    })
    it('matches the independent binary-PK suffix after multiple parts without mixing parent keys', async () => {
        const parents = [parent, 'z-other']
        const M = Array.from({length:214}, (_,i) => ({ id:(i % 3 ? 'm' : 'ñ')+i, messageId:'s'+i,
            newsletterBatchId:i < 211 ? parent : parents[1], digest, created }))
        const N = M.slice(0,205).map((m,i) => ({ id:'東京'+i, notificationId:'event'+i, messageId:m.messageId, created, timestamp:created, type }))
        const p = sealAttestedPlan({ ...JSON.parse(plan.headerJson).scope, expected:{ B:2, M:M.length, N:N.length, E:0 } },
            { B:parents.map(id => ({ id,siteId,batchId,created })), M,E:[],N })
        const work = prepareLargeParts(p)
        for (const { ordinal } of p.parts) {
            const current = JSON.parse(p.parts[ordinal-1].bodyJson), removed = new Set<string>()
            for (const committed of p.parts.slice(0,ordinal)) {
                const b = JSON.parse(committed.bodyJson)
                for (const [id] of b.rows) removed.add(b.table+':'+id)
            }
            const {tx,calls} = fixture(ordinal,q => {
                if (!q.sql.includes(' AS keysSha')) return undefined
                const t = (['N','M','E'] as const).find(t=>q.sql.includes(table[t]+' AS t FORCE INDEX'))!
                const keys = (t === 'N' ? N.filter(n=>M.some(m=>m.messageId===n.messageId && m.newsletterBatchId===current.parentId)).map(n=>[n.id,n.messageId]) :
                    t === 'M' ? M.filter(m=>m.newsletterBatchId===current.parentId).map(m=>[m.id,m.newsletterBatchId]) : [])
                    .filter(([id])=>!removed.has(t+':'+id)).sort((a,b)=>Buffer.compare(Buffer.from(b[0]),Buffer.from(a[0])))
                const payload = Buffer.concat(keys.map(([id,owner])=>Buffer.from(sha(hex(id)+':'+hex(owner)),'hex')))
                expect(q.values).toEqual([hex(current.parentId), keys.length+1])
                return [{ n:BigInt(keys.length), keysSha:keys.length ? createHash('sha256').update(payload).digest('hex') : null }]
            })
            await work.readback(tx,ordinal); expect(calls.filter(q=>q.sql.includes(' AS keysSha'))).toHaveLength(3)
        }
    })
    it('never sends unrelated parents, wide payloads or a campaign list to the writer guard', async () => {
        const {tx,calls} = fixture(); await compiled.remove(tx,1)
        const g = calls.filter(q => q.sql.includes(' AS keysSha'))
        expect(g).toHaveLength(3); expect(g.every(q => q.values.length === 2 && !/rawEvent|toEmail|contents|typeHex|eventTime/i.test(q.sql))).toBe(true)
        expect(g.at(-1)!.sql).toContain('STRAIGHT_JOIN NewsletterNotifications AS t FORCE INDEX (NewsletterNotifications_messageId_fkey)')
        expect(calls.some(q => q.sql.includes('OFFSET 100000') || q.sql.startsWith('WITH retained'))).toBe(false)
    })
    it('rejects metadata drift on both the mutation and the local independent read, before source access', async () => {
        for (const work of [compiled.remove, compiled.readback]) {
            const {tx,calls} = fixture(0, q => q.sql.includes('information_schema.STATISTICS') ? [] : undefined)
            await expect(work(tx,1)).rejects.toThrow('residual rejected')
            expect(calls[0].sql).toMatch(/SystemMails.*LIMIT 0$/); expect(calls.at(-1)!.sql).toContain('information_schema.STATISTICS')
        }
    })
    it.each([[1,'N',nid],[2,'E','err'],[3,'M',mid],[4,'B',parent]] as const)('rechecks the exact acknowledged part %s in a new view', async (ordinal,t,key) => {
        const {tx,calls} = fixture(ordinal); await compiled.readback(tx,ordinal)
        const absent = calls.filter(q => q.sql.startsWith('WITH retained')); expect(absent).toHaveLength(1)
        expect(absent[0].sql).toContain(table[t]+' AS x FORCE INDEX (PRIMARY)'); expect(absent[0].values).toContain(hex(key))
        if (t !== 'B') expect(absent[0].sql).toContain(table.O+' AS x FORCE INDEX')
        const failed = fixture(ordinal,q => q.sql.startsWith('WITH retained') ? [{drift:1}] : undefined)
        await expect(compiled.readback(failed.tx,ordinal)).rejects.toThrow('residual rejected')
        expect(calls.some(q => /FOR UPDATE|FOR SHARE|OFFSET 100000|DELETE /.test(q.sql))).toBe(false)
    })
    it('refuses an arrival visible only after a successful part, even under a different owner in this parent', async () => {
        const {tx} = fixture(1, q => q.sql.includes(' AS keysSha') && q.sql.includes(table.N+' AS t') ? [{n:1, keysSha:sha('new-event')}] : undefined)
        await expect(compiled.readback(tx,1)).rejects.toThrow('residual rejected')
    })
})

describe('current part locking reads before DELETE', () => {
    it('locks parent, exact owning message and exact notification before its single PK-bounded DELETE', async () => {
        const {tx,calls} = fixture(); expect(await compiled.remove(tx,1)).toBe(1)
        const poses = calls.filter(q => q.sql.startsWith('SELECT HEX(t.id)'))
        expect(poses.map(q => q.sql.match(/FROM (\w+) AS t FORCE INDEX \((\w+)\)/)?.slice(1))).toEqual([
            [table.B,'PRIMARY'],[table.M,indexes.M.messageId],[table.N,'PRIMARY'],
        ])
        expect(poses.map(q => q.sql.match(/FOR (SHARE|UPDATE)$/)?.[1])).toEqual(['SHARE','SHARE','UPDATE'])
        expect(poses[1].values).toContain(hex(mid)); expect(calls.at(-1)!.sql).toContain('DELETE t FROM NewsletterNotifications AS t FORCE INDEX (PRIMARY) WHERE t.id IN')
        expect(calls.at(-1)!.values).toContain(hex('n')); expect(calls.at(-1)!.values).toContain(hex(mid))
        expect(calls.filter(q => q.sql.includes('NewsletterNotificationOrphan AS x') && q.sql.endsWith('FOR SHARE')).map(q=>q.values)).toEqual([[hex(mid)],[hex(nid)]])
    })
    it.each([['B',{ownerHex:hex('cafe')}],['M',{idHex:hex('moved')}],['M',{ownerHex:hex('other')}],['N',{linkHex:hex('N-SNS')}],['N',{oldEnough:0}],
        ['M',{digest:sha('changed owner')}], ['N',{typeHex:hex('opened')}], ['N',{eventTime:'2020-01-02T00:00:00.001000Z'}]] as const)(
        'refuses drift in the current locked %s row without DML', async (t,change) => {
            const {tx,calls} = fixture(0,q=>isProjection(q.sql,t) ? [{ ...wire[t],...change }] : undefined)
            await expect(compiled.remove(tx,1)).rejects.toThrow(); expect(calls.some(q=>q.sql.startsWith('DELETE'))).toBe(false)
        })
    it.each([[3,'N',mid,indexes.N.messageId],[4,'M',parent,indexes.M.newsletterBatchId],[4,'E',parent,indexes.E.newsletterBatchId]] as const)(
        'refuses a concurrent child before part %s can delete or cascade', async (ordinal,t,key,index) => {
            const {tx,calls} = fixture(ordinal-1,q=>q.sql.startsWith('SELECT 1 AS drift') && q.sql.includes(`${table[t]} AS x FORCE INDEX (${index})`) ? [{drift:1}] : undefined)
            await expect(compiled.remove(tx,ordinal)).rejects.toThrow(); expect(calls.at(-1)!.sql).toMatch(/FOR SHARE$/); expect(calls.at(-1)!.values).toContain(hex(key))
            expect(calls.some(q=>q.sql.startsWith('DELETE'))).toBe(false)
        })
    it.each([[2,'E'],[3,'M']] as const)('checks the current target recipient before part %s', async (ordinal,t) => {
        const {tx,calls} = fixture(ordinal-1,q=>isProjection(q.sql,t) ? [{ ...wire[t],digest:sha('changed target') }] : undefined)
        await expect(compiled.remove(tx,ordinal)).rejects.toThrow('residual rejected')
        expect(calls.at(-1)?.sql).toContain('FOR UPDATE'); expect(calls.some(q=>q.sql.startsWith('DELETE'))).toBe(false)
    })
    it('rejects an actual affected count different from the sealed count', async () => {
        const {tx,calls} = fixture(1,q=>q.sql.startsWith('DELETE') ? 0 : undefined)
        await expect(compiled.remove(tx,2)).rejects.toThrow(); expect(calls.filter(q=>q.sql.startsWith('DELETE'))).toHaveLength(1)
    })
})
