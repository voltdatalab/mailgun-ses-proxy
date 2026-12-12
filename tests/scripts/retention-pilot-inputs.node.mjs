// Synthetic private evidence only. Real descriptor-relative filesystem operations
// under a disposable root; simulate UID metadata, clocks, installed Node and root
// namespace via a test-only loader. No production ESM test hooks/exports.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'

const input = new URL('../../scripts/retention-pilot-inputs.mjs?fixture',import.meta.url).href
const ops = new URL('../../scripts/retention-ops.mjs?fixture',import.meta.url).href
const hook = registerHooks({load(url,context,next) {
    const result = next(url,context)
    if (url !== input) return result
    const src = String(result.source).replace("import * as fs from 'node:fs'",'const fs = globalThis.fixtureFS')
        .replace("import { setTimeout as sleep } from 'node:timers/promises'",'const sleep = n => globalThis.fixture.sleep(n)')
        .replace('fileURLToPath(import.meta.url)','globalThis.fixture.modulePath').replace('process.geteuid()','globalThis.fixture.worker')
        .replace('process.version','globalThis.fixture.nodeVersion').replaceAll('Date.now()','globalThis.fixture.now').replaceAll('performance.now()','globalThis.fixture.mono')
    return {...result,source:src}
}})
const H = x => createHash('sha256').update(x).digest('hex'), wire = o => JSON.stringify(o)+'\n'
const commit = 'a'.repeat(40), root = '/var/lib/nucleo-retention', dir = `/opt/nucleo-retention/releases/${commit}`
const etc = '/etc/nucleo-retention/pilot', sampleDir = '/var/lib/nucleo-retention-observer/pilot', sample = sampleDir+'/samples.json'
const obs = 4321, start = 1_800_000_000_000, zeros = () => ({waits:0,errno1205:0,errno1213:0})
const q = () => ({n:200,p95Ms:17,p99Ms:30})
const unknown = {ok:false,reason:'telemetry',waits:null,backlog:null}
let fixture
const ns = p => join(fixture.temp,p)
// Only reroot the first open('/'); the rest MUST be real O_NOFOLLOW opens
// relative to verified directory descriptors, not path lookups via this mapper.
globalThis.fixtureFS = {...fs,
    openSync(p,...args) { assert(p === '/' || p.startsWith('/proc/self/fd/')); return fs.openSync(p === '/' ? ns('/') : p,...args) },
    fstatSync(fd,options) {
        const st = fs.fstatSync(fd,options), real = fs.readlinkSync('/proc/self/fd/'+fd)
        const name = '/'+relative(fixture.temp,real), owner = fixture.owners[name] ?? 0
        st.uid = options?.bigint ? BigInt(owner) : owner; return st
    },
    readlinkSync(p) { return fs.readlinkSync(ns(p)) },
    lstatSync(p,options) { if (p.startsWith('/proc/self/fd/')) return fs.lstatSync(p,options)
        const st = fs.lstatSync(ns(p),options); st.uid=fixture.owners[p] ?? 0; return st },
    realpathSync(p) { return p === '/proc/self/exe' ? fixture.exe : '/'+relative(fixture.temp,fs.realpathSync(ns(p))) },
    readSync(...args) { const result = fs.readSync(...args); fixture.afterRead?.(fs.readlinkSync('/proc/self/fd/'+args[0])); return result },
}
const {loadPilotApproval,readPilotTelemetry} = await import(input), {reportParts} = await import(ops)
hook.deregister()
function setup(t) {
    const temp = fs.mkdtempSync(join(tmpdir(),'retention-evidence-test-'))
    // fs.rm on 0555 dirs would require owner-write to remove children: only
    // make fixture leaves immutable; ancestral directory permissions remain real.
    t.after(() => fs.rmSync(temp,{recursive:true,force:true}))
    const f = globalThis.fixture = fixture = {temp,owners:{[sampleDir]:obs,[sample]:obs},worker:2345,now:start+1000,mono:1000,
        modulePath:dir+'/scripts/retention-pilot-inputs.mjs',exe:dir+'/runtime/node',nodeVersion:'v22.23.2',
        sleep(n) { this.now+=n; this.mono+=n; this.onTick?.() }}
    for (const p of [dir+'/scripts',dir+'/runtime',etc,sampleDir]) fs.mkdirSync(ns(p),{recursive:true,mode:0o750})
    fs.symlinkSync('releases/'+commit,ns('/opt/nucleo-retention/release')); fs.symlinkSync('release/runtime',ns('/opt/nucleo-retention/bin'))
    f.put = (p,bytes,mode = 0o440) => {
        const file = ns(p); fs.writeFileSync(file+'.new',bytes,{flag:'wx',mode}); fs.chmodSync(file+'.new',mode); fs.renameSync(file+'.new',file)
    }
    f.put(f.modulePath,'// fixture\n',0o444); f.put(f.exe,'fixture node inode',0o555); f.put(dir+'/SOURCE_COMMIT',commit+'\n',0o444)
    const proxy = {siteId:'fixture',databaseName:'proxy_db',serverUuid:'10000000-0000-0000-0000-000000000001'}, ghost = {databaseName:'ghost_db',serverUuid:'20000000-0000-0000-0000-000000000002'}
    const env = {INVOCATION_ID:randomBytes(16).toString('hex'),NUCLEO_SITE_ID:proxy.siteId,NUCLEO_PROXY_DATABASE_NAME:proxy.databaseName,NUCLEO_PROXY_SERVER_UUID:proxy.serverUuid,
        NUCLEO_GHOST_DATABASE_NAME:ghost.databaseName,NUCLEO_GHOST_SERVER_UUID:ghost.serverUuid,RETENTION_PLAN_SHA256:H('untrusted')}
    const scope = {proxy,ghost,planSha256:H('plan'),manifestSha256:H('manifest'),campaignSha256:H('campaign'),counts:{B:1,M:2000,E:2,N:13000},ghostTotals:{recipients:2002,delivered:2000,failed:2,opened:403}}
    const scopeSha256 = H(JSON.stringify(scope)), backupSha256 = H('ciphertext'), sourceId = 'latency-and-lock-stream-v1', backlogSourceId = 'residual-gauge-v1'
    f.put(dir+'/package.json',wire({version:'1.0.0'}),0o444)
    const build = {version:1,acceptance:'reviewed-and-accepted',sourceCommit:commit,artifactSha256:H('bundle'),acceptanceSha256:H('accepted build'),applicationVersion:'1.0.0',nodeVersion:f.nodeVersion,bunVersion:'1.3.6',executorVersion:'newsletter-retention/large-plan/header/v2'}
    const b = {version:1,metricVersion:'newsletter-pilot-metrics/v1',scopeSha256,releaseCommit:commit,sourceId,backlogSourceId,normalFromMs:start-86400000,normalToMs:start-1000,windowMs:300000,create:q(),send:q()}
    const r = {version:1,state:'encrypted-backup-restored-and-verified',coverage:'only-approved-campaign-all-four-tables',scopeSha256,backupSha256,completedMs:start-10000,restoredMs:start-2000,restoredCounts:{...scope.counts}}
    const a = {version:1,decision:'authorize-single-campaign-pilot',runId:'4'.repeat(32),startMs:start,expiresMs:start+900000,releaseCommit:commit,buildSha256:H(wire(build)),baselineSha256:H(wire(b)),restoreSha256:H(wire(r)),backupSha256,
        producerUid:obs,sourceId,backlogSourceId,epochId:'3'.repeat(32),scope}
    Object.assign(f,{a,b,r,build,env,proxy,ghost}); f.publish = () => {
        f.put(dir+'/PILOT_BUILD.json',wire(build),0o444); f.put(etc+'/baseline.json',wire(b)); f.put(etc+'/restore.json',wire(r)); f.put(etc+'/approval.json',wire(a))
    }
    const doc = f.doc = {version:1,metricVersion:b.metricVersion,approvalSha256:H(wire(a)),invocationId:env.INVOCATION_ID,runId:a.runId,sourceId,backlogSourceId,epochId:a.epochId,proxy:{...proxy},originMonoMs:9000,frames:[]}
    f.append = (backlog = 100000) => { const seq = doc.frames.length+1, endMs = start+seq*1000
        const frame = {seq,fromMs:endMs-1000,endMs,endMonoMs:9000+seq*1000,complete:true,dropped:0,windowFromMs:endMs-300000,create:q(),send:q(),interval:zeros(),cumulative:zeros(),backlogAtMs:endMs,backlogRows:backlog}
        doc.frames.push(frame); return frame }
    f.sample = () => f.put(sample,wire(doc)); f.load = () => loadPilotApproval({root,env,proxy,ghost}); f.read = approval => readPilotTelemetry({root,approval})
    f.publish(); f.append(); f.sample(); return f
}

