import { createHash } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { discover, loadManifest, saveManifest } from '../scripts/retention-discovery.mjs'

const pins = {siteId:'test-site', databaseName:'test_db', serverUuid:'12345678-1234-1234-1234-123456789012'}
const sha = (s:string) => createHash('sha256').update(s).digest('hex')
const day = 86_400_000, age = 90*day
const utc = (n:number) => new Date(n).toISOString()
const ghost = {recipients:1, delivered:0, failed:1, opened:0}
const parent = (id:string, batchId:string, time:number, siteId=pins.siteId) => ({id,batchId,created:time,siteId})
const send = (newsletterBatchId:string, messageId:string, created:number) => ({newsletterBatchId,messageId,created})
type P = ReturnType<typeof parent>; type S = ReturnType<typeof send>; type E = {messageId:string,created:number,timestamp:number}
// Compressed fixtures expose only FK index counts for deferred historical campaigns.
// Any detailed read of a compressed campaign is a test failure, not invented detail.
type Bulk = Map<string,{messages:number,errors:number,notifications:number}>
function fixture({parents=[], messages=[], errors=[], events=[], system=[], orphan=[], reserved=[], maria=false, badDb=false, missingIndex=false, bulk=new Map(), clock=Date.now()}:
        {parents?:P[], messages?:S[], errors?:S[], events?:E[], system?:string[], orphan?:string[], reserved?:string[], maria?:boolean, badDb?:boolean, missingIndex?:boolean, bulk?:Bulk, clock?:number} = {}) {
    const now = clock, version = maria ? '10.11.1-MariaDB' : '8.0.39'
    const actualPins = {...pins,serverUuid:maria?'mariadb:42:test-db':pins.serverUuid}
    const rollback = vi.fn(), destroy = vi.fn(), trace:string[] = []
    const query = vi.fn(async (sql:string, args:any[] = []) => {
        trace.push(sql)
        if (sql.startsWith('SELECT VERSION() version')) return [{version,dbMs:BigInt(now)}]
        if (/^(SET |START TRANSACTION )/.test(sql)) return []
        if (sql.startsWith('SELECT DATABASE() db')) return [{db:badDb?'other':actualPins.databaseName,identity:actualPins.serverUuid}]
        if (sql.includes('information_schema.STATISTICS')) return Object.entries({
            NewsletterBatch:['siteId'], NewsletterMessages:['newsletterBatchId','messageId'], NewsletterErrors:['newsletterBatchId','messageId'],
            NewsletterNotifications:missingIndex?[]:['messageId'], NewsletterNotificationOrphan:['messageId'], SystemMails:['messageId'],
        }).flatMap(([tbl, cols]) => cols.map(col => ({tbl,col,seq:1,idx:`${tbl}_${col}`,prefixLen:null})))
        expect(sql).toContain('FORCE INDEX'); expect(sql).not.toMatch(/OFFSET|SELECT \*|toEmail|contents|rawEvent|recipientData|fromEmail/i)
        if (/^SELECT 0 probe, COUNT\(\*\)/.test(sql)) {
            const parts = sql.split(' UNION ALL '); expect(parts.length).toBeLessThanOrEqual(8)
            let offset = 0
            const rows = parts.map((part,probe) => {
                expect(part).toMatch(/FROM\s+\(SELECT 1 FROM Newsletter(?:Messages|Errors) FORCE INDEX/)
                expect(part).toContain('WHERE newsletterBatchId IN ('); expect(part).not.toContain('messageId')
                const binds = (part.match(/\?/g) ?? []).length, parents = args.slice(offset,offset+binds); offset += binds
                expect(binds).toBeGreaterThan(0); expect(binds).toBeLessThanOrEqual(256)
                const cap = Number(/LIMIT (\d+)\) bounded$/.exec(part)?.[1]); expect(cap).toBeGreaterThan(0); expect(cap).toBeLessThanOrEqual(20001)
                const kind = part.includes('NewsletterErrors ') ? 'errors' : 'messages'
                const n = (kind==='errors'?errors:messages).filter(s=>parents.includes(s.newsletterBatchId)).length + parents.reduce((sum,id)=>sum+(bulk.get(id)?.[kind]??0),0)
                return {probe,n:BigInt(Math.min(cap,n))}
            }); expect(offset).toBe(args.length); return rows.reverse() // UNION has no promised order
        }
        const limit = Number(/LIMIT (\d+)(?:\) bounded)?$/.exec(sql)?.[1]); expect(limit).toBeGreaterThan(0)
        const cutoff = () => Date.parse(args[0].replace(' ','T')+'Z')
        if (sql.includes('FROM NewsletterBatch ')) {
            expect(sql).toContain('WHERE siteId=?'); expect(sql).toContain('ORDER BY id'); expect(limit).toBeLessThanOrEqual(512)
            expect(sql).toContain("SHA2(NULLIF(batchId,''),256)"); expect(sql).toContain('created < ?')
            if (args.length === 3) expect(sql).toContain('AND id > ?')
            return parents.filter(p => p.siteId.toLowerCase() === args[1].toLowerCase() && (args.length === 2 || p.id > args[2]))
                .sort((a,b)=>a.id<b.id?-1:1).slice(0,limit).map(p=>({id:p.id, siteId:p.siteId, campaign:sha(p.batchId),logicalKey:sha(p.batchId.toLowerCase()),reserved:Number(reserved.includes(p.batchId)),isOld:Number(p.created<cutoff())}))
        }
        if (sql.startsWith('SELECT 1')) {
            expect(sql).toContain('WHERE messageId IN ('); expect(limit).toBe(1)
            expect(sql.match(/EXISTS \(SELECT 1/g)).toHaveLength(3); expect(sql).toContain('FROM SystemMails '); expect(sql).toContain('FROM NewsletterNotificationOrphan ')
            const keys = args.slice(0,args.length/3); expect(args).toEqual([...keys,...keys,...keys])
            const ids = [...system,...orphan,...(sql.includes('NewsletterErrors ') ? errors : messages).map(s=>s.messageId)]
            return ids.some(id=>keys.includes(id)) ? [{1:1}] : []
        }
        if (sql.includes('NewsletterNotifications ')) {
            expect(sql).toContain('created < ? AND `timestamp` < ?'); expect(sql).toContain('WHERE messageId IN ('); expect(sql).toContain('CAST(messageId AS BINARY) IN ('); expect(args[1]).toBe(args[0]); expect((args.length-2)/2).toBeLessThanOrEqual(256)
            const keys=args.slice(2,2+(args.length-2)/2); expect(args.slice(2)).toEqual([...keys,...keys]); const collated=keys.map(k=>k.toLowerCase())
            const matches=events.filter(e=>collated.includes(e.messageId.toLowerCase())).slice(0,limit)
            return [{n:BigInt(matches.length),isOld:Number(matches.every(e=>e.created<cutoff() && e.timestamp<cutoff())),linked:Number(matches.every(e=>keys.includes(e.messageId)))}]
        }
        expect(sql).toMatch(/FROM Newsletter(?:Messages|Errors) /); expect(sql).toContain('WHERE newsletterBatchId IN ('); expect(sql).toContain('created < ?'); expect(args.length-1).toBeLessThanOrEqual(256)
        expect(args.slice(1).some(id=>bulk.has(id))).toBe(false)
        return (sql.includes('NewsletterErrors ') ? errors : messages).filter(s=>args.slice(1).includes(s.newsletterBatchId)).slice(0,limit)
            .map(s=>({newsletterBatchId:s.newsletterBatchId,messageId:s.messageId,isOld:Number(s.created<cutoff())}))
    })
    const getConnection = vi.fn(async () => ({query,rollback,destroy}))
    const ghostTotals = vi.fn(async (digest:string):Promise<typeof ghost|null> => { expect(digest).toMatch(/^[a-f0-9]{64}$/); expect(destroy).toHaveBeenCalledOnce(); return {...ghost} })
    const run = () => discover({...actualPins,now:()=>now,proxy:{getConnection},ghostTotals})
    return {run,trace,query,rollback,destroy,now,ghostTotals}
}

