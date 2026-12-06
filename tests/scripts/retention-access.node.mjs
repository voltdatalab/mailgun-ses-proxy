import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, chmodSync, statSync, openSync, closeSync, symlinkSync, linkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { policyFor, publish, readPrivateFile, tokenFromDotenv } from '../../ops/retention/prepare-access.mjs'
import { checkAccess, checkGhostTransport } from '../../scripts/retention-access-check.mjs'
import { checkTelegramAccess, queueCredentials } from '../../scripts/retention-ops.mjs'
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs'

const account='000000000001', region='us-east-1', token='12345:'+'test'.repeat(8)
const arn = name => `arn:aws:sqs:${region}:${account}:${name}`
const url = name => `https://sqs.${region}.amazonaws.com/${account}/${name}`
const keys=['NEWSLETTER_QUEUE','NEWSLETTER_NOTIFICATION_QUEUE','TRANSACTIONAL_NOTIFICATION_QUEUE']
function fixture() {
    const names=['send','notify','transaction'], dlqs=['quarantine','review','errors']
    const queues={}, env={AWS_REGION:region}, attrs={}, calls=[]
    const counts={ ApproximateNumberOfMessages:'900', ApproximateNumberOfMessagesNotVisible:'2', ApproximateNumberOfMessagesDelayed:'1' }
    for(const [idx,key] of keys.entries()) {
        const main=names[idx], dlq=dlqs[idx], policy={deadLetterTargetArn:arn(dlq), maxReceiveCount:'5'}
        queues[key]={url:url(main),QueueArn:arn(main),RedrivePolicy:policy}; env[key]=url(main)
        attrs[url(main)]={...counts,QueueArn:arn(main),RedrivePolicy:JSON.stringify(policy)}
        attrs[url(dlq)]={...counts,QueueArn:arn(dlq)}
    }
    const sqs={send:async command=>{calls.push(command); return {Attributes:attrs[command.input.QueueUrl]}}}
    return {inv:{account,region,queues},env,sqs,attrs,calls,names,dlqs}
}
function privateFixture(t) {
    const dir=mkdtempSync(join(tmpdir(),'access-fixture-')), fd=openSync(dir,'r')
    t.after(()=>{closeSync(fd); rmSync(dir,{recursive:true,force:true})}); return {dir,fd}
}
test('generates one offline IAM allow with exactly the three source ARNs and their actual DLQs',()=>{
    const f=fixture(); f.inv.queues.NEWSLETTER_QUEUE.RedrivePolicy=JSON.stringify(f.inv.queues.NEWSLETTER_QUEUE.RedrivePolicy)
    const p=policyFor(f.inv)
    assert.deepEqual(p,{Version:'2012-10-17',Statement:[{Effect:'Allow',Action:'sqs:GetQueueAttributes',Resource:f.names.flatMap((n,i)=>[arn(n),arn(f.dlqs[i])])}]})
    for(const change of [q=>q.region='eu-west-1',q=>q.account='000000000002',q=>delete q.queues.NEWSLETTER_QUEUE,
        q=>q.queues.NEWSLETTER_QUEUE.url+='?test',q=>q.queues.NEWSLETTER_QUEUE.QueueArn=arn('different'),q=>q.queues.NEWSLETTER_QUEUE.url=url('*'),
        q=>q.queues.NEWSLETTER_QUEUE.RedrivePolicy.deadLetterTargetArn=arn('review'),q=>q.queues.NEWSLETTER_QUEUE.RedrivePolicy.deadLetterTargetArn=arn('notify'),
        q=>q.queues.NEWSLETTER_QUEUE.RedrivePolicy.deadLetterTargetArn=arn('*'),q=>q.queues.NEWSLETTER_QUEUE.RedrivePolicy.deadLetterTargetArn=arn('x').replace(account,'000000000002'),
        q=>q.queues.NEWSLETTER_QUEUE.RedrivePolicy.deadLetterTargetArn=arn('x').replace(region,'eu-west-1'),q=>q.queues.NEWSLETTER_QUEUE=q.queues.NEWSLETTER_NOTIFICATION_QUEUE]) {
        const {inv}=fixture(); change(inv); assert.throws(()=>policyFor(inv))
    }
})
test('reads only a private local regular file, publishes only the literal token, never replaces',t=>{
    const {dir,fd}=privateFixture(t), uid=process.geteuid(), file=join(dir,'.env')
    writeFileSync(file,`# private fixture\nOTHER=$(not-a-command)\nexport TELEGRAM_BOT_TOKEN='${token}' # literal\n`,{mode:0o600})
    const extracted=tokenFromDotenv(readPrivateFile(fd,'.env',uid)); assert.equal(extracted,token)
    publish(fd,'telegram-token',extracted+'\n'); assert.equal(readFileSync(join(dir,'telegram-token'),'utf8'),token+'\n')
    assert.equal(statSync(join(dir,'telegram-token')).mode & 0o777,0o600); assert.throws(()=>publish(fd,'telegram-token','second'))
    assert.deepEqual(readdirSync(dir).sort(),['.env','telegram-token']); chmodSync(file,0o640); assert.throws(()=>readPrivateFile(fd,'.env',uid)); chmodSync(file,0o600)
    assert.throws(()=>readPrivateFile(fd,'.env',uid+1)); linkSync(file,join(dir,'another')); assert.throws(()=>readPrivateFile(fd,'.env',uid))
    rmSync(file); symlinkSync(join(dir,'another'),file); assert.throws(()=>readPrivateFile(fd,'.env',uid)); rmSync(file); assert.throws(()=>readPrivateFile(fd,'.env',uid))
    for(const input of ['',`TELEGRAM_BOT_TOKEN=${token}\nTELEGRAM_BOT_TOKEN=${token}`, 'TELEGRAM_BOT_TOKEN=$(anything)',
        `OTHER="multi\nTELEGRAM_BOT_TOKEN=${token}\n"`, 'OTHER=ignored']) assert.throws(()=>tokenFromDotenv(input))
})
test('AWS file is private, single-profile and static; no other credentials or process directives',async t=>{
    const {dir}=privateFixture(t), file=join(dir,'aws-credentials'), env={CREDENTIALS_DIRECTORY:dir,AWS_SHARED_CREDENTIALS_FILE:file,AWS_PROFILE:'nucleo-retention'}
    const ini='[nucleo-retention]\naws_access_key_id=fixture\naws_secret_access_key=not-a-key\n'
    writeFileSync(file,ini,{mode:0o400}); assert.deepEqual(await queueCredentials(env),{accessKeyId:'fixture',secretAccessKey:'not-a-key'})
    for(const e of [{AWS_SHARED_CREDENTIALS_FILE:'/elsewhere'}, {AWS_PROFILE:'default'}]) await assert.rejects(queueCredentials({...env,...e}))
    chmodSync(file,0o644); await assert.rejects(queueCredentials(env)); chmodSync(file,0o600)
    for(const text of [ini+'[default]',ini+'credential_process=not-allowed',ini+'aws_access_key_id=second',ini.replace('nucleo-retention','default')]) {
        writeFileSync(file,text); await assert.rejects(queueCredentials(env))
    }
    rmSync(file); symlinkSync(join(dir,'missing'),file); await assert.rejects(queueCredentials(env))
})
test('check needs no discovery: uses same SSH transport, six positive SQS reads (even busy), only getMe/getChat',async t=>{
    const f=fixture(), {dir}=privateFixture(t); writeFileSync(join(dir,'telegram-token'),token,{mode:0o400})
    const old=process.env.CREDENTIALS_DIRECTORY; process.env.CREDENTIALS_DIRECTORY=dir
    t.after(()=>{if(old===undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY=old})
    const calls=[]; const chatId=-1003911081648
    t.mock.method(globalThis,'fetch',async (target,opts)=>{
        const endpoints=[`https://api.telegram.org/bot${token}/getMe`,`https://api.telegram.org/bot${token}/getChat?chat_id=${chatId}`]
        assert.equal(target,endpoints[calls.length]); assert.equal(opts.method,'GET'); assert.equal(opts.redirect,'error'); calls.push(opts.method)
        return {ok:true,json:()=>({ok:true,result:calls.length===1?{id:12345,is_bot:true}:{id:chatId,type:'supergroup',is_forum:true}})}
    })
    const ssh=()=>checkGhostTransport((exe,args,opts)=>{
        assert.equal(exe,'/usr/bin/ssh'); assert(args.includes('StrictHostKeyChecking=yes')); assert(args.includes('IdentitiesOnly=yes')); assert(args.includes('IdentityAgent=none'))
        assert(args.at(-3).includes('ConnectionAttempts=1')); assert.equal(args.at(-2),'nuclia@10.0.0.1'); assert(args.some(a=>a.endsWith('/.ssh/id_ed25519_archlinux')))
        assert.deepEqual(opts.env,{PATH:'/usr/bin:/bin',LANG:'C'}); assert.equal(args.at(-1),"printf '%s' retention-ssh-ok"); return {status:0,stdout:'retention-ssh-ok'}
    })
    const result=await checkAccess({...f,ssh}); assert.deepEqual(result,{ok:true,ssh:true,sqs:true,telegram:true}); assert.equal(calls.length,2)
    assert(f.calls.every(c=>c instanceof GetQueueAttributesCommand)); assert.deepEqual(f.calls.map(c=>c.input.QueueUrl).sort(),Object.keys(f.attrs).sort())
})
test('no partial success or raw exceptions; credentials, wrong bot/group and incomplete reads fail closed',async t=>{
    const f=fixture(); delete f.attrs[url('errors')]; let telegramCalls=0
    const fail=()=>{throw new Error('never_print_this')}
    const result=await checkAccess({...f,ssh:()=>checkGhostTransport(()=>({status:0,stdout:'wrong'})),telegram:()=>{telegramCalls++; fail()}})
    assert.deepEqual(result,{ok:false,ssh:false,sqs:false,telegram:false}); assert.equal(telegramCalls,1); assert.equal(f.calls.length,6)
    const {dir}=privateFixture(t), old=process.env.CREDENTIALS_DIRECTORY; process.env.CREDENTIALS_DIRECTORY=dir
    t.after(()=>{if(old===undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY=old})
    writeFileSync(join(dir,'telegram-token'),token,{mode:0o400}); let answer
    t.mock.method(globalThis,'fetch',async target=>({ok:true,json:()=>({ok:true,result:answer(target)})}))
    for(const fn of [fail, ()=>({id:1234,is_bot:true}), u=>u.endsWith('/getMe')?{id:12345,is_bot:true}:{id:1,type:'supergroup',is_forum:true}]) {
        answer=fn; await assert.rejects(checkTelegramAccess(), {message:'telegram_access_failed'})
    }
    const missing={...f.env,CREDENTIALS_DIRECTORY:dir, AWS_SHARED_CREDENTIALS_FILE:join(dir,'aws-credentials')}
    const noCreds=await checkAccess({env:missing,ssh:()=>{},telegram:()=>{}}); assert.equal(noCreds.sqs,false)
})
