import assert from 'node:assert/strict'
import test from 'node:test'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs'
import { createPilotObserver, operationalGate, sendTopicReport } from '../../scripts/retention-ops.mjs'

const region = 'us-east-1', account = '123456789012', site = 'nucleo.fixture'
const url = name => `https://sqs.${region}.amazonaws.com/${account}/${name}`
const arn = name => `arn:aws:sqs:${region}:${account}:${name}`
const [v,i,d] = ['ApproximateNumberOfMessages','ApproximateNumberOfMessagesNotVisible','ApproximateNumberOfMessagesDelayed']
function gateFixture() {
    const env = { AWS_REGION: region, NUCLEO_SITE_ID: site, NUCLEO_PROXY_DATABASE_NAME: 'fixture', NUCLEO_PROXY_SERVER_UUID: 'fixture-uuid',
        NEWSLETTER_QUEUE: url('a'), NEWSLETTER_NOTIFICATION_QUEUE: url('b'), TRANSACTIONAL_NOTIFICATION_QUEUE: url('c') }
    const attrs = {}, commands = [], sqlCalls = []
    for (const [name,dlq] of [['a','x'],['b','y'],['c','z']]) {
        attrs[name] = { QueueArn: arn(name), RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn(dlq) }), [v]:'0',[i]:'0',[d]:'0' }
        attrs[dlq] = { QueueArn: arn(dlq), [v]:'0',[i]:'0',[d]:'0' }
    }
    const row = { db:'fixture', serverIdentity:'fixture-uuid', observedMs: 1775550000000n, recentBatches:0n }
    const proxy = { async query(sql, args) { sqlCalls.push([sql,args]); return [row] } }
    const sqs = { async send(command) { commands.push(command); return { Attributes: attrs[command.input.QueueUrl.split('/').at(-1)] } } }
    return { env, attrs, row, commands, sqlCalls, proxy, sqs, run: () => operationalGate(proxy, site, { env, sqs }) }
}

function pilotFixture() {
    const f = gateFixture(); let opened=0, released=0, readings=0
    const c = {total:'20',active:'0'}, pins = {siteId:site,databaseName:f.row.db,serverUuid:f.row.serverIdentity}
    const status = () => [{Variable_name:'Innodb_row_lock_waits',Value:c.total},{Variable_name:'Innodb_row_lock_current_waits',Value:c.active}]
    const conn = {async query(sql,args) {
        if (sql.startsWith('SELECT DATABASE()')) return f.proxy.query(sql,args)
        assert.match(sql,/^SHOW GLOBAL STATUS WHERE .*Innodb_row_lock_current_waits.*Innodb_row_lock_waits/)
        readings++;return f.status()
    },release(){released++}}
    const observer = createPilotObserver({getConnection:async()=>{opened++;return conn}},pins,{env:f.env,sqs:f.sqs})
    return Object.assign(f,{...observer,status,c,opened:()=>opened,released:()=>released,readings:()=>readings})
}