test('fixed immutable approval; actual protected file bytes, single pinned run; exact published gauges, not deleted rows', async t => {
    const f = setup(t), a = f.load(); assert.equal(a.planSha256,H('plan')); assert.equal(a.backupSha256,H('ciphertext')); assert.deepEqual(a.ghostTotals,f.a.scope.ghostTotals)
    assert.throws(() => {a.counts.M=1}); assert.deepEqual(await f.read({...a}),unknown)
    assert.deepEqual(await f.read(a),{ok:true,reason:'ok',backlog:100000,waits:0})
    f.onTick = () => { if (f.now === start+2000) {f.append(100100); f.sample()} }
    assert.deepEqual(await f.read(a),{ok:true,reason:'ok',backlog:100100,waits:0}) // arrivals can outpace deletion
    assert.deepEqual(await f.read(a),unknown) // same published sample cannot clear another gate
    assert.throws(f.load,{message:'pilot_approval_invalid'})
    f.append(); f.sample(); assert.deepEqual(await f.read(a),unknown) // fail latched on this handle
})

test('root, release, approval, baseline, restoration and identity must all agree', async t => {
    for (const mutate of [f=>{f.env.INVOCATION_ID=''},f=>{f.env.NUCLEO_SITE_ID='wrong'},f=>{f.a.decision='proposed'},f=>{f.a.expiresMs=f.now},f=>{f.a.startMs=f.now+1},
        f=>{f.a.producerUid=f.worker},f=>{f.worker=0},f=>{f.a.releaseCommit=f.a.releaseCommit.toUpperCase()},f=>{f.a.scope.planSha256='1'},f=>{f.a.scope.campaigns=[]},f=>{f.a.scope.ghostTotals.opened=5000},
        f=>{f.b.create.n=99;f.a.baselineSha256=H(wire(f.b))},f=>{f.b.scopeSha256=H('other');f.a.baselineSha256=H(wire(f.b))},f=>{f.b.sourceId='other';f.a.baselineSha256=H(wire(f.b))},
        f=>{f.b.send.p95Ms=1},f=>{f.b.normalToMs=f.now;f.a.baselineSha256=H(wire(f.b))},f=>{f.r.state='backup-only';f.a.restoreSha256=H(wire(f.r))},
        f=>{f.r.restoredCounts.N--;f.a.restoreSha256=H(wire(f.r))},f=>{f.r.backupSha256=H('other');f.a.restoreSha256=H(wire(f.r))},f=>{f.r.coverage='all-tenants';f.a.restoreSha256=H(wire(f.r))},
        f=>{f.exe='/usr/bin/bun'},f=>{f.modulePath='/checkout/script'},f=>{f.nodeVersion='different'},f=>{f.build.artifactSha256=H('unapproved build')},
        f=>{f.owners['/opt/nucleo-retention/release']=f.worker},f=>{f.build.applicationVersion='1.0.1';f.a.buildSha256=H(wire(f.build))},
        f=>{f.build.acceptance='pending';f.a.buildSha256=H(wire(f.build))}]) {
        const f=setup(t); mutate(f); f.publish(); assert.throws(f.load,{message:'pilot_approval_invalid'},String(mutate))
    }
    const f=setup(t); assert.throws(() => loadPilotApproval({...f,root:etc}),{message:'pilot_approval_invalid'})
    f.put(dir+'/SOURCE_COMMIT','other\n',0o444); assert.throws(f.load)
    f.put(dir+'/SOURCE_COMMIT',commit+'\n',0o444); fs.unlinkSync(ns('/opt/nucleo-retention/bin')); fs.symlinkSync('releases/'+commit+'/runtime',ns('/opt/nucleo-retention/bin')); assert.throws(f.load)
})

