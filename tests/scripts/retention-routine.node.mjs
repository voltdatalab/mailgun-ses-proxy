import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { decodePinnedTotals } from '../../scripts/newsletter-retention-ghost-snapshot.mjs'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { reportParts } from '../../scripts/retention-ops.mjs'
import { proxyOptions, runRoutine, runRoutineCli } from '../../scripts/retention-routine.mjs'

const cli = fileURLToPath(new URL('../../scripts/retention-routine.mjs',import.meta.url))
const campaign = 'a'.repeat(64), ghost = {recipients:1,delivered:1,failed:0,opened:0}, counts = {batches:1,messages:1,errors:0,notifications:2}
const secret = 'offline$fixture@local', db = 'ghost_fixture', uuid = '12345678-1234-1234-1234-123456789abc'
const json = obj => JSON.stringify(obj)+'\n'
const ok = obj => ({stdout:json(obj),stderr:'',status:0,signal:null})
const fixture = (t, campaignCounts = counts, campaigns = [campaign]) => {
    const root = mkdtempSync(path.join(tmpdir(),'ret-routine-')); t.after(() => rmSync(root,{recursive:true,force:true}))
    const creds = path.join(root,'creds'), work = path.join(root,'RUNNING'), pause = path.join(root,'PAUSE')
    mkdirSync(creds,{mode:0o700}); const pw = path.join(creds,'proxy-password'); writeFileSync(pw,secret+'\n',{mode:0o400})
    const env = {NUCLEO_SITE_ID:'fixture',NUCLEO_PROXY_DATABASE_NAME:'proxy_fixture',NUCLEO_PROXY_SERVER_UUID:'mariadb:1:test',NUCLEO_GHOST_DATABASE_NAME:db,
        NUCLEO_GHOST_SERVER_UUID:uuid,CREDENTIALS_DIRECTORY:creds,NUCLEO_PROXY_DATABASE_URL:'mysql://evil/other',NUCLEO_GHOST_DATABASE_URL:'mysql://untrusted/',
        NODE_OPTIONS:'--import /untrusted',PATH:'/untrusted',BUN:'/untrusted',AWS_SECRET_ACCESS_KEY:'not-for-children'}
    const calls = [], snapshots = [], reports = [], sql = [], reads = [], pool = {end:async () => {}}
    const deps = {
        root, utcNow:() => Date.UTC(2025,0,1,1), openPool:async options => { sql.push(options); return pool },
        report:async s => { reports.push(s) }, observe:async () => ({ok:true,reasons:[]}),
        ghostTotals:(digest,pins) => { reads.push({digest,pins}); return ghost },
        discover:async input => {
            const start = Date.now(), {siteId,databaseName,serverUuid} = input
            assert.equal(input.proxy,pool)
            return {version:1,siteId,databaseName,serverUuid,createdAtUtc:new Date(start).toISOString(),cutoffUtc:new Date(start-90*86400_000).toISOString(),
                campaigns:await Promise.all(campaigns.map(async campaignSha256 => ({campaignSha256,counts:campaignCounts,ghost:await input.ghostTotals(campaignSha256)}))),skips:[]}
        },
        spawn:(exe,args,opts) => {
            calls.push({exe,args,opts}); assert.equal(opts.shell,false); assert.equal(opts.cwd,'/'); assert.ok(!JSON.stringify(args).includes(secret))
            if (exe === process.execPath) {
                assert.match(args[0],/\/newsletter-retention-ghost-snapshot\.mjs$/); assert.ok(campaigns.includes(args[1]))
                assert.deepEqual(opts.env,{PATH:'/usr/bin:/bin',LANG:'C'})
                const file = args[2]; assert.equal(path.dirname(file),work); assert.ok(!snapshots.includes(file)); snapshots.push(file)
                const snap = {version:1,campaignSha256:args[1],databaseName:db,serverUuid:uuid,readAtUtc:new Date().toISOString(),totals:ghost,
                    recipients:[{digest:'b'.repeat(64),deliveredAt:'2020-01-01T12:00:00.000Z',openedAt:null,failedAt:null}]}
                writeFileSync(file,json(snap),{mode:0o600,flag:'wx'})
                return ok({state:'snapshot_written',totals:ghost,ghostStateSha256:ghostStateSha256(snap,snap)})
            }
            assert.equal(exe,'/opt/nucleo-retention/bin/bun'); assert.equal(args[0],'--no-env-file'); assert.match(args[1],/\/newsletter-retention-single-campaign\.ts$/)
            assert.ok(campaigns.includes(args[2])); assert.deepEqual(args.slice(2,7),[args[2],['batches','messages','errors','notifications'].map(k => campaignCounts[k]).join(','),'1,1,0,0','--ghost-snapshot',snapshots.at(-1)])
            const url = new URL(opts.env.NUCLEO_PROXY_DATABASE_URL)
            assert.deepEqual([url.hostname,url.port,url.username,url.pathname,decodeURIComponent(url.password)],['127.0.0.1','3306','newsletter_retention','/proxy_fixture',secret])
            for (const key of ['NODE_OPTIONS','BUN','AWS_SECRET_ACCESS_KEY','CREDENTIALS_DIRECTORY','NUCLEO_GHOST_DATABASE_URL']) assert.ok(!(key in opts.env))
            const bytes = readFileSync(args[6]), snap = JSON.parse(bytes)
            return ok({state:args.includes('--apply') ? 'committed_proxy_verified_ghost_pending' : 'preflight_ok',counts:campaignCounts,
                ghostSnapshotSha256:createHash('sha256').update(bytes).digest('hex'),ghostStateSha256:ghostStateSha256(snap,snap)})
        },
    }
    return {run:(...args) => runRoutine(args,env,deps),root,work,pause,pw,creds,calls,snapshots,reports,sql,reads,env,deps}
}