test('pilot alone requires all three counters zero on BOTH newsletter mains and every DLQ; recent cohorts refuse',async()=>{
    for (const q of 'abxyz') for (const attr of [v,i,d]) {
        const f=pilotFixture();f.attrs[q][attr]='1';assert.deepEqual(await f.observe(),{ok:false,reason:'queue',waits:0})
    }
    const f=pilotFixture(); f.attrs.c[d]='17';assert.deepEqual(await f.observe(),{ok:true,reason:'ok',waits:0});f.row.recentBatches=1
    assert.deepEqual(await f.observe(),{ok:false,reason:'ingestion',waits:0});assert.equal(f.opened(),1);assert.equal(f.readings(),3)
    assert.equal(f.commands.length,12);await f.close();assert.equal(f.released(),1)
})
test('native row waits include active at baseline AND elapsed episodes no longer active; refusal cannot reset the baseline',async()=>{
    const f=pilotFixture();assert((await f.observe()).ok);f.c.total='23';assert.deepEqual(await f.observe(),{ok:false,reason:'lock_wait',waits:3})
    assert.deepEqual(await f.observe(),{ok:false,reason:'gate_unavailable',waits:null});assert.equal(f.opened(),1)
    const g=pilotFixture();g.c.active='2';const read=g.status;g.status=()=>{const rows=read();g.c.active='0';g.c.total='21';return rows}
    assert.deepEqual(await g.observe(),{ok:false,reason:'lock_wait',waits:3})
})
test('a wait resolved during the first ingestion query is not hidden in the baseline',async()=>{
    const f=pilotFixture(), query=f.proxy.query
    f.proxy.query=(...args)=>{f.c.total='21';return query(...args)}
    assert.deepEqual(await f.observe(),{ok:false,reason:'lock_wait',waits:1})
    assert.equal(f.commands.length,6);assert.equal(f.readings(),2);await f.close()
})
test('no guessed zero or classification from SQL text on missing, reset, invalid, unpinned or failed observations',async()=>{
    for (const change of [f=>{f.status=()=>[]},f=>{f.c.active=null},f=>{f.c.total='19'},f=>{f.c.active='01'},f=>{f.c.total='9007199254740992'},
        f=>{f.status=()=>Array(2).fill({Variable_name:'Innodb_row_lock_waits',Value:'0'})},f=>{f.row.db='other'},f=>{f.row.serverIdentity='other'},
        f=>{f.proxy.query=()=>{throw Error('SQL 1205')}},f=>{f.status=()=>{throw {errno:1044,message:'1213'}}}]) {
        const f=pilotFixture();assert((await f.observe()).ok);change(f);assert.deepEqual(await f.observe(),{ok:false,reason:'gate_unavailable',waits:null})
    }
    for (const err of [{errno:1205},{meta:{driverAdapterError:{cause:{originalCode:'1213'}}}}]) {
        const f=pilotFixture();f.status=()=>{throw err};assert.deepEqual(await f.observe(),{ok:false,reason:'lock_error',waits:null})
    }
    const f=pilotFixture();delete f.attrs.b[d];assert.deepEqual(await f.observe(),{ok:false,reason:'gate_unavailable',waits:0})
})

test('uses one pinned bound SELECT and only SDK GetQueueAttributes for the six authoritative targets', async () => {
    const f = gateFixture(); Object.assign(f.attrs.b, { [v]:'98',[i]:'2',[d]:'999' }); Object.assign(f.attrs.c, { [v]:'1000',[i]:'1000',[d]:'1000' })
    const gate = await f.run(); assert.equal(gate.ok, true); assert.deepEqual(gate.reasons, [])
    assert.equal(gate.database.recentBatches, 0); assert.equal(gate.database.observedAtUtc, new Date(Number(f.row.observedMs)).toISOString())
    assert.equal(Object.keys(gate.queues).length, 6); assert.equal(gate.queues.newsletterNotifications.delayed, 999)
    assert.equal(f.commands.length, 6); assert(f.commands.every(c => c instanceof GetQueueAttributesCommand))
    assert.deepEqual(f.commands.map(c => c.input.QueueUrl).sort(), [...'abcxyz'].map(url)); assert.doesNotMatch(JSON.stringify(gate), /https:|arn:|fixture-uuid/)
    assert.equal(f.sqlCalls.length, 1); const [[sql,args]] = f.sqlCalls; assert.deepEqual(args, [site]); assert(!sql.includes(site))
    assert.match(sql,/^SELECT DATABASE\(\)/); assert.match(sql,/@@server_uuid/); assert.match(sql,/siteId = \? AND created >= UTC_TIMESTAMP\(3\) - INTERVAL 15 MINUTE/)
})

test('tests each empty and notification threshold independently and preserves concurrent observations', async () => {
    for (const [name,label] of [['a','newsletter_nonempty'],['x','newsletterDlq_nonempty'],['y','newsletterNotificationsDlq_nonempty'],['z','transactionalNotificationsDlq_nonempty']]) {
        for (const attr of [v,i,d]) {
            const f = gateFixture(); f.attrs[name][attr] = '1'; f.row.recentBatches = '3'
            const gate = await f.run(); assert.equal(gate.ok, false); assert.deepEqual(gate.reasons,['recent_batches',label]); assert.equal(Object.keys(gate.queues).length,6)
        }
    }
    const f = gateFixture(); f.attrs.b[v]='100'; f.attrs.b[i]='1'
    assert.deepEqual((await f.run()).reasons,['newsletter_notifications_over_limit'])
})