test('file owner/type/link count/mode, named inode, ancestor traversal and live revocation', async t => {
    for (const mutate of [f=>{f.owners[etc+'/approval.json']=f.worker},f=>{f.owners['/etc']=f.worker},f=>{f.owners[etc]=obs},()=>fs.chmodSync(ns('/etc/nucleo-retention'),0o777),
        ()=>fs.chmodSync(ns(etc+'/baseline.json'),0o640),()=>fs.chmodSync(ns(etc),0o755),()=>fs.linkSync(ns(etc+'/approval.json'),ns(etc+'/alias')),
        ()=>{fs.renameSync(ns(etc),ns(etc+'.orig'));fs.symlinkSync(ns(etc+'.orig'),ns(etc))},()=>{fs.renameSync(ns(etc+'/restore.json'),ns(etc+'/else'));fs.symlinkSync('else',ns(etc+'/restore.json'))},
        ()=>{fs.rmSync(ns(etc+'/approval.json'));fs.mkdirSync(ns(etc+'/approval.json'))},f=>{f.put(etc+'/approval.json',wire(f.a).replace('{','{"version":1,'))},
        f=>{f.afterRead = p => { if (p === ns(etc+'/baseline.json')) f.put(etc+'/baseline.json',wire(f.b)) } }]) {
        const f=setup(t); mutate(f); assert.throws(f.load,{message:'pilot_approval_invalid'},String(mutate))
    }
    for (const mutate of [f=>{f.a.scope.planSha256=H('another');f.publish()},()=>fs.rmSync(ns(etc+'/approval.json')),()=>fs.unlinkSync(ns(sample)),
        f=>{f.owners[sampleDir]=f.worker},f=>{f.owners[sample]=f.worker},f=>{f.owners[dirname(sampleDir)]=obs},()=>fs.chmodSync(ns(sample),0o444),()=>fs.linkSync(ns(sample),ns(sample+'-alias'))]) {
        const f=setup(t), a=f.load(); mutate(f); assert.deepEqual(await f.read(a),unknown,String(mutate))
    }
})

