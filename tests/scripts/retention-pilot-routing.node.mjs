import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { runRoutine } from '../../scripts/retention-routine.mjs'
import { runPilotBatch } from '../../scripts/retention-batch.mjs'
import { checkPilotReport, dispatchPilot, pilotTopicSummary } from '../../scripts/retention-pilot-dispatch.mjs'
import { freshPilotGate, ghostSource, workerControl } from '../../scripts/retention-pilot-live.mjs'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
const partial = {mode:'pilot',status:'partial',state:'partial_verified',reason:'row_budget',parts:100,rows:10000,
    partP95Ms:17,partMaxMs:20,closeMs:null,waits:0,backlogStart:24000,backlogEnd:14000,backlogNet:10000,
    pauseVerified:false,prefixReconciled:false,quarantineWriter:false}
const closed = {...partial,reason:'ok',state:'closed',status:'completed',closeMs:1}
const good = obj => ({status:0,signal:null,stdout:JSON.stringify(obj)+'\n',stderr:''})
const envPins = {NUCLEO_SITE_ID:'fixture',NUCLEO_PROXY_DATABASE_NAME:'p',NUCLEO_PROXY_SERVER_UUID:'11111111-1111-1111-1111-111111111111',
    NUCLEO_GHOST_DATABASE_NAME:'g',NUCLEO_GHOST_SERVER_UUID:'22222222-2222-2222-2222-222222222222'}