test('unknown, invalid, missing, duplicate or misbound attributes never clear the gate', async () => {
    for (const mutate of [f => {delete f.attrs.c[d]},f => { f.attrs.a[v]=null },f => {f.attrs.z[i]='NaN'}, f => { f.attrs.b[i]='-1' },
        f => {f.attrs.x[v]='9007199254740993'}, f => {delete f.attrs.c.RedrivePolicy}, f => {f.attrs.b.RedrivePolicy='not json'},
        f => {f.attrs.y.QueueArn = arn('z')}, f => {f.attrs.a.RedrivePolicy=f.attrs.b.RedrivePolicy}, f => {f.attrs.a.RedrivePolicy=JSON.stringify({deadLetterTargetArn:arn('c')})},
        f => {f.env.NEWSLETTER_QUEUE=url('b')}, f => { f.env.NEWSLETTER_QUEUE='https://untrusted.invalid/'+account+'/a' }, f => { delete f.env.AWS_REGION }, f => {f.env.AWS_SECRET_ACCESS_KEY='fake'}]) {
        const f = gateFixture(); mutate(f); const gate = await f.run(); assert.equal(gate.ok, false); assert(gate.reasons.length); assert.equal(gate.database.recentBatches, 0)
    }
})

test('rejects wrong scope, wrong identity, absent or invalid DB evidence; SQS still runs', async () => {
    for (const mutate of [f => {f.env.NUCLEO_SITE_ID='another'}, f => {f.row.db='another'}, f => {f.row.serverIdentity='another'}, f => {delete f.row.recentBatches},
        f => {f.row.observedMs=''}, f => {f.proxy.query=() => []}, f => {f.proxy.query=() => {throw Error('secret-host')}}]) {
        const f = gateFixture(); mutate(f); const gate = await f.run(); assert.equal(gate.ok,false); assert.equal(gate.database,null); assert.deepEqual(gate.reasons,['database_unavailable']); assert.equal(f.commands.length, 6)
    }
    const f = gateFixture(); f.sqs.send = () => { throw Error('secret-host') }; f.row.recentBatches=2
    const gate = await f.run(); assert.equal(gate.ok,false); assert.equal(gate.database.recentBatches,2); assert.equal(gate.reasons.length,7); assert(!JSON.stringify(gate).includes('secret-host'))
})

test('pinned read exposes only a structured MySQL lock refusal; text and arbitrary errnos are not evidence', async () => {
    for (const [err,reason] of [[{errno:1205},'lock_error'],[{meta:{driverAdapterError:{cause:{originalCode:'1213'}}}},'lock_error'],
        [{errno:1062,message:'private 1213'},'database_unavailable'],[Error('private 1205'),'database_unavailable']]) {
        const f=gateFixture(); f.proxy.query=()=>{throw err}
        const result=await f.run(); assert.equal(result.ok,false); assert.deepEqual(result.reasons,[reason]); assert.equal(result.database,null)
        assert.equal(f.commands.length,6); assert.doesNotMatch(JSON.stringify(result),/1213|1205|private/)
    }
})

test('Prisma parameter bindings and MariaDB server pin', async () => {
    const f = gateFixture(); f.env.NUCLEO_PROXY_SERVER_UUID=f.row.serverIdentity='mariadb:1:fixture'; delete f.proxy.query
    let calls=0; f.proxy.$queryRawUnsafe = (sql, arg) => { calls++; assert.match(sql, /@@server_id, ':', @@hostname/); assert.equal(arg,site); return [f.row] }
    assert.equal((await f.run()).ok,true); assert.equal(calls,1)
})