test('absent and exact zero produce identical discovery, simulation/apply and nightly reports; never open a pilot input', async t => {
    const {registerHooks} = await import('node:module')
    const hook = registerHooks({resolve(s,ctx,next) {
        if (/retention-(?:large-)?pilot/.test(s)) assert.fail('disabled pilot import')
        return next(s,ctx)
    }})
    try {
        const runs=[]
        for (const flag of [undefined,'0']) {
            const f=fixture(t,counts,[])
            if(flag !== undefined) f.env.RETENTION_LARGE_PILOT = flag
            Object.defineProperty(f.deps,'pilotWorker',{get:() => assert.fail('disabled worker read')})
            const results=[]
            for(const cmd of ['discover','simulate','apply']) results.push(await f.run(cmd,'compare.json'))
            results.push(await f.run('nightly'));f.env.RETENTION_MODE='apply';results.push(await f.run('nightly'))
            assert.deepEqual(f.reports,results);assert.equal(f.sql.length,5);assert.deepEqual(f.calls,[])
            assert.deepEqual(readdirSync(f.root).sort(),['creds','manifests']);assert.equal(readdirSync(path.join(f.root,'manifests')).length,3)
            runs.push(results)
        }
        assert.deepEqual(...runs)
    } finally {hook.deregister()}
})

test('flag=1 runs discovery and simulations at the small limit, warns in JSON and topic and opens no pilot inputs',async t=>{
    const f=fixture(t); Object.assign(f.env,{RETENTION_LARGE_PILOT:'1',RETENTION_LIMIT:'2'})
    const forbidden=()=>assert.fail('non-apply accessed pilot inputs')
    for (const key of ['pilotWorker','utcNow']) Object.defineProperty(f.deps,key,{get:forbidden})
    const {registerHooks}=await import('node:module')
    const hook=registerHooks({resolve(s,ctx,next){if (/retention-(?:large-)?pilot/.test(s)) forbidden(); return next(s,ctx)}})
    try {
        const results=[await f.run('discover','saved.json'),await f.run('simulate','saved.json'),await f.run('nightly')]
        f.env.RETENTION_MODE='simulate'; results.push(await f.run('nightly'))
        assert.deepEqual(f.reports,results); assert.deepEqual(results.map(s=>s.status),Array(4).fill('completed'))
        assert.equal(results[0].eligible,1)
        for(const s of results) {
            assert.deepEqual(s.warnings,{large_pilot_requires_apply:1}); assert.match(reportParts(s).join('\n'),/^warnings: large_pilot_requires_apply=1$/m)
        }
        for(const s of results.slice(1)) assert.deepEqual([s.mode,s.limit,s.succeeded,s.receipts[0].state],['simulate',2,1,'preflight_ok'])
        assert.equal(f.calls.filter(c=>c.exe!==process.execPath).length,3); assert(!f.calls.some(c=>c.args.includes('--apply')))
        assert.deepEqual(readdirSync(f.root).sort(),['creds','manifests'])
        f.env.RETENTION_MODE='typo'; await assert.rejects(f.run('nightly'),/invalid_arguments/)
    } finally {hook.deregister()}
})
test('invalid pilot flag including empty is OFF, with one allowlisted warning in JSON and topic', async t => {
    for (const flag of ['', 'false', '01', 'private-value\n']) {
        const f=fixture(t); Object.assign(f.env,{RETENTION_LARGE_PILOT:flag,RETENTION_MODE:'apply'})
        Object.defineProperty(f.deps,'pilotWorker',{get:()=>assert.fail('invalid flag accessed pilot')})
        const s=await f.run('nightly'); assert.equal(s.succeeded,1); assert.equal(s.receipts[0].ghostVerified,true)
        assert.deepEqual(f.reports,[s]); assert.deepEqual(s.warnings,{invalid_large_pilot_flag:1})
        const text=reportParts({...s,warnings:{...s.warnings,private_extra:1}}).join('\n')
        assert.match(text,/^warnings: invalid_large_pilot_flag=1$/m); assert.doesNotMatch(text+JSON.stringify(s),/private-value|private_extra/)
        assert.deepEqual(readdirSync(f.root).sort(),['creds','manifests'])
    }
})
const pilotReceipt = {mode:'pilot',status:'partial',state:'partial_verified',reason:'row_budget',parts:100,rows:10000,
    partWriterMaxMs:2,writeDispatched:true,partP95Ms:3,partMaxMs:4,closeMs:null,waits:0,backlogStart:null,backlogEnd:null,backlogNet:null,
    pauseVerified:false,prefixReconciled:false,quarantineWriter:false}
