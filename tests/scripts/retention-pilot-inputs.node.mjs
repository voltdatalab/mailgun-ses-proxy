// Synthetic private evidence only. Real descriptor-relative filesystem operations
// under a disposable root; simulate UID metadata, clocks, installed Node and root
// namespace via a test-only loader. No production ESM test hooks/exports.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'

const input = new URL('../../scripts/retention-pilot-inputs.mjs?fixture',import.meta.url).href
const ops = new URL('../../scripts/retention-ops.mjs?fixture',import.meta.url).href
const hook = registerHooks({load(url,context,next) {
    const result = next(url,context)
    if (url !== input) return result
    const src = String(result.source).replace("import * as fs from 'node:fs'",'const fs = globalThis.fixtureFS')
        .replace('fileURLToPath(import.meta.url)','globalThis.fixture.modulePath').replace('process.geteuid()','globalThis.fixture.worker')
        .replace('process.version','globalThis.fixture.nodeVersion').replaceAll('Date.now()','globalThis.fixture.now')
    return {...result,source:src}
}})
const H = x => createHash('sha256').update(x).digest('hex'), wire = o => JSON.stringify(o)+'\n'
const commit = 'a'.repeat(40), root = '/var/lib/nucleo-retention', dir = `/opt/nucleo-retention/releases/${commit}`
const etc = '/etc/nucleo-retention/pilot', day = '2027-01-15', start = Date.parse(day+'T08:00:00Z')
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
const {loadPilotApproval,recheckPilotApproval,loadResumePolicy,loadSealPolicy} = await import(input), {reportParts} = await import(ops)
hook.deregister()
function setup(t) {
    const temp = fs.mkdtempSync(join(tmpdir(),'retention-evidence-test-'))
    // fs.rm on 0555 dirs would require owner-write to remove children: only
    // make fixture leaves immutable; ancestral directory permissions remain real.
    t.after(() => fs.rmSync(temp,{recursive:true,force:true}))
    const f = globalThis.fixture = fixture = {temp,owners:{},worker:2345,now:start+1000,day,
        modulePath:dir+'/scripts/retention-pilot-inputs.mjs',exe:dir+'/runtime/node',nodeVersion:'v22.23.2'}
    for (const p of [dir+'/scripts',dir+'/runtime',etc]) fs.mkdirSync(ns(p),{recursive:true,mode:0o750})
    fs.symlinkSync('releases/'+commit,ns('/opt/nucleo-retention/release')); fs.symlinkSync('release/runtime',ns('/opt/nucleo-retention/bin'))
    f.put = (p,bytes,mode = 0o440) => {
        const file = ns(p); fs.writeFileSync(file+'.new',bytes,{flag:'wx',mode}); fs.chmodSync(file+'.new',mode); fs.renameSync(file+'.new',file)
    }
    f.put(f.modulePath,'// fixture\n',0o444); f.put(f.exe,'fixture node inode',0o555); f.put(dir+'/SOURCE_COMMIT',commit+'\n',0o444)
    const proxy = {siteId:'fixture',databaseName:'proxy_db',serverUuid:'10000000-0000-0000-0000-000000000001'}, ghost = {databaseName:'ghost_db',serverUuid:'20000000-0000-0000-0000-000000000002'}
    const env = {INVOCATION_ID:randomBytes(16).toString('hex'),NUCLEO_SITE_ID:proxy.siteId,NUCLEO_PROXY_DATABASE_NAME:proxy.databaseName,NUCLEO_PROXY_SERVER_UUID:proxy.serverUuid,
        NUCLEO_GHOST_DATABASE_NAME:ghost.databaseName,NUCLEO_GHOST_SERVER_UUID:ghost.serverUuid,RETENTION_PLAN_SHA256:H('untrusted')}
    const scope = {proxy,ghost,planSha256:H('plan'),manifestSha256:H('manifest'),campaignSha256:H('campaign'),counts:{B:1,M:2000,E:2,N:13000},ghostTotals:{recipients:2002,delivered:2000,failed:2,opened:403}}
    const scopeSha256 = H(JSON.stringify(scope)), backupSha256 = H('ciphertext')
    f.put(dir+'/package.json',wire({version:'1.0.0'}),0o444)
    const build = {version:1,acceptance:'reviewed-and-accepted',sourceCommit:commit,artifactSha256:H('bundle'),acceptanceSha256:H('accepted build'),applicationVersion:'1.0.0',nodeVersion:f.nodeVersion,bunVersion:'1.3.6',executorVersion:'newsletter-retention/large-plan/header/v2'}
    const r = {version:1,state:'encrypted-backup-restored-and-verified',coverage:'only-approved-campaign-all-four-tables',scopeSha256,backupSha256,completedMs:start-10000,restoredMs:start-2000,restoredCounts:{...scope.counts}}
    const a = {version:2,day,decision:'authorize-single-campaign-pilot',runId:'4'.repeat(32),startMs:start,expiresMs:start+900000,releaseCommit:commit,buildSha256:H(wire(build)),restoreSha256:H(wire(r)),backupSha256,scope}
    Object.assign(f,{a,r,build,env,proxy,ghost}); f.publish = () => {
        f.put(dir+'/PILOT_BUILD.json',wire(build),0o444); f.put(etc+'/restore.json',wire(r)); f.put(etc+'/approval.json',wire(a))
    }
    f.load = () => loadPilotApproval({root,env,proxy,ghost,day:f.day}); f.read = approval => recheckPilotApproval({root,approval})
    f.publish(); return f
}