const fakeToken='1000000:abcdefghijklmnopqrstuvwxy_fixture'
async function credential(t) {
    const dir=await mkdtemp(join(tmpdir(),'retention-ops-')), file=join(dir,'telegram-token'), old=process.env.CREDENTIALS_DIRECTORY
    t.after(async () => { if (old === undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY=old; await rm(dir,{force:true,recursive:true}) })
    process.env.CREDENTIALS_DIRECTORY=dir; await writeFile(file,fakeToken+'\n',{mode:0o400}); return {dir,file}
}
const answer = (text, message_id=1) => ({ ok:true, result:{chat:{id:-1003911081648},message_thread_id:43569,message_id,text} })

test('fixed topic; projects batch counts, skip reasons, receipt proofs; splits without leaking raw input', async t => {
    await credential(t); const texts=[]
    t.mock.method(globalThis,'fetch', async (url,options) => {
        assert.equal(url,`https://api.telegram.org/bot${fakeToken}/sendMessage`); assert.equal(options.redirect,'error'); assert.equal(options.method,'POST')
        const p=JSON.parse(options.body); assert.equal(p.chat_id,-1003911081648); assert.equal(p.message_thread_id,43569); assert.equal(p.parse_mode,undefined)
        assert(p.text.length<=4096); texts.push(p.text); return {ok:true,json:()=>answer(p.text,texts.length)}
    })
    const raw='NO_REPORT_recipient@example.invalid', campaignSha256='f'.repeat(64)
    const receipts=Array.from({length:32},()=>({campaignSha256, ghostVerified:true, ghostStateSha256:'b'.repeat(64), state:'preflight_ok',counts:{messages:10,raw},raw}))
    const result=await sendTopicReport({ mode:'simulate',status:'halted',reason:'commit_unknown',attempted:32,succeeded:20,skipped:12,counts:{messages:200},skips:{too_recent:5,campaign_reserved:1,campaign_budget_exceeded:1,worker_budget_exceeded:1,[raw]:4},receipts,raw,chat_id:11,message_thread_id:1 })
    const text=texts.join('\n'); assert(texts.length>1); assert.equal(result.messageIds.length,texts.length); assert.equal(result.reportSha256,createHash('sha256').update(text).digest('hex'))
    for(const s of ['mode=simulate','status=halted','reason=commit_unknown','attempted=32','succeeded=20','messages=200','too_recent=5','campaign_reserved=1','campaign_budget_exceeded=1','worker_budget_exceeded=1','other=4','receipts=32','ghostVerified=true','receipts_omitted=0','projectedReceiptsSha256=']) assert(text.includes(s))
    assert.equal(text.split(campaignSha256).length-1,32); assert(!text.includes(raw)); assert(!text.includes(fakeToken))
})

test('wrong Telegram target, response text, API errors or network errors are sanitized and never retried', async t => {
    await credential(t); let n=0,reply
    t.mock.method(globalThis,'fetch', async (_,o) => {n++; const r=answer(JSON.parse(o.body).text); return reply(r)})
    for (const bad of [r => {r.result.chat.id='-1003911081648'}, r=>{r.result.message_thread_id=1}, r=>{delete r.result.message_id},r=>{r.result.text='different'},r=>{r.ok=false}]) {
        reply=r=>{bad(r);return {ok:true,json:()=>r}}; const before=n; await assert.rejects(sendTopicReport({}),{message:'topic_report_failed'}); assert.equal(n,before+1)
    }
    reply=()=>({ok:false}); await assert.rejects(sendTopicReport({}),{message:'topic_report_failed'})
    reply=()=>{throw Error(fakeToken)}; await assert.rejects(sendTopicReport({}),{message:'topic_report_failed'})
})

test('refuses symlinks, public credential files/directories and missing credential without posting', async t => {
    const {dir,file}=await credential(t); const mock=t.mock.method(globalThis,'fetch',()=>{throw Error('must not post')})
    const reject=()=>assert.rejects(sendTopicReport({}),{message:'topic_report_failed'})
    await chmod(file,0o644); await reject(); await chmod(file,0o400); await chmod(dir,0o755); await reject(); await chmod(dir,0o700)
    await rm(file); await symlink('/missing',file); await reject(); await rm(file); await reject(); assert.equal(mock.mock.callCount(),0)
})