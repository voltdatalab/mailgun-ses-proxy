// Governed manual CLI on a disposable MySQL service only. No real systemd,
// Ghost transport, production release, cleanup DML or ambient connection URL.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerHooks } from 'node:module'
import { createConnection } from 'mariadb'
import { singleCampaignCiTarget } from '../single-campaign-ci-target.ts'
import { ghostStateSha256 } from '../../../service/newsletter-retention-ghost-state.mjs'
import { sealAttestedPlan } from '../../../service/newsletter-retention-large-plan.ts'
import { host, release, commit } from './seal-host.mjs'
const base=new URL('../../../scripts/',import.meta.url), fixture=new URL('./seal-host.mjs',import.meta.url).href
const policy=new URL('retention-pilot-inputs.mjs',base).href, cli=new URL('retention-pilot-seal.ts',base).href
const hook=registerHooks({resolve(spec,ctx,next){
    if ((ctx.parentURL===policy && ['node:fs','node:url'].includes(spec)) ||
        (ctx.parentURL===cli && spec==='./retention-routine.mjs')) return next(fixture,ctx)
    return next(spec,ctx)
}})
const {runSealCLI}=await import(cli)
const {loadSealPolicy}=await import(policy)
hook.deregister()
const sha=s=>createHash('sha256').update(s).digest('hex'), wire=o=>JSON.stringify(o)+'\n'
const role=w=>'newsletter_seal_'+(w?'writer':'reader'), principal=w=>`'${role(w)}'@'127.0.0.1'`
const journal='NewsletterRetentionLargeJournal', sources=['NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications']
const grants=w=>w?[['SELECT, INSERT',journal]]:[...sources.concat('NewsletterNotificationOrphan',journal).map(t=>['SELECT',t]),['SELECT (id, messageId)','SystemMails']]
const put=(p,b,m)=>{fs.writeFileSync(p+'.new',b,{flag:'wx',mode:m});fs.chmodSync(p+'.new',m);fs.renameSync(p+'.new',p)}
function evidence(uuid){
    const etc=join(host.root,'etc/nucleo-retention/pilot'), dir=join(host.root,release)
    for (const p of [etc,join(dir,'scripts'),join(dir,'runtime')]) fs.mkdirSync(p,{recursive:true,mode:0o750})
    fs.chmodSync(etc,0o750)
    const opt=join(host.root,'opt/nucleo-retention');fs.symlinkSync('releases/'+commit,join(opt,'release'));fs.symlinkSync('release/runtime',join(opt,'bin'))
    const build={version:1,acceptance:'reviewed-and-accepted',sourceCommit:commit,artifactSha256:sha('fixture artifact'),acceptanceSha256:sha('fixture authority'),
        applicationVersion:'1.0.0',nodeVersion:process.version,bunVersion:'1.3.6',executorVersion:'newsletter-retention/large-plan/header/v2'}
    for(const [p,b] of [['PILOT_BUILD.json',wire(build)],['SOURCE_COMMIT',commit+'\n'],['package.json',wire({version:'1.0.0'})],
        ['scripts/retention-pilot-inputs.mjs',fs.readFileSync(new URL(policy))]]) put(join(dir,p),b,0o444)
    put(join(dir,'runtime/node'),'synthetic runtime inode',0o555)
    const proxy={databaseName:'mailgun_ci',serverUuid:uuid,siteId:'seal-ci'},ghost={databaseName:'fixture_ghost',serverUuid:uuid}
    const batchId='seal-'+randomBytes(8).toString('hex'), campaignSha256=sha(batchId), created=new Date('2020-01-01T00:00:00.000Z')
    const B=Array.from({length:5},(_,i)=>({id:batchId+i,siteId:proxy.siteId,batchId,created}))
    const child=(t,b)=>({id:t+b.id,newsletterBatchId:b.id,messageId:t+b.id+'-ses',created,digest:sha(b.id+'@example.invalid')})
    const M=B.map(b=>child('m',b)), E=[child('e',B[0])], N=[{id:'n'+batchId,messageId:M[0].messageId,notificationId:'sns'+batchId,type:'delivered',timestamp:created,created}]
    const recipients=M.map(({digest},i)=>({digest,deliveredAt:i===0?created.toISOString():null,failedAt:null,openedAt:null}))
    const counts={B:B.length,M:M.length,E:E.length,N:N.length},ghostTotals={recipients:M.length,delivered:1,failed:0,opened:0}
    const startMs=Date.now()-2000, createdAtUtc=new Date(startMs).toISOString(), cutoffUtc=new Date(startMs-90*86400000).toISOString()
    const bytes=wire({version:1,...proxy,createdAtUtc,cutoffUtc,campaigns:[{campaignSha256,counts:{batches:counts.B,messages:counts.M,errors:counts.E,notifications:counts.N},ghost:ghostTotals}],skips:[]})
    put(join(etc,'manifest.json'),bytes,0o440)
    const scope={proxy,ghost,manifestSha256:sha(bytes),campaignSha256,counts,ghostTotals}, snap={version:1,...ghost,campaignSha256,totals:ghostTotals,recipients}
    const state=ghostStateSha256({...ghost,campaignSha256,expected:ghostTotals},snap)
    const plan=sealAttestedPlan({...proxy,batchId,campaignSha256,manifestSha256:sha(bytes),ghostStateSha256:state,expected:counts,cutoffUtc,partSize:100},{B,M,E,N})
    const common={version:1,releaseCommit:commit,buildSha256:sha(wire(build)),startMs,expiresMs:startMs+600000,batchId,cutoffUtc}
    const env={NUCLEO_SITE_ID:proxy.siteId,NUCLEO_PROXY_DATABASE_NAME:proxy.databaseName,NUCLEO_PROXY_SERVER_UUID:uuid,
        NUCLEO_GHOST_DATABASE_NAME:ghost.databaseName,NUCLEO_GHOST_SERVER_UUID:uuid,INVOCATION_ID:randomBytes(16).toString('hex')}
    // The oracle is built from original fixture rows, never from an inspect receipt.
    function publish(digest){
        const mode=digest?'record':'inspect', a={...common,scope:digest?{...scope,planSha256:digest}:scope,decision:digest?'record-restored-v2-seal':'inspect-v2-seal'}
        if(digest){a.backupSha256=sha('fixture backup'); const r=wire({version:1,state:'encrypted-backup-restored-and-verified',coverage:'only-approved-campaign-all-four-tables',
            scopeSha256:sha(JSON.stringify(a.scope)),backupSha256:a.backupSha256,completedMs:startMs-20,restoredMs:startMs-10,restoredCounts:counts})
            put(join(etc,'restore.json'),r,0o440);a.restoreSha256=sha(r)}
        put(join(etc,'seal-'+mode+'.json'),wire(a),0o440);return sha(wire(a))
    }
    return {B,M,E,N,env,proxy,ghost,snap,plan,state,publish}
}
async function exercise(root){
    assert.notEqual(process.getuid(),0)
    if(process.argv[2]==='--offline-policy'){
        assert.equal(process.argv.length,3); const f=evidence('10000000-0000-0000-0000-000000000001')
        for (const mode of ['inspect','record']) {const sha=f.publish(mode==='record'?f.plan.planSha256:null)
            const p=loadSealPolicy({...f,mode,root:'/var/lib/nucleo-retention'}); assert.equal(p.sha,sha);p.guard()}
        return
    }
    assert.equal(process.argv.length,3);assert.equal(process.env.GITHUB_JOB,'single-campaign-mysql84')
    const {connection}=singleCampaignCiTarget(process.env);assert(connection.password==='ci-password')
    host.collation=connection.collation;host.key=process.argv[2];assert.match(fs.readFileSync(host.key,'utf8'),/^-----BEGIN PUBLIC KEY-----/)
    const opts={...connection,cachingRsaPublicKey:host.key,allowPublicKeyRetrieval:false}
    const db=await createConnection({...opts,user:'root',password:'ci-root-password'})
    try {
        const [id]=await db.query("SELECT DATABASE() AS db, CURRENT_USER() AS account, SUBSTRING_INDEX(USER(), '@', -1) AS peer, @@server_uuid AS uuid, VERSION() AS v, @@collation_connection AS c")
        assert.equal(id.db,'mailgun_ci');assert.match(id.account,/^root@(?:localhost|127\.0\.0\.1|%)$/);assert(['localhost','127.0.0.1'].includes(id.peer));assert.equal(id.v,'8.4.7');assert.equal(id.c,host.collation)
        const f=evidence(id.uuid), state=join(root,'state'), creds=join(root,'credentials');fs.mkdirSync(state,{mode:0o700});fs.mkdirSync(creds,{mode:0o700})
        const passwords=[randomBytes(32).toString('hex'),randomBytes(32).toString('hex')]
        for(const [i,w] of [false,true].entries()){
            await db.query(`CREATE USER ${principal(w)} IDENTIFIED BY ?`,[passwords[i]])
            for(const [priv,table] of grants(w)) await db.query(`GRANT ${priv} ON mailgun_ci.${table} TO ${principal(w)}`)
        }
        // Never place a writer credential in the inspection worker's directory.
        put(join(creds,'seal-reader-password'),passwords[0],0o400);f.env.CREDENTIALS_DIRECTORY=creds
        for(const b of f.B) await db.query('INSERT INTO NewsletterBatch (id,siteId,batchId,created,fromEmail,contents) VALUES (?,?,?,?,?,?)',[b.id,b.siteId,b.batchId,b.created,'from@example.invalid','{}'])
        for(const [i,rows] of [f.M,f.E].entries()) for(const m of rows) await db.query(`INSERT INTO ${sources[i+1]} (id,newsletterBatchId,messageId,created,toEmail,formatedContents${i?',error':''}) VALUES (?,?,?,?,?,?${i?',?':''})`,
            [m.id,m.newsletterBatchId,m.messageId,m.created,m.newsletterBatchId+'@example.invalid','{}',...(i?['{}']:[])])
        for(const n of f.N) await db.query('INSERT INTO NewsletterNotifications (id,messageId,notificationId,type,timestamp,created,rawEvent) VALUES (?,?,?,?,?,?,?)',[n.id,n.messageId,n.notificationId,n.type,n.timestamp,n.created,'{}'])
        const rows=()=>Promise.all([f.B,f.M,f.E,f.N].map((rs,i)=>db.query(`SELECT * FROM ${sources[i]} WHERE id IN (?) ORDER BY id`,[rs.map(r=>r.id)])))
        const count=async()=>Number((await db.query(`SELECT COUNT(*) AS n FROM ${journal}`))[0].n)
        const original=await rows(), empty=await count(), controls={root:state,unit:()=>{},ghost:(_root,pins)=>{
            const path=join(state,'RUNNING/BATCH/ghost.json');return {pins,cleanup:()=>fs.unlinkSync(path),collect:async()=>{
                put(path,wire({...f.snap,readAtUtc:new Date().toISOString()}),0o600);return path}}}}
        for(const [mode,digest,ok] of [['inspect',null,true],['record',sha('other approved plan'),false],['record',f.plan.planSha256,true]]){
            if(mode==='record'&&!ok) put(join(creds,'seal-writer-password'),passwords[1],0o400)
            const auth=f.publish(digest), file=join(state,'PILOT-SEAL-'+auth+'.json');host.lanes=[];host.reads=[];host.mutations=[];host.writerGuards=[]
            const run=runSealCLI([mode],f.env,controls)
            if(ok){await run;assert.deepEqual(JSON.parse(fs.readFileSync(file)),{state:mode==='inspect'?'candidate_v2':'sealed_v2_verified',
                planSha256:f.plan.planSha256,parts:f.plan.parts.length,ghostStateSha256:f.state});assert.equal(fs.statSync(file).mode&0o777,0o600)}
            else {await assert.rejects(run,/large campaign snapshot rejected/);assert(!fs.existsSync(file))}
            if(ok) assert.deepEqual(host.lanes,mode==='inspect'?['reader']:['reader','writer'])
            assert.deepEqual(host.reads,mode==='record'&&ok?['writer','reader']:[])
            assert.deepEqual(host.writerGuards,mode==='record'&&ok?['waits','metadata-lock']:[])
            assert.deepEqual(host.mutations,mode==='record'&&ok?Array(1+f.plan.parts.length).fill('journal-insert'):[])
            assert.deepEqual(await rows(),original);assert.equal(await count(),empty+(mode==='record'&&ok?1+f.plan.parts.length:0))
            const headers=await db.query(`SELECT planSha256 FROM ${journal} WHERE siteId=? AND batchId=?`,[f.proxy.siteId,f.B[0].batchId])
            assert.deepEqual(headers.map(r=>r.planSha256),mode==='record'&&ok?[digest]:[])
            if(mode==='record'&&ok){const observed=await db.query(`SELECT ordinal,entrySha256,bodyJson,status,affectedRows FROM ${journal} WHERE planSha256=? ORDER BY ordinal`,[digest])
                assert.deepEqual(observed.map(r=>[r.ordinal,r.entrySha256,r.bodyJson,r.status,r.affectedRows]),[[0,digest,f.plan.headerJson,'open',null],...f.plan.parts.map(p=>[p.ordinal,p.partSha256,p.bodyJson,'pending',null])])}
            console.log(`PASS seal CLI: ${mode==='inspect'?'inspect-no-journal':ok?'record-independent-readback':'mismatch-no-journal'} (${host.collation})`)
        }
        for(const [i,w] of [false,true].entries()){
            const probe=await createConnection({...opts,user:role(w),password:passwords[i]});try{
                const [r]=await probe.query('SELECT CURRENT_USER() AS acct, @@collation_connection AS c');assert.equal(r.acct,role(w)+'@127.0.0.1');assert.equal(r.c,host.collation)
                const actual=(await probe.query('SHOW GRANTS')).map(x=>Object.values(x)[0].replace(/[`']/g,'').replace('messageId, id','id, messageId'))
                assert.deepEqual(actual.sort(),['GRANT USAGE ON *.*',...grants(w).map(([p,t])=>`GRANT ${p} ON mailgun_ci.${t}`)].map(s=>s+' TO '+r.acct).sort())
            }finally{await probe.end()}}
        console.log(`PASS seal CLI: least-privilege-no-delete (${host.collation})`)
    } finally {await db.end()}
}
const root=fs.mkdtempSync(join(tmpdir(),'mysql84-seal-'));host.root=root
try {await exercise(root)} catch(e) { // Driver errors can include SQL/credentials. Only emit a fixture source line.
    const location=e?.stack?.match(/seal-(?:host|policy-ci)\.mjs:\d+(?::\d+)?/)?.[0];console.error('Seal fixture failed',location??'unknown');process.exitCode=1
} finally {fs.rmSync(root,{recursive:true,force:true})}