function fixture(t) {
    const root = mkdtempSync(join(tmpdir(),'pilot-routing-')); t.after(() => rmSync(root,{recursive:true,force:true}))
    const env = {...envPins, RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply',RETENTION_LIMIT:'1'}
    let wall = Date.UTC(2025,0,1,1), mono = 0
    const reports = [], deps = {root,utcNow:() => wall,now:() => mono,report:async s => reports.push(s)}
    for (const k of ['discover','ghostTotals','openPool','observe','spawn']) deps[k] = () => assert.fail('legacy lane reached')
    return {root,env,reports,deps,work:join(root,'RUNNING'),batch:join(root,'RUNNING','BATCH'),pause:join(root,'PAUSE'),
        run:() => runRoutine(['nightly'],env,deps),nextNight:() => {wall+=86400000},now:v => {mono=v},wall:v => {wall=v}}
}
test('pilot must be exactly opt-in + nightly + explicit apply/one, else rejected before files/credentials',async t => {
    const f = fixture(t)
    for (const [args,opts] of [[['apply','saved.json'],{}],[['discover','saved.json'],{}],[['simulate','saved.json'],{}],
        ...['', 'yes', '01','1\n','false',1].map(flag => [['nightly'],{RETENTION_LARGE_PILOT:flag}]),
        ...[undefined,'2','01','10'].map(limit => [['nightly'],{RETENTION_LIMIT:limit}]),
        ...[undefined,'simulate'].map(mode => [['nightly'],{RETENTION_MODE:mode}])]) {
        await assert.rejects(runRoutine(args,{...f.env,...opts},f.deps),/invalid_configuration/)
        assert.deepEqual(readdirSync(f.root),[]); assert.deepEqual(f.reports,[])
    }
})
test('one private fsynced claim spans in-flight, reporting, same-night restart and next-night resume',async t => {
    const f = fixture(t); let calls=0, signal, release
    const ready = new Promise(r=>{signal=r}), block = new Promise(r=>{release=r})
    f.deps.pilotWorker = async ctx => {
        const claim = join(f.root,'PILOT-NIGHT-'+ctx.day), st = lstatSync(claim)
        assert.equal(st.mode & 0o777,0o600); assert.equal(st.ino,fstatSync(ctx.claimFd).ino)
        assert.equal(lstatSync(f.batch).ino,fstatSync(ctx.batchFd).ino); assert.equal(await ctx.control.isPaused(),false)
        assert(ctx.deadlineMs <= ctx.nowMs()+900000); ++calls
        if (calls === 1) {signal(); await block; return partial} return closed
    }
    f.deps.report = async s => { if (s.status !== 'locked') assert(existsSync(f.batch)); f.reports.push(s) }
    const first=f.run(); await ready; assert.equal((await f.run()).status,'locked'); release()
    const one=await first; assert.deepEqual(one.pilot,partial); assert.equal(one.status,'partial'); assert.equal(one.succeeded,0)
    assert.deepEqual(readdirSync(f.root),['PILOT-NIGHT-2025-01-01']); assert.equal((await f.run()).reason,'pilot_night_claimed')
    f.nextNight(); assert.equal((await f.run()).succeeded,1); assert.equal(calls,2); assert.equal(f.reports.length,4)
})
test('process death leaves both locks; separate process still refuses after offline lock reconciliation',t => {
    const f=fixture(t), entry=fileURLToPath(new URL('./fixtures/retention-pilot-restart.mjs',import.meta.url))
    const run = scenario => spawnSync(process.execPath,[entry,f.root,scenario],{encoding:'utf8',env:{PATH:'/usr/bin:/bin'}})
    assert.equal(run('crash').status,83); assert(existsSync(f.batch)); assert.equal(JSON.parse(run('probe').stdout).status,'locked')
    rmdirSync(f.batch); rmdirSync(f.work) // exclusively synthetic, crashed owner is gone
    assert.equal(JSON.parse(run('probe').stdout).reason,'pilot_night_claimed'); assert(!existsSync(f.pause))
})
test('PAUSE and nested BATCH contention precede claim/dispatch; spent clock or imminent midnight refuses',async t => {
    const f=fixture(t); let calls=0; f.deps.pilotWorker=()=>{calls++;return partial}
    writeFileSync(f.pause,''); assert.equal((await f.run()).status,'paused'); rmSync(f.pause)
    mkdirSync(f.work,{mode:0o700}); mkdirSync(f.batch,{mode:0o700})
    assert.equal((await runPilotBatch({root:f.root,execute:f.deps.pilotWorker,report:async()=>{}})).status,'locked')
    rmdirSync(f.batch); rmdirSync(f.work); f.now(3000000)
    assert.equal((await f.run()).reason,'worker_budget_exceeded'); f.now(0); f.wall(Date.UTC(2025,0,2)-1000)
    assert.equal((await f.run()).reason,'worker_budget_exceeded'); assert.deepEqual(readdirSync(f.root),[]); assert.equal(calls,0)
})
test('malformed/uncertain result latches without leak; failed report is not retried and preserves original evidence',async t => {
    for (const ret of [{...partial,secret:'DONOTPRINT'},null]) {
        const f=fixture(t); f.deps.pilotWorker=()=>ret
        const s=await f.run(); assert.equal(s.reason,'pilot_execution_failed'); assert.equal(s.partP95Ms,null); assert.equal(s.closeMs,null)
        assert(!JSON.stringify(s).includes('DONOTPRINT')); assert(existsSync(f.pause)); assert.equal(f.reports.length,1)
    }
    const f=fixture(t); f.deps.pilotWorker=()=>closed; let calls=0
    f.deps.report=()=>{++calls; assert(existsSync(f.work)&&existsSync(f.batch));throw Error('DONOTPRINT')}
    await assert.rejects(f.run(),e=> e.message==='report_failed' && e.summary.pilot.state==='closed'); assert.equal(calls,1); assert(existsSync(f.pause))
})
test('fixed live protocol: constrained env/fds/clock; no stdout+stderr ambiguity; strict service projection',()=>{
    const ctx={env:{...envPins,PATH:'/untrusted',NODE_OPTIONS:'--import evil',NUCLEO_PROXY_DATABASE_URL:'untrusted',RETENTION_LARGE_PILOT:'1'},
        day:'2025-01-01',claimFd:20,batchFd:21,nowMs:()=>1000,deadlineMs:5000}
    const read=dispatchPilot(ctx,(exe,args,opts)=>{
        assert.equal(exe,'/opt/nucleo-retention/bin/node'); assert(args.includes('--experimental-transform-types'))
        assert.match(args.at(-3),/retention-large-pilot-worker\.ts$/);assert.equal(args.at(-2),ctx.day)
        assert(Math.abs(Number(args.at(-1))-Number(process.hrtime.bigint()/1000000n)-4000)<1000)
        assert(!Object.hasOwn(opts.env,'NODE_OPTIONS')&&!Object.hasOwn(opts.env,'NUCLEO_PROXY_DATABASE_URL'));assert.equal(opts.env.PATH,'/usr/bin:/bin')
        assert.deepEqual(opts.stdio,['ignore','pipe','pipe',20,21]);assert.equal(opts.shell,false);return good(partial)
    });assert.deepEqual(read,partial)
    for(const result of [{...good(partial),signal:'SIGTERM'},{...good(partial),stderr:'error'},good({...closed,reason:'commit_unknown'}),
        good({...partial,parts:1}),good({...partial,private:'forbidden'}),{...good(partial),stdout:JSON.stringify(partial)}]) {
        assert.throws(()=>dispatchPilot(ctx,()=>result))
    }
    assert.throws(()=>checkPilotReport({...closed,closeMs:-1}))
    assert.throws(()=>checkPilotReport({...partial,state:'suspended',status:'halted'}))
    const duplicate = {mode:'pilot',status:'halted',reason:'pilot_night_claimed',attempted:0,succeeded:0}
    assert.deepEqual(pilotTopicSummary({...duplicate,private:'forbidden'}),duplicate)
    assert.throws(()=>pilotTopicSummary({...duplicate,attempted:1}))
})
test('real Node TypeScript worker rejects a bare invocation without touching any state',()=>{
    const loader=fileURLToPath(new URL('../../scripts/retention-pilot-typescript.mjs',import.meta.url))
    const entry=fileURLToPath(new URL('../../scripts/retention-large-pilot-worker.ts',import.meta.url))
    const out=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
        '--experimental-transform-types','--import',loader,entry],{cwd:'/',env:{PATH:'/usr/bin:/bin'},encoding:'utf8'})
    assert.equal(out.status,1);assert.equal(out.stdout,'');assert.equal(out.stderr,'{"state":"pilot_worker_failed"}\n')
})
test('foreign cleanup artifact halts before report, latches PAUSE, preserves the receipt and both locks',async t=>{
    const f=fixture(t),foreign=join(f.batch,'foreign'); f.deps.pilotWorker=()=>{writeFileSync(foreign,'do-not-delete',{mode:0o600});return partial}
    const s=await f.run();assert.equal(s.status,'halted');assert.equal(s.succeeded,0);assert.deepEqual(s.pilot,partial);assert.equal(s.reason,'pilot_execution_failed')
    assert.equal(f.reports.length,1);assert(existsSync(foreign)&&existsSync(f.pause)&&existsSync(f.batch)&&existsSync(f.work))
    assert.equal((await f.run()).status,'locked')
})
test('real operational gate adapter uses the concrete pool and a new approved telemetry sample after every observation',async()=>{
    const pool={},env={},approval={proxy:{siteId:'site'}},root='fixture',calls=[];let paused=false,op={ok:true},metric={ok:true,reason:'ok',waits:0,backlog:33}
    const gate=freshPilotGate({pool,env,approval,root,control:{isPaused:async()=>paused},
        observe:async(p,s,opts)=>{assert.equal(p,pool);assert.equal(s,'site');assert.equal(opts.env,env);calls.push('op');return op},
        telemetry:({root:r,approval:a})=>{assert.equal(r,root);assert.equal(a,approval);calls.push('metric');return metric}})
    assert.deepEqual(await gate(),metric);op={ok:false,reasons:['recent_batches']};assert.equal((await gate()).reason,'ingestion')
    op={ok:false,reasons:['newsletter_nonempty']};assert.equal((await gate()).reason,'queue');metric={ok:false,reason:'latency',waits:0,backlog:39};assert.deepEqual(await gate(),metric)
    paused=true;assert.equal((await gate()).reason,'paused');assert.deepEqual(calls,Array(4).fill(['op','metric']).flat())
})
test('fresh Ghost files have pinned identity and are removed between collections and on failure; foreign replacements never removed',async t=>{
    const f=fixture(t);mkdirSync(f.work,{mode:0o700});mkdirSync(f.batch,{mode:0o700});let bad=false
    const pins={campaignSha256:'c'.repeat(64),databaseName:'g',serverUuid:envPins.NUCLEO_GHOST_SERVER_UUID,expected:{recipients:1,delivered:1,failed:0,opened:0}}
    const g=ghostSource(f.root,pins,(exe,args,opts)=>{
        assert.equal(exe,'/opt/nucleo-retention/bin/node');assert.equal(args[1],pins.campaignSha256);assert.deepEqual(opts.env,{PATH:'/usr/bin:/bin',LANG:'C'})
        const snap={version:1,campaignSha256:pins.campaignSha256,readAtUtc:new Date().toISOString(),databaseName:'g',serverUuid:bad?'foreign':pins.serverUuid,
            totals:pins.expected,recipients:[{digest:'a'.repeat(64),deliveredAt:'2020-01-01T00:00:00.000Z',failedAt:null,openedAt:null}]}
        writeFileSync(args[2],JSON.stringify(snap)+'\n',{flag:'wx',mode:0o600});return good({state:'snapshot_written',totals:snap.totals,ghostStateSha256:ghostStateSha256(pins,snap)})
    })
    const a=await g.collect(),b=await g.collect();assert(!existsSync(a)&&existsSync(b));assert.notEqual(a,b);g.cleanup();assert.deepEqual(readdirSync(f.batch),[])
    bad=true;await assert.rejects(g.collect());assert.deepEqual(readdirSync(f.batch),[]);bad=false;const c=await g.collect();renameSync(c,c+'.old');writeFileSync(c,'foreign');assert.throws(()=>g.cleanup());assert(existsSync(c))
})
test('child refuses a replaced control inode before mutation',async t=>{
    const f=fixture(t);f.deps.pilotWorker=async ctx=>{
        const c=workerControl(f.root,ctx.day,ctx.claimFd,ctx.batchFd),claim=join(f.root,'PILOT-NIGHT-'+ctx.day)
        renameSync(claim,claim+'.old');writeFileSync(claim,'',{mode:0o600});await assert.rejects(c.isPaused());throw Error('replacement')
    };assert.equal((await f.run()).reason,'pilot_execution_failed');assert(existsSync(f.pause))
})