test('approved bytes pin scope, release, restore and claimed day; handles cannot be copied or reloaded', t => {
    const f=setup(t), a=f.load()
    assert.equal(a.planSha256,H('plan')); assert.equal(a.backupSha256,H('ciphertext')); assert.equal(a.day,day)
    assert.deepEqual(a.ghostTotals,f.a.scope.ghostTotals); assert.throws(() => {a.counts.M=1})
    assert.equal(f.read({...a}),false); assert.equal(f.read(a),true); assert.throws(f.load,{message:'pilot_approval_invalid'})
})
test('one explicit UTC day; exclusive midnight allowed but cannot authorize even 1 ms the following day', t => {
    const midnight=Date.parse(day+'T00:00:00Z')+86_400_000
    for (const [end,now,claimed,ok] of [[midnight,midnight-1,day,true],[midnight+1,midnight-1,day,false],
        [midnight+1,midnight,'2027-01-16',false],[midnight,midnight,day,false], [midnight,midnight-2,'2027-01-16',false]]) {
        const f=setup(t); f.a.startMs=midnight-3600_000; f.a.expiresMs=end; f.now=now; f.day=claimed; f.publish()
        if (ok) {const a=f.load(); f.now=midnight; assert.equal(f.read(a),false)} else assert.throws(f.load)
    }
    const f=setup(t); f.a.expiresMs=f.a.startMs+3600_001; f.publish(); assert.throws(f.load)
    const crossing=setup(t); crossing.a.startMs=midnight-10; crossing.a.expiresMs=midnight+1; crossing.now=midnight-5; crossing.publish(); assert.throws(crossing.load)
})
test('root, release, approval, restoration and identity must all agree', async t => {
    for (const mutate of [f=>{f.env.INVOCATION_ID=''},f=>{f.env.NUCLEO_SITE_ID='wrong'},f=>{f.a.decision='proposed'},f=>{f.a.expiresMs=f.now},f=>{f.a.startMs=f.now+1},
        f=>{f.a.version=1},f=>{delete f.a.day},f=>{f.a.day+="Z"},f=>{f.a.producerUid=42},f=>{f.worker=0},f=>{f.a.releaseCommit=f.a.releaseCommit.toUpperCase()},f=>{f.a.scope.planSha256='1'},f=>{f.a.scope.campaigns=[]},f=>{f.a.scope.ghostTotals.opened=5000},
        f=>{f.r.state='backup-only';f.a.restoreSha256=H(wire(f.r))},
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
    for (const mutate of [f=>{f.owners[etc+'/approval.json']=f.worker},f=>{f.owners['/etc']=f.worker},f=>{f.owners[etc]=f.worker},()=>fs.chmodSync(ns('/etc/nucleo-retention'),0o777),
        ()=>fs.chmodSync(ns(etc+'/restore.json'),0o640),()=>fs.chmodSync(ns(etc),0o755),()=>fs.linkSync(ns(etc+'/approval.json'),ns(etc+'/alias')),
        ()=>{fs.renameSync(ns(etc),ns(etc+'.orig'));fs.symlinkSync(ns(etc+'.orig'),ns(etc))},()=>{fs.renameSync(ns(etc+'/restore.json'),ns(etc+'/else'));fs.symlinkSync('else',ns(etc+'/restore.json'))},
        ()=>{fs.rmSync(ns(etc+'/approval.json'));fs.mkdirSync(ns(etc+'/approval.json'))},f=>{f.put(etc+'/approval.json',wire(f.a).replace('{','{"version":1,'))},
        f=>{f.afterRead = p => { if (p === ns(etc+'/restore.json')) f.put(etc+'/restore.json',wire(f.r)) } }]) {
        const f=setup(t); mutate(f); assert.throws(f.load,{message:'pilot_approval_invalid'},String(mutate))
    }
    for (const mutate of [f=>{f.a.runId='a'.repeat(32);f.publish()},()=>fs.rmSync(ns(etc+'/approval.json')),
        f=>{f.owners[etc+'/restore.json']=f.worker},f=>{f.now=f.a.expiresMs}]) {
        const f=setup(t), a=f.load(); mutate(f); assert.equal(f.read(a),false,String(mutate))
        f.owners={}; f.now=start+1000; f.publish(); assert.equal(f.read(a),false)
    }
})

test('manual inspection precedes 7B; recording binds explicit approved digest, exact manifest, restored scope and release',t => {
    const f=setup(t), {a}=f, common={version:1,releaseCommit:commit,buildSha256:a.buildSha256,startMs:a.startMs,expiresMs:a.expiresMs,
        batchId:'campaign',cutoffUtc:'2026-10-17T00:00:00.000Z'}
    const load=mode=>loadSealPolicy({root,mode,env:f.env,proxy:f.proxy,ghost:f.ghost})
    fs.unlinkSync(ns(etc+'/approval.json')); fs.unlinkSync(ns(etc+'/restore.json'))
    const {planSha256,...withoutPlan}=a.scope, inspect={...common,scope:withoutPlan,decision:'inspect-v2-seal'}
    const publish=(mode,doc)=>f.put(etc+'/seal-'+mode+'.json',wire(doc))
    f.put(etc+'/manifest.json','manifest'); publish('inspect',inspect)
    load('inspect').guard(); assert.throws(()=>load('record'))
    publish('inspect',{...inspect,scope:a.scope}); assert.throws(()=>load('inspect'))
    const record={...common,decision:'record-restored-v2-seal',scope:a.scope,backupSha256:a.backupSha256,restoreSha256:a.restoreSha256}
    publish('record',record); assert.throws(()=>load('record')); f.put(etc+'/restore.json',wire(f.r))
    for (const bad of [undefined,'',planSha256.toUpperCase(),planSha256+'\n',H('changed')]) {
        publish('record',{...record,scope:{...record.scope,planSha256:bad}}); assert.throws(()=>load('record'))
    }
    for (const bad of [{batchId:'other'},{buildSha256:H('other build')},{startMs:f.now+1},{expiresMs:f.now},
        {backupSha256:H('other cipher')},{restoreSha256:H('other bytes')}]) {
        publish('record',{...record,...bad}); assert.throws(()=>load('record'))
    }
    publish('record',record); const p=load('record'); assert.equal(p.a.scope.planSha256,planSha256); p.guard()
    f.put(etc+'/manifest.json','changed'); assert.throws(p.guard); assert.throws(()=>load('record'))
    f.put(etc+'/manifest.json','manifest'); f.r.restoredCounts.N--; f.put(etc+'/restore.json',wire(f.r))
    publish('record',{...record,restoreSha256:H(wire(f.r))}); assert.throws(()=>load('record'))
})

test('manual consent is distinct, generation/prefix-specific, revocable and bound to the exact approved bytes', t => {
    const f=setup(t), load=()=>loadResumePolicy({root,env:f.env,proxy:f.proxy,ghost:f.ghost})
    const v={version:1,decision:'resume-suspended-header-only',approvalSha256:H(wire(f.a)),planSha256:f.a.scope.planSha256,
        stateVersion:3,committedParts:1,receiptSha256:H('prefix'),startMs:start,expiresMs:start+10000}
    f.put(etc+'/manifest.json','manifest'); assert.throws(load)
    for (const bad of [{version:2},{decision:'authorize-single-campaign-pilot'},{approvalSha256:H('other')},{planSha256:H('other')},
        {stateVersion:0},{stateVersion:'3'},{receiptSha256:''},{committedParts:-1},{expiresMs:f.now},{unpause:true}]) {
        f.put(etc+'/resume.json',wire({...v,...bad})); assert.throws(load)
    }
    f.put(etc+'/resume.json',wire(v)); const h=load(); assert.equal(h.claimSha256,H(wire(v))); h.guard()
    f.put(etc+'/resume.json',wire({...v,stateVersion:5})); assert.throws(h.guard)
    f.put(etc+'/resume.json',wire(v)); f.put(etc+'/manifest.json','changed'); assert.throws(load)
    f.put(etc+'/manifest.json','manifest'); f.r.restoredCounts.M--; f.publish(); assert.throws(load)
})

const report = {mode:'pilot',status:'partial',state:'partial_verified',reason:'row_budget',parts:2,rows:190,partP95Ms:12,partMaxMs:13,
    partWriterMaxMs:8,writeDispatched:true,closeMs:null,waits:0,backlogStart:null,backlogEnd:null,backlogNet:null}
test('private report projection contains only allowed fields; unknown global backlog is not a zero', () => {
    const marker='private@example.invalid', [text] = reportParts({...report,campaignSha256:'c'.repeat(64),pauseVerified:false,receipts:[{state:marker}],counts:{delivered:88},reasons:{[marker]:2}})
    assert.match(text,/status=partial state=partial_verified reason=row_budget parts=2 rows=190/)
    assert.match(text,/partWriterMaxMs=8/);assert.match(text,/waits=0/);assert.doesNotMatch(text,/private@|campaignSha|pauseVerified|delivered|receipts|reasons|backlogNet=0/)
    const halted = {...report,status:'halted',state:'unknown',reason:'gate_unavailable',parts:0,rows:0,partP95Ms:null,partMaxMs:null,partWriterMaxMs:null,waits:null}
    assert.match(reportParts(halted)[0],/waits=unknown/)
    assert.match(reportParts({...report,status:'completed',state:'closed',reason:'ok',closeMs:22})[0],/closeMs=22/)
    for (const change of [{status:'completed'},{state:'suspended'},{reason:marker},{rows:0},{rows:201},{parts:0},{rows:10001},{partP95Ms:null},{partMaxMs:11},{waits:null},
        {waits:1},{partP95Ms:0.1},{closeMs:1},{pauseVerified:true},{backlogNet:60},{backlogStart:20,backlogEnd:10,backlogNet:10},{backlogEnd:-1},{backlogNet:Infinity}]) assert.throws(()=>reportParts({...report,...change}))
})