test('each p95/p99 accepts equality; any historical breach or wait/error stops; cumulative counters must cover every interval', async t => {
    for (const route of ['create','send']) for (const metric of ['p95Ms','p99Ms']) {
        const f=setup(t), a=f.load(); f.doc.frames[0][route][metric]++; f.append(); f.now+=1000;f.mono+=1000; f.sample()
        assert.deepEqual(await f.read(a),{ok:false,reason:'latency',waits:0,backlog:100000})
    }
    for (const k of ['waits','errno1205','errno1213']) {
        const f=setup(t), a=f.load(), first=f.doc.frames[0]; first.interval[k]=first.cumulative[k]=1; f.append().cumulative[k]=1; f.now+=1000;f.mono+=1000;f.sample()
        assert.deepEqual(await f.read(a),{ok:false,reason:k === 'waits' ? 'lock_wait':'lock_error',waits:k === 'waits'?1:0,backlog:100000})
    }
})

test('a breached interval ending before the request cannot supply final waits or backlog', async t => {
    const f=setup(t), a=f.load(); assert((await f.read(a)).ok)
    const prior=f.append(99); prior.interval.waits=prior.cumulative.waits=1; f.sample(); f.now+=2000; f.mono+=2000
    assert.deepEqual(await f.read(a),unknown) // no subsequent covering frame
    const g=setup(t), b=g.load(); assert((await g.read(b)).ok)
    const old=g.append(77); old.interval.waits=old.cumulative.waits=1; g.sample(); g.now+=2000;g.mono+=2000
    g.onTick=()=>{g.append(55).cumulative.waits=1;g.sample()};assert.deepEqual(await g.read(b),{ok:false,reason:'lock_wait',waits:1,backlog:55})
})