describe('campaign discovery (no DB connection)', () => {
    it('does not offer journal-reserved residual parents to the small path', async () => {
        const f = fixture({parents:[parent('p','reserved',0)], reserved:['reserved'], messages:[send('p','m',0)]})
        expect(await f.run()).toMatchObject({campaigns:[], skips:[{reason:'not_eligible',count:1}]})
        expect(f.trace.join(' ')).toContain('j.siteId = NewsletterBatch.siteId AND j.batchId = NewsletterBatch.batchId')
        expect(f.ghostTotals).not.toHaveBeenCalled()
    })
    it.each([false,true])('uses one pinned read-only snapshot and the vendor timeout (MariaDB=%s)', async maria => {
        const {run,trace,rollback,destroy} = fixture({maria}); const m = await run()
        expect(m.campaigns).toEqual([]); expect(m.skips).toEqual([]); expect(trace).toContain('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
        expect(trace).toContain('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'); expect(trace).toContain(maria?'SET SESSION max_statement_time=3':'SET SESSION MAX_EXECUTION_TIME=3000')
        expect(trace.join(' ')).toContain(maria?"CONCAT('mariadb:', @@server_id, ':', @@hostname)":'@@server_uuid'); expect(rollback).toHaveBeenCalledOnce(); expect(destroy).toHaveBeenCalledOnce()
    })
    it('walks past page boundaries before grouping; measures independent Ghost totals once, smallest first', async () => {
        const p = Array.from({length:254},(_,i)=>parent(String(i+1).padStart(3,'0'),'too-new',0))
        p.push(parent('255','larger',0),parent('256','small',0),parent('257','too-new',Date.now()),parent('258','larger',0),parent('259','small',Date.now(),'other-site'))
        const f = fixture({parents:p, messages:[send('256','private-small',0),send('255','private-large-1',0)], errors:[send('258','private-large-2',0)], events:[{messageId:'private-small',created:0,timestamp:0}]})
        f.ghostTotals.mockImplementation(async digest => digest===sha('small') ? {...ghost} : {...ghost, recipients:2,failed:0,delivered:2})
        const m = await f.run(); expect(m.createdAtUtc).toBe(utc(f.now)); expect(m.cutoffUtc).toBe(utc(f.now-age))
        expect(m.campaigns).toEqual([{campaignSha256:sha('small'),counts:{batches:1,messages:1,errors:0,notifications:1},ghost},
            {campaignSha256:sha('larger'),counts:{batches:2,messages:1,errors:1,notifications:0},ghost:{...ghost,recipients:2,failed:0,delivered:2}}])
        expect(m.skips).toEqual([{reason:'too_recent',count:1}]); expect(f.trace.filter(s=>s.includes('AND id > ?'))).toHaveLength(1)
        expect(f.ghostTotals.mock.calls.map(args=>args.length)).toEqual([1,1]); expect(JSON.stringify(m)).not.toMatch(/private-|too-new|"larger"|"small"/)
    })
    it.each(['parent','message','error','event-created','event-time'])('excludes exactly-at-cutoff %s activity', async kind => {
        const fixed = Date.now(); vi.spyOn(Date,'now').mockReturnValue(fixed)
        const t = (name:string) => fixed-age-(name===kind ? 0:1)
        try {
            const f = fixture({parents:[parent('p','c',t('parent'))],messages:[send('p','m',t('message'))],errors:[send('p','e',t('error'))],
                events:[{messageId:'m',created:t('event-created'),timestamp:t('event-time')}]})
            expect((await f.run()).skips).toEqual([{reason:'too_recent',count:1}]); expect(f.ghostTotals).not.toHaveBeenCalled()
        } finally { vi.restoreAllMocks() }
    })
    it('checks the final notification chunk before accepting a campaign', async () => {
        const messages = Array.from({length:257},(_,i)=>send('p',`m-${i}`,0))
        const f = fixture({parents:[parent('p','c',0)], messages, events:[{messageId:'m-256',timestamp:0,created:Date.now()}]})
        expect((await f.run()).skips).toEqual([{reason:'too_recent',count:1}]); expect(f.ghostTotals).not.toHaveBeenCalled()
        expect(f.query.mock.calls.filter(([sql])=>sql.includes('FROM NewsletterNotifications ')).map(([,args])=>(args!.length-2)/2)).toEqual([256,1])
    })
    it('bounds even a hot notification key and refuses a collation-only event link',async()=>{
        const base={parents:[parent('p','c',0)], messages:[send('p','m',0)]}
        const busy=fixture({...base,events:Array.from({length:20001},()=>({messageId:'m',created:0,timestamp:0}))})
        expect((await busy.run()).skips).toEqual([{reason:'oversize',count:1}]); expect(busy.ghostTotals).not.toHaveBeenCalled()
        const alias=fixture({...base,events:[{messageId:'M',created:0,timestamp:0}]})
        expect((await alias.run()).skips).toEqual([{reason:'ambiguous_scope',count:1}]); expect(alias.ghostTotals).not.toHaveBeenCalled()
    })
    it('does not return the first campaign when a subsequent Ghost read times out', async () => {
        vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
        try {
            const f = fixture({parents:[parent('a','a',0),parent('b','b',0)],messages:[send('a','m-a',0),send('b','m-b',0)]})
            f.ghostTotals.mockResolvedValueOnce({...ghost}).mockImplementationOnce(()=>new Promise(()=>{}))
            const failure = expect(f.run()).rejects.toThrow('discovery_budget_exceeded')
            await vi.advanceTimersByTimeAsync(30_001); await failure; expect(f.ghostTotals).toHaveBeenCalledTimes(2)
        } finally { vi.useRealTimers() }
    })
    it.each(['system','orphan','alias','collation'])('refuses ambiguous %s links', async kind => {
        const f = fixture({parents:[parent('p','a',0),...(kind==='collation'?[parent('q','A',0)]:[])],messages:[send('p','m',0)],
            errors:kind==='alias'?[send('other','m',0)]:[], system:kind==='system'?['m']:[], orphan:kind==='orphan'?['m']:[]})
        expect((await f.run()).skips).toEqual([{reason:'ambiguous_scope',count:1}]); expect(f.ghostTotals).not.toHaveBeenCalled()
    })
    it.each([{badDb:true},{missingIndex:true},{parents:[parent('p','a',0,pins.siteId.toUpperCase())]}])('fails closed for identity, index, or tenant drift', async config => {
        const f = fixture(config); await expect(f.run()).rejects.toThrow('retention_discovery_failed'); expect(f.rollback).toHaveBeenCalledOnce(); expect(f.destroy).toHaveBeenCalledOnce()
    })
    it('ranks a multi-million-row history by FK counts; only 16 receive detail reads, enough for ten survivors', async () => {
        const bulk:Bulk = new Map(Array.from({length:128},(_,i)=>[`heavy-${i}`,{messages:18000,errors:0,notifications:33000}]))
        const small = Array.from({length:16},(_,i)=>`small-${i}`)
        const p = [...bulk.keys(),...small].map(id=>parent(id,id,0))
        const f = fixture({parents:p,messages:small.map(id=>send(id,'m-'+id,0)),bulk,clock:20_000*day})
        expect([...bulk.values()].reduce((s,c)=>s+c.messages,0)).toBeGreaterThan(2_300_000)
        expect([...bulk.values()].reduce((s,c)=>s+c.notifications,0)).toBeGreaterThan(4_000_000)
        for (let i=0;i<6;i++) f.ghostTotals.mockResolvedValueOnce(null)
        const m = await f.run(); expect(m.campaigns).toHaveLength(10); expect(f.ghostTotals).toHaveBeenCalledTimes(16)
        expect(m.skips).toEqual([{reason:'deferred',count:128},{reason:'ghost_unavailable',count:6}])
        expect(f.query.mock.calls.filter(([sql])=>sql.startsWith('SELECT 0 probe'))).toHaveLength(36)
        const detailed=f.query.mock.calls.filter(([sql])=>sql.includes('FROM NewsletterNotifications '))
        expect(detailed).toHaveLength(16); expect(detailed.map(([,args])=>args![2]).sort()).toEqual(small.map(id=>'m-'+id).sort())
    })
    it.each([20_000,20_001,20_003,20_005])('inspects the same smallest prefix on UTC day %i',async d=>{
        const ids = Array.from({length:25},(_,i)=>`r${i}`), parents = ids.map(id=>parent(id,id,0))
        const messages = ids.map(id=>send(id,`${id}-m`,0))
        const errors = ids.flatMap((id,i)=>Array.from({length:i},(_,j)=>send(id,`${id}-e${j}`,0)))
        const f=fixture({parents,messages,errors,clock:d*day}); const m=await f.run()
        const first = ids.slice(0,16).map(sha)
        expect(f.ghostTotals.mock.calls.map(([id])=>id)).toEqual(first)
        expect(m.campaigns.map((c:{campaignSha256:string})=>c.campaignSha256)).toEqual(first)
        expect(m.skips).toEqual([{reason:'deferred',count:9}])
    })
    it('resolves a send-count tie at the window edge by digest; measured notifications order the manifest',async()=>{
        const ids=Array.from({length:17},(_,i)=>`tie-${i}`).sort((a,b)=>sha(a).localeCompare(sha(b)))
        const f=fixture({parents:ids.map(id=>parent(id,id,0)),messages:ids.map(id=>send(id,id,0)),
            events:[{messageId:ids[0],created:0,timestamp:0}]})
        const m=await f.run(), first=ids.slice(0,16).map(sha)
        expect(f.ghostTotals.mock.calls.map(([id])=>id)).toEqual(first)
        expect(m.campaigns.map((c:{campaignSha256:string})=>c.campaignSha256)).toEqual([...first.slice(1),first[0]])
        expect(m.skips).toEqual([{reason:'deferred',count:1}])
    })
    it('does not backfill a blocked window with larger campaigns on a later night',async()=>{
        const ids = Array.from({length:16},(_,i)=>`blocked-${i}`)
        const bulk:Bulk = new Map([['next',{messages:2,errors:0,notifications:0}]])
        for (const d of [20_002,20_003]) {
            const f=fixture({parents:[...ids,'next'].map(id=>parent(id,id,0)),messages:ids.map(id=>send(id,id,0)),bulk,clock:d*day})
            f.ghostTotals.mockResolvedValue(null)
            const m=await f.run(); expect(m.campaigns).toEqual([])
            expect(f.ghostTotals.mock.calls.map(([id])=>id)).toEqual(ids.map(sha).sort())
            expect(m.skips).toEqual([{reason:'deferred',count:1},{reason:'ghost_unavailable',count:16}])
        }
    })
    it('fails the whole run if ranking itself exceeds the independent index-entry budget',async()=>{
        const bulk:Bulk = new Map(Array.from({length:401},(_,i)=>[`h${i}`,{messages:20000,errors:0,notifications:0}]))
        const f=fixture({parents:[...bulk.keys()].map(id=>parent(id,id,0)),bulk})
        await expect(f.run()).rejects.toThrow('discovery_budget_exceeded'); expect(f.ghostTotals).not.toHaveBeenCalled(); expect(f.trace.some(s=>s.includes('FROM NewsletterNotifications '))).toBe(false)
    })
    it('skips per-campaign oversize (not a truncated count); refuses an incomplete global scan', async () => {
        const f = fixture({parents:[parent('p','a',0)],messages:Array.from({length:20001},(_,i)=>send('p',String(i),0))})
        expect((await f.run()).skips).toEqual([{reason:'oversize',count:1}]); expect(f.ghostTotals).not.toHaveBeenCalled()
        const busy = fixture({parents:Array.from({length:4097},(_,i)=>parent(String(i),String(i),0))}); await expect(busy.run()).rejects.toThrow('discovery_budget_exceeded'); expect(busy.ghostTotals).not.toHaveBeenCalled()
    })
    it('distinguishes measured missing/oversize Ghost evidence from an incomplete read', async () => {
        const f = fixture({parents:[parent('p','c',0)],messages:[send('p','m',0)]}); f.ghostTotals.mockResolvedValueOnce(null).mockResolvedValueOnce({...ghost,recipients:20001}).mockRejectedValueOnce(Error('sensitive DB error'))
        expect((await f.run()).skips).toEqual([{reason:'ghost_unavailable',count:1}]); expect((await f.run()).skips).toEqual([{reason:'oversize',count:1}]); await expect(f.run()).rejects.toThrow(/^retention_discovery_failed$/)
    })
})

const dirs:string[]=[]
function dest() { const d=mkdtempSync(join(tmpdir(),'retention-discovery-')); dirs.push(d); return {d,file:join(d,'manifest.json')} }
afterEach(()=>{ while(dirs.length) rmSync(dirs.pop()!,{recursive:true,force:true}) })
const manifest = (now=Date.now())=>({version:1,...pins,createdAtUtc:utc(now),cutoffUtc:utc(now-age),
    campaigns:[{campaignSha256:sha('campaign'),counts:{batches:1,messages:1,errors:0,notifications:0},ghost:{...ghost}}],skips:[] as {reason:string,count:number}[]})
const write = (file:string,m:unknown)=>writeFileSync(file,JSON.stringify(m)+'\n',{mode:0o600})
describe('private manifest',()=>{
    it.each([9_999,10_000,20_000])('roundtrips numeric proxy and Ghost counts of %i without a four-digit ceiling',n=>{
        const {file}=dest(), m=manifest(), c=m.campaigns[0]
        c.counts={batches:n,messages:n,errors:n,notifications:n}; c.ghost={recipients:n,delivered:n,failed:0,opened:n}
        saveManifest(file,m); expect(loadManifest(file,pins)).toEqual(m)
    })
    it('publishes once, 0600, roundtrips, and checks all independently supplied pins',()=>{
        const {file}=dest(), m=manifest(); m.skips.push({reason:'deferred',count:50}); saveManifest(file,m); expect(statSync(file).mode & 0o7777).toBe(0o600); expect(loadManifest(file,pins)).toEqual(m)
        expect(()=>saveManifest(file,m)).toThrow(); for(const k of Object.keys(pins)) expect(()=>loadManifest(file,{...pins,[k]:'other'})).toThrow()
    })
    it('rejects symlinks at any component, hardlinks, permissive dir/file and oversized input',()=>{
        const {d,file}=dest(); const sub=join(d,'sub'); mkdirSync(sub,{mode:0o700}); const target=join(sub,'m'); saveManifest(target,manifest())
        symlinkSync(sub,join(d,'symdir')); expect(()=>loadManifest(join(d,'symdir','m'),pins)).toThrow(); expect(()=>saveManifest(join(d,'symdir','new'),manifest())).toThrow()
        symlinkSync(target,file); expect(()=>loadManifest(file,pins)).toThrow(); expect(()=>saveManifest(file,manifest())).toThrow(); expect(()=>JSON.parse(readFileSync(target,'utf8'))).not.toThrow()
        chmodSync(sub,0o750); expect(()=>loadManifest(target,pins)).toThrow(); chmodSync(sub,0o700); chmodSync(target,0o640); expect(()=>loadManifest(target,pins)).toThrow(); chmodSync(target,0o600)
        linkSync(target,join(sub,'alias')); expect(()=>loadManifest(target,pins)).toThrow(); const huge=join(d,'huge'); writeFileSync(huge,Buffer.alloc(1024*1024+1),{mode:0o600}); expect(()=>loadManifest(huge,pins)).toThrow()
    })
    it('rejects stale/future data, cutoff tampering, extra fields, noncanonical/duplicate keys, invalid counts, duplicates, and unsorted entries',()=>{
        const {file}=dest(), m=manifest(), c=m.campaigns[0]
        const invalid = [manifest(Date.now()-day-1000), manifest(Date.now()+60_000), {...m,cutoffUtc:utc(Date.parse(m.cutoffUtc)+1)}, {...m,recipient:'not allowed'},
            {...m,campaigns:[c,c]}, {...m,campaigns:[{...c,counts:{...c.counts,errors:-1}}]}, {...m,campaigns:[{...c,ghost:{...ghost,opened:2}}]},
            {...m,campaigns:[{...c,counts:{...c.counts,notifications:20001}}]}, {...m,campaigns:[{...c,counts:{...c.counts,messages:2},campaignSha256:sha('b')},c]},
            {...m,campaigns:[{...c,campaignSha256:c.campaignSha256+'\n'}]}, {...m,skips:[{reason:'private id',count:1}]}, {...m,skips:[{reason:'oversize',count:1},{reason:'oversize',count:2}]}]
        for (const bad of invalid) { write(file,bad); expect(()=>loadManifest(file,pins)).toThrow('manifest_load_failed') }
        writeFileSync(file,JSON.stringify(m).replace('"version":1','"version":2,"version":1')+'\n'); expect(()=>loadManifest(file,pins)).toThrow('manifest_load_failed')
    })
})
