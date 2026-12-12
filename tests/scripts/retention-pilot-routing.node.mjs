import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { reportParts } from '../../scripts/retention-ops.mjs'
import { emptySmallLane } from './fixtures/retention-small-lane.mjs'
import { runRoutine } from '../../scripts/retention-routine.mjs'
import { runPilotBatch } from '../../scripts/retention-batch.mjs'
import { checkPilotReport, dispatchPilot, pilotTopicSummary } from '../../scripts/retention-pilot-dispatch.mjs'
import { freshPilotGate, ghostSource, pilotWindow, workerControl } from '../../scripts/retention-pilot-live.mjs'
import { pilotReconcileMs, pilotUsefulMs } from '../../service/newsletter-retention-campaign-budget.mjs'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
const partial = {mode:'pilot',status:'partial',state:'partial_verified',reason:'row_budget',parts:100,rows:10000,
    writeDispatched:true,partWriterMaxMs:10,partP95Ms:17,partMaxMs:20,closeMs:null,waits:0,backlogStart:null,backlogEnd:null,backlogNet:null,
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
    Object.assign(deps,emptySmallLane(root,env))
    for (const k of ['ghostTotals','observe','spawn']) deps[k] = () => assert.fail('empty small batch dispatched')
    return {root,env,reports,deps,work:join(root,'RUNNING'),batch:join(root,'RUNNING','BATCH'),pause:join(root,'PAUSE'),
        run:() => runRoutine(['nightly'],env,deps),nextNight:() => {wall+=86400000},now:v => {mono=v},wall:v => {wall=v}}
}
test('flagged manual apply and invalid limits remain rejected before files/credentials',async t => {
    const f = fixture(t)
    for (const [args,opts] of [[['apply','saved.json'],{}], ...['01','101'].map(limit => [['nightly'],{RETENTION_LIMIT:limit}])]) {
        await assert.rejects(runRoutine(args,{...f.env,...opts},f.deps),/invalid_configuration/)
        assert.deepEqual(readdirSync(f.root),['credentials']); assert.deepEqual(f.reports,[])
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
    assert.deepEqual(readdirSync(f.root).sort(),['PILOT-NIGHT-2025-01-01','credentials','manifests']); assert.equal((await f.run()).reason,'pilot_night_claimed')
    f.nextNight(); assert.equal((await f.run()).succeeded,1); assert.equal(calls,2); assert.equal(f.reports.length,7)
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
    assert.equal((await f.run()).reason,'worker_budget_exceeded'); assert.deepEqual(readdirSync(f.root).sort(),['credentials','manifests']); assert.equal(calls,0)
})
test('midnight during small report cannot claim the next UTC date; no worker or PAUSE',async t=>{
    const f=fixture(t); let calls=0; f.deps.pilotWorker=()=>{calls++;return partial}
    f.deps.report=s=>{f.reports.push(s);if(s.mode==='apply')f.nextNight()}
    const result=await f.run();assert.equal(result.reason,'worker_budget_exceeded');assert.equal(result.attempted,0)
    assert.equal(result.small.status,'completed');assert.equal(calls,0);assert(!existsSync(f.pause));assert(!readdirSync(f.root).some(k=>k.startsWith('PILOT-NIGHT')))
})
test('clean worker-proven prewrite refusal spends only the pilot claim even if ACK arrives late',async t=>{
    const f=fixture(t);f.deps.pilotWorker=ctx=>{f.now(ctx.deadlineMs+1);return {...partial,status:'skipped',state:'not_started',reason:'queue',
        parts:0,rows:0,writeDispatched:false,partWriterMaxMs:null,partP95Ms:null,partMaxMs:null,backlogStart:null,backlogEnd:null,backlogNet:null}}
    const result=await f.run();assert.equal(result.status,'skipped');assert.equal(result.attempted,1);assert.equal(result.rows,0)
    const [text]=reportParts(pilotTopicSummary(result)); assert.match(text,/status=skipped state=not_started reason=queue/); assert.match(text,/writeDispatched=false/)
    assert(!existsSync(f.pause));assert.equal((await f.run()).reason,'pilot_night_claimed')
})
test('a late no-write partial or dirty prewrite cleanup retains evidence without creating PAUSE',async t=>{
    const noWrite={...partial,reason:'time_budget',writeDispatched:false,parts:0,rows:0,partWriterMaxMs:null,partP95Ms:null,partMaxMs:null}
    for(const dirty of [false,true]) {
        const f=fixture(t),receipt=dirty?{...noWrite,status:'skipped',state:'not_started',reason:'queue'}:noWrite
        const foreign=join(f.batch,'foreign'); f.deps.pilotWorker=ctx=>{
            if(dirty)writeFileSync(foreign,'unowned');else f.now(ctx.deadlineMs)
            return receipt
        }
        const s=await f.run();assert.deepEqual(s.pilot,receipt);assert.equal(s.status,'halted');assert.equal(s.succeeded,0)
        assert.equal(s.writeDispatched,false);assert.equal(s.pauseVerified,false);assert(!existsSync(f.pause));assert(existsSync(join(f.root,'PILOT-NIGHT-2025-01-01')))
        assert.equal(existsSync(foreign),dirty);assert.equal(existsSync(f.work),dirty);assert.equal(existsSync(f.batch),dirty)
        assert.match(reportParts(pilotTopicSummary(s))[0],/writeDispatched=false/)
    }
    const f=fixture(t);f.deps.pilotWorker=()=>({...noWrite,status:'halted',state:'suspended',reason:'commit_unknown'})
    const s=await f.run();assert.equal(s.writeDispatched,null);assert.equal(s.pilot,undefined);assert(existsSync(f.pause))
})
test('malformed/uncertain result latches without leak; failed report is not retried and preserves original evidence',async t => {
    for (const ret of [{...partial,secret:'DONOTPRINT'},null]) {
        const f=fixture(t); f.deps.pilotWorker=()=>ret
        const s=await f.run(); assert.equal(s.reason,'pilot_execution_failed'); assert.equal(s.partP95Ms,null); assert.equal(s.closeMs,null)
        assert.equal(s.parts,null); assert.equal(s.rows,null); assert.match(reportParts(pilotTopicSummary(s))[0],/reason=receipt_unknown parts=unknown rows=unknown/)
        assert(!JSON.stringify(s).includes('DONOTPRINT')); assert(existsSync(f.pause)); assert.equal(f.reports.length,2)
    }
    const f=fixture(t); f.deps.pilotWorker=()=>closed; let calls=0
    f.deps.report=s=>{if(s.mode!=='pilot')return; ++calls; assert(existsSync(f.work)&&existsSync(f.batch));throw Error('DONOTPRINT')}
    await assert.rejects(f.run(),e=> e.message==='report_failed' && e.summary.pilot.state==='closed'); assert.equal(calls,1); assert(existsSync(f.pause))
})
test('child uses the earliest of its parent deadline, approval expiry and UTC midnight',()=>{
    const day='2025-01-01', end=Date.parse('2025-01-02T00:00:00Z'), start=end-8000
    let wall=start
    for(const [expiresMs,parent,expected] of [[end-6000,10000,3000],[end+6000,11000,9000],[end+6000,5000,5000]]) {
        const w=pilotWindow({day,expiresMs,deadlineMs:parent,nowMs:()=>1000,utcNow:()=>wall})
        assert.equal(w.deadlineMs,expected); assert(w.authorized())
        wall=Math.min(expiresMs,end); assert.equal(w.authorized(),false); wall=start
    }
    assert.throws(()=>pilotWindow({day,expiresMs:start,deadlineMs:9000,nowMs:()=>1000,utcNow:()=>wall}))
})
test('parent reserves a bounded stop tail, latches an uncertain kill, and rejects an overtime receipt',async t=>{
    for (const kind of ['kill','overtime']) {
        const f=fixture(t); let calls=0
        f.deps.pilotWorker=ctx=>dispatchPilot(ctx,(_exe,_args,opts)=>{
            calls++; assert.equal(opts.timeout,ctx.deadlineMs-ctx.nowMs()+pilotReconcileMs)
            assert.equal(ctx.deadlineMs,pilotUsefulMs); assert.equal(opts.killSignal,'SIGKILL'); assert(opts.timeout<=15*60_000)
            if(kind==='kill') return {status:null,signal:'SIGKILL',error:Object.assign(Error(),{code:'ETIMEDOUT'})}
            f.now(ctx.deadlineMs); return good(partial)
        })
        const res=await f.run(); assert.equal(res.status,'halted'); assert.equal(res.succeeded,0); assert(res.pauseVerified)
        if(kind==='overtime') {assert.deepEqual(res.pilot,partial); assert.equal(res.state,'unknown')}
        assert.equal((await f.run()).status,'paused'); assert.equal(calls,1)
    }
})
test('nightly CLI process exits zero for a verified partial only; the same-night refusal exits nonzero', t=>{
    const f=fixture(t), entry=fileURLToPath(new URL('./fixtures/retention-pilot-cli.mjs',import.meta.url))
    const invoke=()=>spawnSync(process.execPath,[entry,f.root],{env:{...f.env},encoding:'utf8'})
    const first=invoke(); assert.equal(first.status,0,first.stderr); assert.equal(JSON.parse(first.stdout).status,'partial')
    const again=invoke(); assert.equal(again.status,1); assert.equal(JSON.parse(again.stdout).reason,'pilot_night_claimed')
})
test('CLI reports invalid including empty as OFF without exposing the configured value',t=>{
    const f=fixture(t), entry=fileURLToPath(new URL('./fixtures/retention-pilot-cli.mjs',import.meta.url))
    for (const flag of ['', 'private-flag-value']) {
        const out=spawnSync(process.execPath,[entry,f.root],{env:{...f.env,RETENTION_LARGE_PILOT:flag},encoding:'utf8'})
        assert.equal(out.status,0); assert.equal(out.stderr,''); const json=JSON.parse(out.stdout)
        assert.equal(json.mode,'apply'); assert.equal(json.status,'completed'); assert.deepEqual(json.warnings,{invalid_large_pilot_flag:1})
        assert(!out.stdout.includes('private-flag-value')); assert(!readdirSync(f.root).some(k=>k.startsWith('PILOT-NIGHT')))
    }
})
test('a proved exec failure is not an ambiguous child exit; neither is retried',async t=>{
    const noExec=spawnSync(join(fixture(t).root,'absent-binary'),[],{encoding:'utf8'});assert.equal(noExec.error.code,'ENOENT')
    const failures = [noExec,{...noExec,pid:123}, {...noExec,error:{code:'ETIMEDOUT'}},
        {pid:123,status:null,signal:'SIGKILL',stdout:'',stderr:''},{...good(closed),stderr:'private'}]
    for (const failure of failures) {
        const f=fixture(t); let calls=0
        f.deps.pilotWorker=ctx=>dispatchPilot(ctx,()=>{++calls;return failure})
        const s=await f.run(), known=failure===noExec
        assert.equal(s.reason,known?'worker_not_launched':'pilot_execution_failed'); assert.equal(s.attempted,known?0:1)
        assert.equal(s.parts,known?0:null);assert.equal(s.rows,known?0:null);assert.equal(s.pilot,undefined)
        assert.equal(existsSync(f.pause),!known);assert.doesNotMatch(reportParts(pilotTopicSummary(s))[0],/private/)
        await f.run(); assert.equal(calls,1)
    }
})

test('a child can persist an effect and die without emitting a receipt',async t=>{
    const f=fixture(t), marker=join(f.root,'synthetic-effect')
    f.deps.pilotWorker=ctx=>dispatchPilot(ctx,()=>spawnSync(process.execPath,['-e',
        `require('node:fs').writeFileSync(process.argv[1],'fixture',{flag:'wx'});process.kill(process.pid,'SIGKILL')`,marker],{encoding:'utf8'}))
    const s=await f.run();assert(existsSync(marker));assert(existsSync(f.pause));assert.equal(s.attempted,1)
    assert.equal(s.parts,null);assert.equal(s.rows,null);assert.equal(s.pilot,undefined)
    assert.match(reportParts(pilotTopicSummary(s))[0],/parts=unknown rows=unknown/)
})

test('cleanup exception after report retains exact closure and cannot verify PAUSE or resend',async t=>{
    const f=fixture(t);f.deps.pilotWorker=()=>closed;let calls=0
    f.deps.report=s=>{if(s.mode!=='pilot')return;calls++;renameSync(f.batch,f.batch+'.moved')} // original path gone before final release
    await assert.rejects(f.run(),e=>{
        assert.equal(e.message,'unsafe_state');assert.deepEqual(e.summary.pilot,closed);assert.equal(e.summary.rows,closed.rows)
        assert.equal(e.summary.pauseVerified,false);assert.equal(e.summary.succeeded,0);assert.equal(e.summary.status,'halted');return true
    });assert.equal(calls,1);assert(existsSync(f.work))
})

test('uncertain counts require a fully unknown halted receipt in the protocol and topic',()=>{
    const missing={...partial,status:'halted',state:'unknown',reason:'receipt_unknown',writeDispatched:null,partWriterMaxMs:null,parts:null,rows:null,
        partP95Ms:null,partMaxMs:null,waits:null,backlogStart:null,backlogEnd:null,backlogNet:null}
    assert.deepEqual(pilotTopicSummary({...missing,secret:'DONOTPRINT',pilot:{secret:'DONOTPRINT'}}),missing)
    assert.deepEqual(checkPilotReport(missing),missing); assert.match(reportParts(missing)[0],/parts=unknown rows=unknown/)
    for (const changes of [{state:'closed'},{reason:'latency'},{status:'partial'},{parts:0},{rows:0},{waits:0},
        {partMaxMs:1},{backlogStart:1},{backlogNet:0},{prefixReconciled:true},{quarantineWriter:true},
        {...closed,parts:null,rows:null},{...partial,parts:null,rows:null}]) {
        assert.throws(()=>checkPilotReport({...missing,...changes})); assert.throws(()=>reportParts({...missing,...changes}))
    }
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
    for (const reason of ['approval_invalid','plan_suspended','ghost_mismatch','sealed_residual_drift']) {
        const refusal={...partial,status:'skipped',state:'not_started',reason,parts:0,rows:0,writeDispatched:false,partWriterMaxMs:null,partP95Ms:null,partMaxMs:null}
        const receipt=dispatchPilot(ctx,()=>good(refusal))
        assert.match(reportParts(pilotTopicSummary(receipt))[0],new RegExp(`reason=${reason} parts=0 rows=0 `))
        for (const extra of [{rows:1},{writeDispatched:true},{reason:'SQL private'},{rawError:'private'}])
            assert.throws(()=>dispatchPilot(ctx,()=>good({...refusal,...extra})))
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
test('real child exit, inherited claim and canonical invalid-approval receipt reach the routine report',async t=>{
    const f=fixture(t)
    // Only the test loader can relocate the hardcoded worker state root. The
    // real evidence reader refuses that root before opening any protected files.
    const entry=new URL('../../scripts/retention-large-pilot-worker.ts',import.meta.url).href
    const preload='data:text/javascript,'+encodeURIComponent(`import {registerHooks} from 'node:module';
        globalThis.Date=class extends Date { constructor(...args){ super(...(args.length?args:[Date.UTC(2025,0,1,1)])) } static now(){return Date.UTC(2025,0,1,1)} };
        registerHooks({resolve(s,c,next){if (s==='mariadb'||s==='@prisma/adapter-mariadb') throw Error('offline only');return next(s,c)},
            load(url,ctx,next){const out=next(url,ctx);if(url!==${JSON.stringify(entry)}) return out;
                const key="const ROOT = '/var/lib/nucleo-retention'";const source=String(out.source);
                if(!source.includes(key)) throw Error('fixture root binding failed');
                return {...out,source:source.replace(key,${JSON.stringify('const ROOT = '+JSON.stringify(f.root))})}}})`)
    let launches=0
    f.deps.pilotWorker=ctx=>dispatchPilot({...ctx,env:{...ctx.env,CREDENTIALS_DIRECTORY:'/run/credentials/nucleo-retention-worker@'+'a'.repeat(32)+'-nightly.service'}},(_exe,args,opts)=>{
        launches++; return spawnSync(process.execPath,['--import',preload,...args],opts)
    })
    const result=await f.run()
    assert.equal(result.status,'skipped'); assert.equal(result.reason,'approval_invalid'); assert.equal(result.attempted,1)
    assert.deepEqual([result.parts,result.rows,result.writeDispatched,result.pauseVerified],[0,0,false,false]); assert(!existsSync(f.pause))
    assert.deepEqual(f.reports.at(-1),Object.fromEntries(Object.entries(result).filter(([k])=>k!=='small')))
    assert.match(reportParts(pilotTopicSummary(result))[0],/reason=approval_invalid parts=0 rows=0 /)
    const claim=join(f.root,'PILOT-NIGHT-2025-01-01')
    assert.equal(lstatSync(claim).ino,lstatSync(claim+'.started').ino)
    assert.equal((await f.run()).reason,'pilot_night_claimed'); assert.equal(launches,1)
})
test('foreign cleanup artifact halts before report, latches PAUSE, preserves the receipt and both locks',async t=>{
    const f=fixture(t),foreign=join(f.batch,'foreign'); f.deps.pilotWorker=()=>{writeFileSync(foreign,'do-not-delete',{mode:0o600});return partial}
    const s=await f.run();assert.equal(s.status,'halted');assert.equal(s.succeeded,0);assert.deepEqual(s.pilot,partial);assert.equal(s.reason,'pilot_execution_failed')
    assert.match(reportParts(pilotTopicSummary(s))[0],/reason=executor parts=100 rows=10000/)
    assert.equal(f.reports.length,2);assert(existsSync(foreign)&&existsSync(f.pause)&&existsSync(f.batch)&&existsSync(f.work))
    assert.equal((await f.run()).status,'locked')
})
test('live gate binds private approval before and after fresh observation; no SQL after revocation or pause',async()=>{
    const approval={},root='fixture',calls=[];let paused=false,valid=true
    const gate=freshPilotGate({approval,root,control:{isPaused:async()=>paused},
        observe:async()=>{calls.push('measure');return {ok:true,reason:'ok',waits:0}},
        recheck:({root:r,approval:a})=>{assert.equal(r,root);assert.equal(a,approval);calls.push('approval');return valid}})
    assert.deepEqual(await gate(),{ok:true,reason:'ok',waits:0});valid=false;assert.equal((await gate()).reason,'approval_invalid')
    paused=true;assert.equal((await gate()).reason,'paused');assert.deepEqual(calls,['approval','measure','approval','approval'])
    let n=0
    const expired=freshPilotGate({approval,root,control:{isPaused:async()=>false},recheck:()=>++n===1,observe:async()=>({ok:true,reason:'ok',waits:0})})
    assert.deepEqual(await expired(),{ok:false,reason:'approval_invalid',waits:null})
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