test('reject missing coverage, replay, reset, stale/future, wrong origin/scope, missing samples and non-monotonic clocks', async t => {
    for (const mutate of [d=>{d.frames=[]},d=>{d.version++},d=>{d.proxy.siteId='other'},d=>{d.proxy.serverUuid='other'},d=>{d.metricVersion='other'},d=>{d.approvalSha256=H('other')},
        d=>{d.backlogSourceId=d.sourceId},d=>{d.sourceId='other'},d=>{d.runId='1'.repeat(32)},d=>{d.invocationId='1'.repeat(32)},d=>{d.epochId='1'.repeat(32)},
        (d,f)=>{f.seq++},(d,f)=>{f.fromMs++},(d,f)=>{f.complete=false},(d,f)=>{f.dropped=1},(d,f)=>{f.windowFromMs--},(d,f)=>{f.backlogAtMs--},(d,f)=>{f.backlogRows=null},
        (d,f)=>{f.send.n=99},(d,f)=>{f.create.n=199},(d,f)=>{f.send.n=199},(d,f)=>{f.create.p99Ms=1},(d,f)=>{f.interval.waits=1},(d,f)=>{f.cumulative.errno1205=1},(d,f)=>{delete f.interval.errno1213},
        (d,f)=>{f.endMonoMs+=1001},(d,f)=>{f.endMonoMs=d.originMonoMs},(d,f,x)=>{x.now+=10001;x.mono+=10001},(d,f,x)=>{x.now--},(d,f,x)=>{x.now+=1001},(d,f,x)=>{x.mono--}]) {
        const f=setup(t), a=f.load(); mutate(f.doc,f.doc.frames[0],f); f.sample(); assert.deepEqual(await f.read(a),unknown,String(mutate))
    }
    const f=setup(t), a=f.load(); assert((await f.read(a)).ok); f.doc.frames[0].backlogRows--; f.append(); f.sample(); f.now+=1000; f.mono+=1000
    assert.deepEqual(await f.read(a),unknown) // re-written prefix with genuinely fresh last frame
})

const report = {mode:'pilot',status:'partial',state:'partial_verified',reason:'row_budget',parts:2,rows:190,partP95Ms:12,partMaxMs:13,closeMs:null,waits:0,
    backlogStart:1000,backlogEnd:1060,backlogNet:-60}
test('private report projection: no raw data, private booleans, receipt/digest, count or reason maps; unknown is not zero', () => {
    const marker='private@example.invalid', [text] = reportParts({...report,campaignSha256:'c'.repeat(64),pauseVerified:false,receipts:[{state:marker}],counts:{delivered:88},reasons:{[marker]:2}})
    assert.equal(text,'Núcleo retention\nmode=pilot status=partial state=partial_verified reason=row_budget parts=2 rows=190 partP95Ms=12 partMaxMs=13 closeMs=unknown waits=0 backlogStart=1000 backlogEnd=1060 backlogNet=-60')
    const halted = {...report,status:'halted',state:'unknown',reason:'telemetry',parts:0,rows:0,partP95Ms:null,partMaxMs:null,waits:null,backlogEnd:null,backlogNet:null}
    assert.match(reportParts(halted)[0],/waits=unknown/)
    assert.match(reportParts({...report,status:'completed',state:'closed',reason:'ok',closeMs:22})[0],/closeMs=22/)
    assert.match(reportParts({...halted,state:'closed',reason:'commit_unknown'})[0],/status=halted state=closed/)
    assert.throws(()=>reportParts({...report,status:'halted',reason:'paused'})) // controller must not claim verified partial success on a halt
    for (const change of [{status:'completed'},{state:'suspended'},{reason:marker},{rows:0},{rows:201},{parts:0},{rows:10001},{partP95Ms:null},{partMaxMs:11},{waits:null},
        {waits:1},{partP95Ms:0.1},{closeMs:1},{pauseVerified:true},{backlogNet:60},{backlogStart:null},{backlogEnd:-1},{backlogNet:Infinity}]) assert.throws(()=>reportParts({...report,...change}))
})