test('pilot night keeps the small limit, all small postchecks, independent report and one lifecycle lock',async t=>{
    const f=fixture(t,counts,[campaign,'c'.repeat(64)]); Object.assign(f.env,{RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply',RETENTION_LIMIT:'2'})
    let inode, poolEnded=false
    const open=f.deps.openPool; f.deps.openPool=async opts=>{const pool=await open(opts); pool.end=async()=>{poolEnded=true}; return pool}
    f.deps.report=s=>{inode??=statSync(f.work).ino; assert.equal(inode,statSync(f.work).ino); assert.ok(existsSync(path.join(f.work,'BATCH')));f.reports.push(s)}
    f.deps.pilotWorker=ctx=>{
        assert.equal(ctx.env.RETENTION_LIMIT,'1');assert.equal(f.env.RETENTION_LIMIT,'2');assert(poolEnded)
        assert.equal(inode,statSync(f.work).ino);assert.deepEqual(readdirSync(f.work),['BATCH']);assert.equal(f.calls.length,6)
        assert.deepEqual(f.reports.map(s=>[s.mode,s.limit,s.succeeded]),[['apply',2,2]]);assert(f.reports[0].receipts.every(r=>r.ghostVerified))
        return pilotReceipt
    }
    const result=await f.run('nightly'); assert.deepEqual(f.reports.map(s=>s.mode),['apply','pilot']); assert.deepEqual(result.small,f.reports[0]);assert.deepEqual(result.pilot,pilotReceipt)
})
test('35-minute small deadline is enforced after its gate; the other 15 include both pilot tails',async t=>{
    const f=fixture(t);Object.assign(f.env,{RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply'})
    let at=0;f.deps.now=()=>at; f.deps.observe=()=>{at=35*60_000;return {ok:true}}
    f.deps.pilotWorker=ctx=>{assert.equal(ctx.deadlineMs+60_000,50*60_000);assert.equal(f.reports[0].limit,10);return pilotReceipt}
    const result=await f.run('nightly');assert.deepEqual(result.small.skips,{worker_budget_exceeded:1}); assert.equal(f.calls.length,1);assert.deepEqual(result.pilot,pilotReceipt)
})
test('a known shared red gate on small is not retried for pilot, and no claim or PAUSE is created',async t=>{
    const f=fixture(t); Object.assign(f.env,{RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply'})
    let calls=0;f.deps.pilotWorker=()=>{calls++;return pilotReceipt};f.deps.observe=()=>({ok:false,reasons:['recent_batches']})
    const s=await f.run('nightly');assert.equal(calls,0); assert.equal(s.attempted,0); assert.deepEqual(s.small.skips,{recent_batches:1})
    assert.deepEqual(f.reports.map(r=>r.status),['completed','skipped']); assert.match(reportParts(s)[0],/status=skipped reason=small_gate_blocked/)
    assert(!existsSync(f.pause));assert(!readdirSync(f.root).some(k=>k.startsWith('PILOT-NIGHT')))
})
test('validated small preflight lock codes block only the pilot handoff, not legacy small skips',async t=>{
    for (const code of ['1205','1213','UNKNOWN']) {
        const f=fixture(t,counts,[campaign,'c'.repeat(64)]);Object.assign(f.env,{RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply'})
        const spawn=f.deps.spawn
        f.deps.spawn=(exe,args,opts)=>exe!==process.execPath && args[2]===campaign ? {status:1,stdout:'',stderr:json({
            state:'preflight_failed: scope, count, age or correlation',diagnostic:{phase:'preflight',parent:0,elapsedMs:1,code}})} : spawn(exe,args,opts)
        let workers=0;f.deps.pilotWorker=()=>{workers++;return pilotReceipt}
        const s=await f.run('nightly');assert.deepEqual(s.small.skips,{scope_count_age_or_correlation:1});assert.equal(s.small.succeeded,1)
        assert.equal(workers,code==='UNKNOWN'?1:0);assert.equal(s.reason,workers?'row_budget':'small_gate_blocked')
        assert.equal(readdirSync(f.root).some(k=>k.startsWith('PILOT-NIGHT')),workers===1);assert(!existsSync(f.pause))
    }
})
test('failed pilot delivery still latches and retains the verified small receipt and no-write pilot receipt',async t=>{
    const f=fixture(t);Object.assign(f.env,{RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply'})
    const noWrite={...pilotReceipt,status:'skipped',state:'not_started',reason:'queue',parts:0,rows:0,writeDispatched:false,
        partWriterMaxMs:null,partP95Ms:null,partMaxMs:null}
    f.deps.pilotWorker=()=>noWrite
    f.deps.report=s=>{f.reports.push(s);if(s.mode==='pilot')throw Error('offline delivery failure')}
    await assert.rejects(f.run('nightly'),err=>{
        assert.equal(err.message,'report_failed');assert.deepEqual(err.summary.pilot,noWrite)
        assert.equal(err.summary.small.receipts[0].ghostVerified,true);assert.equal(err.summary.small.succeeded,1);return true
    })
    assert(existsSync(f.pause));assert.equal(f.reports.length,2)
})
test('discovery and report both fail: preserve the original reason without a PAUSE or pilot claim',async t=>{
    const f=fixture(t); Object.assign(f.env,{RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply'})
    f.deps.discover=()=>{throw Error('retention_discovery_failed')}
    f.deps.report=s=>{f.reports.push(s);throw Error('offline delivery failure')}
    await assert.rejects(f.run('nightly'),e=>{
        assert.equal(e.message,'report_failed');assert.deepEqual(e.summary,{status:'halted',reason:'retention_discovery_failed',mode:'apply'});return true
    })
    assert.equal(f.reports.length,1);assert.deepEqual(readdirSync(f.root).sort(),['creds','manifests'])
})
for(const kind of ['small_report','shared_gate','apply_refusal','worker_skip','worker_unknown']) {
    test(`failed topic delivery: ${kind} retains the stop evidence and exits nonzero`,async t=>{
        const {dispatchPilot,pilotTopicSummary}=await import('../../scripts/retention-pilot-dispatch.mjs')
        const noWrite={...pilotReceipt,status:'skipped',state:'not_started',reason:'queue',parts:0,rows:0,writeDispatched:false,
            partWriterMaxMs:null,partP95Ms:null,partMaxMs:null}
        const shared=['small_report','shared_gate','apply_refusal'].includes(kind), invoked=kind==='apply_refusal', unknown=kind==='worker_unknown'
        const f=fixture(t,counts,shared?[campaign]:[]); Object.assign(f.env,{RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply'})
        let workers=0, applies=0
        if(shared && !invoked) f.deps.observe=()=>({ok:false,reasons:['recent_batches']})
        const spawn=f.deps.spawn
        f.deps.spawn=(exe,args,opts)=>{
            if(args.includes('--apply')) {
                applies++
                if(invoked) return {status:1,stdout:'',stderr:json({state:'preflight_failed: scope, count, age or correlation',
                    diagnostic:{phase:'preflight',parent:0,elapsedMs:1,code:'1205'}})}
            }
            return spawn(exe,args,opts)
        }
        f.deps.pilotWorker=ctx=>dispatchPilot(ctx,()=>{workers++;return unknown?{status:null,signal:'SIGKILL'}:ok(noWrite)})
        const topic=[]
        f.deps.report=s=>{
            f.reports.push(s); topic.push(reportParts(s.mode==='pilot'?pilotTopicSummary(s):s).join('\n'))
            if(kind==='small_report'||s.mode==='pilot')throw Error('offline delivery failure')
        }
        const stderr=t.mock.method(console,'error',()=>{})
        assert.equal(await runRoutineCli(['nightly'],f.env,f.deps),1); assert.equal(stderr.mock.callCount(),1)
        const {status,reason,summary}=JSON.parse(stderr.mock.calls[0].arguments[0]); assert.equal(status,'halted'); assert.equal(reason,'report_failed')
        const small=kind==='small_report'?summary:summary.small
        assert.deepEqual(small,f.reports[0]); assert.equal(small.attempted,shared?1:0); assert.equal(small.succeeded,0)
        assert.deepEqual(small.skips,shared?{[invoked?'scope_count_age_or_correlation':'recent_batches']:1}:{})
        if(kind!=='small_report') {
            assert.deepEqual(summary,{...f.reports[1],small});assert.equal(summary.reason,shared?'small_gate_blocked':unknown?'pilot_execution_failed':'queue')
            assert.equal(summary.writeDispatched,unknown?null:false);assert.equal(summary.rows,unknown?null:0)
            assert.deepEqual(summary.pilot,kind==='worker_skip'?noWrite:undefined)
            assert.match(topic[1],shared?/reason=small_gate_blocked/:unknown?/reason=receipt_unknown parts=unknown rows=unknown/:/reason=queue/)
        }
        assert.equal(f.reports.length,kind==='small_report'?1:2);assert.equal(applies,invoked?1:0);assert.equal(workers,shared?0:1)
        assert.equal(existsSync(f.pause),invoked||unknown);assert(!existsSync(f.work));assert.equal(existsSync(path.join(f.root,'PILOT-NIGHT-2025-01-01')),!shared)
    })
}
test('uncertain small child, failed small report, PAUSE or foreign leftover at handoff never opens pilot',async t=>{
    for (const stop of ['uncertain','report','pause','foreign','batch']) {
        const f=fixture(t);Object.assign(f.env,{RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply'})
        let calls=0;f.deps.pilotWorker=()=>{calls++;return pilotReceipt}
        if(stop==='uncertain') {const spawn=f.deps.spawn; f.deps.spawn=(exe,...rest)=>exe===process.execPath?spawn(exe,...rest):{status:null,signal:'SIGKILL'}}
        f.deps.report=s=>{f.reports.push(s);if(s.mode!=='apply')return
            if(stop==='report')throw Error('private');if(stop==='pause')writeFileSync(f.pause,'',{mode:0o600})
            if(stop==='foreign'||stop==='batch')writeFileSync(path.join(f.work,stop==='batch'?'BATCH/foreign':'foreign'),'')}
        if(['report','foreign','batch'].includes(stop))await assert.rejects(f.run('nightly'))
        else assert.equal((await f.run('nightly')).reason,stop==='pause'?'pause_present':'execution_failed')
        assert.equal(calls,0); assert(!readdirSync(f.root).some(k=>k.startsWith('PILOT-NIGHT')))
        assert.equal(existsSync(f.work),stop==='foreign'||stop==='batch'); assert.equal(existsSync(f.pause),['uncertain','report','pause'].includes(stop))
    }
})
test('real CLI help and bad invocation are offline and redact argv', () => {
    for (const [args,status] of [[['--help'],0],[['apply','../unsafe-private.json'],1],[['nightly','--apply'],1],[['nightly'],1]]) {
        const result = spawnSync(process.execPath,[cli,...args],{encoding:'utf8',env:{RETENTION_MODE:'APPLY'}})
        assert.equal(result.status,status); assert.match(result.stdout+result.stderr,status ? /invalid_arguments/ : /Usage:/)
        assert.doesNotMatch(result.stdout+result.stderr,/unsafe-private/)
    }
})
test('an unrelated parse error retains only the sanitized invalid pilot flag warning',()=>{
    const out=spawnSync(process.execPath,[cli,'nightly'],{encoding:'utf8',env:{RETENTION_LIMIT:'bad',RETENTION_LARGE_PILOT:'private-invalid'}})
    assert.equal(out.status,1);assert.equal(out.stdout,'');assert.deepEqual(JSON.parse(out.stderr),{
        status:'halted',reason:'invalid_configuration',warnings:{invalid_large_pilot_flag:1}})
})
test('pinned totals distinguish a complete missing row from SQL/transport failure, wrong pins, duplicate or truncated rows', () => {
    const pins = {databaseName:db,serverUuid:uuid}, I = `I\t${db}\t${uuid}\t2026-01-01T00:00:00.000Z\n`, end = 'E\t2\nEND\n'
    assert.deepEqual(decodePinnedTotals(I+'T\t1\t1\t0\t0\n'+end,pins),ghost)
    assert.deepEqual(decodePinnedTotals(I+'T\t24000\t21000\t0\t0\n'+end,pins),{recipients:24000,delivered:21000,failed:0,opened:0})
    assert.equal(decodePinnedTotals(I+end,pins),null)
    for (const bad of ['',I,I+'ERROR xyz\n'+end,I+'T\t1\t1\t0\t0\nT\t1\t1\t0\t0\n'+end,I+'E\t1\nEND\n',I.replace(uuid,uuid.toUpperCase())+end]) assert.throws(() => decodePinnedTotals(bad,pins))
})
test('credential must be owned and 0400/0600; no symlink, extra link, env password or URL',t => {
    const f = fixture(t)
    for (const mode of [0o400,0o600]) { chmodSync(f.pw,mode); assert.equal(proxyOptions(f.env).password,secret) }
    for (const mode of [0o644,0o660,0o700]) { chmodSync(f.pw,mode); assert.throws(() => proxyOptions(f.env),/^Error: credential_failed$/) }
    chmodSync(f.pw,0o600); const copy = path.join(f.root,'other'); linkSync(f.pw,copy); assert.throws(() => proxyOptions(f.env),/credential_failed/)
    unlinkSync(f.pw); symlinkSync(copy,f.pw); assert.throws(() => proxyOptions(f.env),/credential_failed/)
    unlinkSync(f.pw); assert.throws(() => proxyOptions({...f.env,MYSQL_PWD:secret}),/credential_failed/)
})
test('discover, simulate, apply: fixed binaries, counts, private manifest, independent post snapshot and cleaned owned files',async t => {
    const f = fixture(t), name = 'daily.json', manifest = path.join(f.root,'manifests',name)
    assert.equal((await f.run('discover',name)).eligible,1); assert.equal(f.calls.length,0)
    assert.deepEqual(f.reads,[{digest:campaign,pins:{databaseName:db,serverUuid:uuid}}]); assert.equal(statSync(manifest).mode & 0o777,0o600)
    assert.equal(f.sql[0].host,'127.0.0.1'); assert.equal(f.sql[0].user,'newsletter_retention'); assert.equal(f.sql[0].database,'proxy_fixture')
    assert.equal(f.sql[0].socketTimeout,45_000)
    const sim = await f.run('simulate',manifest); assert.equal(sim.receipts[0].state,'preflight_ok'); assert.equal(f.calls.length,2); assert.ok(!f.calls[1].args.includes('--apply'))
    const apply = await f.run('apply',name); assert.equal(apply.receipts[0].ghostVerified,true); assert.equal(apply.succeeded,1)
    assert.equal(f.calls.length,5); assert.equal(f.calls[3].args.at(-1),'--apply'); assert.equal(f.reports.length,3)
    assert.ok(!existsSync(f.work) && !existsSync(f.pause)); assert.ok(f.snapshots.every(file => !existsSync(file)))
})
test('outer executor deadline retains readback headroom for large apply, not for simulate',async t => {
    const f = fixture(t,{batches:4,messages:2762,errors:0,notifications:7034})
    assert.equal((await f.run('nightly')).succeeded,1)
    f.env.RETENTION_MODE = 'apply'; assert.equal((await f.run('nightly')).receipts[0].ghostVerified,true)
    assert.deepEqual(f.calls.filter(c => c.exe !== process.execPath).map(c => c.opts.timeout),[90_000,120_000])
})
test('nightly defaults simulate, explicit apply only; stop/lock cover discovery through final report',async t => {
    const f = fixture(t); let overlap, nested = false
    const discover = f.deps.discover
    f.deps.discover = async input => {
        assert.equal(statSync(f.work).mode & 0o777,0o700)
        if (!nested) { nested = true; overlap = await f.run('nightly') }
        return discover(input)
    }
    f.deps.report = async summary => { assert.ok(existsSync(f.work)); f.reports.push(summary) }
    assert.equal((await f.run('nightly')).mode,'simulate'); assert.equal(overlap.status,'locked'); assert.equal(f.sql.length,1)
    f.env.RETENTION_MODE = 'apply'; assert.equal((await f.run('nightly')).receipts[0].ghostVerified,true)
    assert.equal(readdirSync(path.join(f.root,'manifests')).length,2)
    writeFileSync(f.pause,'',{mode:0o600}); assert.equal((await f.run('nightly')).status,'paused'); assert.equal(f.sql.length,2)
})
test('exact gate reason skips before dispatch and cleans up',async t => {
    const f = fixture(t); f.deps.observe = () => ({ok:false,reasons:['recent_batches']})
    const s = await f.run('nightly'); assert.deepEqual(s.skips,{recent_batches:1}); assert.equal(f.calls.length,1); assert.ok(!existsSync(f.work))
})
for (const mode of ['simulate','apply']) test(`only a clean, mode-matched child refusal can skip in ${mode}`,async t => {
    const apply = mode === 'apply', phase = apply ? 'reservation' : 'preflight'
    const proof = {phase,parent:0,elapsedMs:1,code:'UNKNOWN'}, preflight = {...proof,phase:'preflight'}
    const reserved = json({state:'campaign_reserved',diagnostic:proof}), bare = json({state:'campaign_reserved'})
    const readFailure = json({state:'reservation_read_failed',diagnostic:{...preflight,code:'ER_SOCKET_TIMEOUT'}})
    const failed = (stderr, stdout = '', extra = {}) => ({status:1,stdout,stderr,...extra})
    for (const [result,reason,skip] of [
        [failed(json({state:'preflight_failed: Ghost parity',diagnostic:preflight})),'ghost_parity',true],
        [failed(json({state:'campaign_budget_exceeded',diagnostic:preflight})),apply ? 'campaign_budget_exceeded' : 'execution_failed',apply],
        [failed(json({state:'preflight_failed: Ghost parity'})),'execution_failed'],
        [failed(json({state:'campaign_budget_exceeded'})),'execution_failed'],
        [failed(bare),'execution_failed'], [failed('',bare),'execution_failed'], [failed('',reserved),'execution_failed'],
        [failed(reserved,bare),'execution_failed'], [failed(readFailure,reserved),'execution_failed'], [failed(reserved,readFailure),'execution_failed'],
        [failed(json({state:'campaign_reserved',diagnostic:{...proof,phase:apply ? 'preflight' : 'reservation'}})),'execution_failed'],
        [failed(json({state:'campaign_reserved',diagnostic:{...proof,phase:'delete',parent:1}})),'execution_failed'],
        [failed(json({state:'campaign_reserved',diagnostic:{...proof,parent:1}})),'execution_failed'],
        [failed(json({state:'campaign_reserved',diagnostic:{...proof,code:'1213'}})),'execution_failed'],
        [failed(json({state:'campaign_reserved',diagnostic:proof,lockReleaseFailed:true})),'execution_failed'],
        [failed(reserved,'',{signal:'SIGTERM'}),'execution_failed'], [failed(reserved,'',{error:Error('private diagnostic')}),'execution_failed'],
        [failed('private diagnostic\n'+reserved),'execution_failed'], [failed(reserved+reserved),'execution_failed'],
        [failed(readFailure),'reservation_read_failed'], [failed(json({state:'reservation_write_failed'})),'reservation_write_failed'],
        [failed(json({state:'commit_unknown'})),'commit_unknown'],
        [failed('',json({state:'committed_proxy_verified_ghost_pending',counts,ghostSnapshotSha256:'f'.repeat(64),ghostStateSha256:'e'.repeat(64)}),{status:0}),'invalid_receipt'],
    ]) {
        const f = fixture(t,counts,[campaign,'c'.repeat(64)]); f.env.RETENTION_MODE = mode
        const spawn = f.deps.spawn, children = []
        f.deps.spawn = (exe,args,opts) => { if (exe === process.execPath) return spawn(exe,args,opts); children.push(args[2]); return result }
        const s = await f.run('nightly'); assert.doesNotMatch(JSON.stringify(s),/private diagnostic/)
        assert.deepEqual(children,skip ? [campaign,'c'.repeat(64)] : [campaign]); assert.deepEqual(s.receipts,[]); assert.equal(s.succeeded,0)
        assert.equal(s.status,skip ? 'completed' : 'halted'); assert.equal(s.reason,skip ? null : reason); assert.deepEqual(s.skips,skip ? {[reason]:2} : {})
        assert.deepEqual(s.diagnostic,reason === 'reservation_read_failed' ? {...preflight,code:'ER_SOCKET_TIMEOUT'} : undefined)
        const mustPause = (apply && !skip) || reason === 'reservation_read_failed'
        assert.equal(existsSync(f.pause),mustPause); assert.deepEqual(f.reports,[s]); assert.ok(!existsSync(f.work))
        if (mustPause) { assert.equal((await f.run('nightly')).status,'paused'); assert.deepEqual(children,[campaign]) }
    }
})
for (const mode of ['simulate','apply']) test(`clean reservation in ${mode} skips only that campaign under RUNNING/BATCH`,async t => {
    const later = 'c'.repeat(64), f = fixture(t,counts,[campaign,later]); f.env.RETENTION_MODE = mode
    const apply = mode === 'apply', spawn = f.deps.spawn, children = [], snapshots = []
    f.deps.spawn = (exe,args,opts) => {
        assert.ok(existsSync(path.join(f.work,'BATCH')) && !existsSync(f.pause))
        if (exe === process.execPath) snapshots.push(args[1])
        else {
            children.push(args[2]); assert.equal(args.includes('--apply'),apply)
            if (args[2] === campaign) return {status:1,stdout:'',stderr:json({state:'campaign_reserved',
                diagnostic:{phase:apply ? 'reservation' : 'preflight',parent:0,elapsedMs:1,code:'UNKNOWN'}})}
        }
        return spawn(exe,args,opts)
    }
    f.deps.report = summary => { assert.deepEqual(readdirSync(f.work),['BATCH']); f.reports.push(summary) }
    const s = await f.run('nightly')
    assert.deepEqual(children,[campaign,later]); assert.deepEqual(snapshots,apply ? [campaign,later,later] : [campaign,later])
    assert.deepEqual([s.status,s.reason,s.stoppedCampaignSha256,s.eligible,s.attempted,s.skipped,s.succeeded],['completed',null,null,2,2,1,1])
    assert.deepEqual(s.skips,{campaign_reserved:1}); assert.deepEqual(s.counts,counts)
    assert.deepEqual(s.receipts.map(r => [r.campaignSha256,r.state,r.ghostVerified]),[[later,apply ? 'committed_proxy_verified_ghost_pending' : 'preflight_ok',apply]])
    assert.deepEqual(f.reports,[s]); assert.ok(!existsSync(f.work) && !existsSync(f.pause))
})
test('success receipt with a conflicting reservation on stderr is neither a success nor a skip',async t => {
    const f = fixture(t); f.env.RETENTION_MODE = 'apply'; const spawn = f.deps.spawn
    f.deps.spawn = (exe,...args) => { const result = spawn(exe,...args); if (exe !== process.execPath) result.stderr = json({state:'campaign_reserved'}); return result }
    const s = await f.run('nightly'); assert.equal(s.reason,'invalid_receipt'); assert.deepEqual([s.succeeded,s.skipped,s.receipts],[0,0,[]]); assert.ok(existsSync(f.pause))
})
test('only an exact child diagnostic survives a halt, never an id, SQL, or ambiguous pre-DML skip',async t => {
    const diagnostic = {phase:'delete',parent:1,elapsedMs:32_005,code:'P2028'}
    for (const [envelope, valid] of [
        [{state:'delete_failed',diagnostic},true],
        [{state:'delete_failed',diagnostic:{...diagnostic,parent:2}},false], // outside this campaign
        [{state:'delete_failed',diagnostic:{...diagnostic,sql:'private diagnostic'}},false],
        [{state:'delete_failed',diagnostic,driver:'private diagnostic'},false],
        [{state:'campaign_budget_exceeded',diagnostic},false], // post-DML phase contradicts state
    ]) {
        const f = fixture(t); f.env.RETENTION_MODE = 'apply'; const spawn = f.deps.spawn
        f.deps.spawn = (exe,...args) => exe === process.execPath ? spawn(exe,...args) : {status:1,stdout:'',stderr:json(envelope)}
        const s = await f.run('nightly'); assert.equal(s.status,'halted'); assert.ok(existsSync(f.pause)); assert.deepEqual(s.receipts,[])
        assert.equal(s.reason,valid ? 'delete_failed' : 'execution_failed'); assert.deepEqual(s.diagnostic,valid ? diagnostic : undefined)
        assert.deepEqual(f.reports,[s]); assert.doesNotMatch(JSON.stringify(s),/private diagnostic/)
    }
})
test('discovery and gate time consume the worker deadline; prepared file is gone before report',async t => {
    let now = 0
    t.mock.method(performance,'now',() => now)
    for (const overrunAt of ['discovery','gate']) {
        now = 0
        const f = fixture(t), discover = f.deps.discover
        f.deps.discover = async input => { const result = await discover(input); if (overrunAt === 'discovery') now = 3_000_000; return result }
        f.deps.observe = () => { now = 3_000_000; return {ok:true} }
        f.deps.report = () => assert.deepEqual(readdirSync(f.work),['BATCH'])
        const s = await f.run('nightly'); assert.deepEqual(s.skips,{worker_budget_exceeded:1}); assert.equal(s.succeeded,0)
        assert.equal(f.calls.length,overrunAt === 'discovery' ? 0 : 1); assert.ok(!existsSync(f.pause))
    }
})
test('independent post-check rejects identity, total and recipient-state drift; pending receipt survives',async t => {
    for (const drift of ['identity','totals','state']) {
        const f = fixture(t); f.env.RETENTION_MODE = 'apply'; const spawn = f.deps.spawn
        f.deps.spawn = (exe,args,opts) => {
            const result = spawn(exe,args,opts)
            if (exe === process.execPath && f.snapshots.length === 2) {
                const snap = JSON.parse(readFileSync(args[2]))
                if (drift === 'identity') snap.serverUuid = '22345678-1234-1234-1234-123456789abc'
                if (drift === 'totals') snap.totals.opened++
                if (drift === 'state') snap.recipients[0].digest = 'c'.repeat(64)
                writeFileSync(args[2],json(snap)); return ok({state:'snapshot_written',totals:snap.totals,ghostStateSha256:ghostStateSha256(snap,snap)})
            }
            return result
        }
        const s = await f.run('nightly'); assert.equal(s.reason,'ghost_readback_failed'); assert.equal(s.succeeded,0)
        assert.equal(s.receipts[0].state,'committed_proxy_verified_ghost_pending'); assert.equal(s.receipts[0].ghostVerified,false); assert.ok(existsSync(f.pause))
    }
})
test('failed simulation report keeps the receipt without latching or resending; foreign file never unlinked',async t => {
    const f = fixture(t); let n = 0; f.deps.report = () => { ++n; throw new Error('sensitive network details') }
    await assert.rejects(f.run('nightly'),e => e.message === 'report_failed' && e.summary.receipts[0].state === 'preflight_ok'); assert.equal(n,1); assert.ok(!existsSync(f.pause)); assert.ok(!existsSync(f.work))
    const g = fixture(t); let foreign
    g.deps.spawn = (_exe,args) => { foreign = args[2]; writeFileSync(foreign,'unknown owner'); return {status:1,stdout:'',stderr:'unsafe_destination'} }
    await assert.rejects(g.run('nightly')); assert.equal(readFileSync(foreign,'utf8'),'unknown owner'); assert.ok(existsSync(g.work))
})
