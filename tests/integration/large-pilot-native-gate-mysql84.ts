/** Invoked ONLY by the existing isolated MySQL 8.4 socket fixture. */
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Pool } from 'mariadb'
import { createPilotObserver } from '../../scripts/retention-ops.mjs'
import { freshPilotGate } from '../../scripts/retention-pilot-live.mjs'
import { assertExactCiGrants } from './single-campaign-ci-grants.js'
import { assertFixture } from './large-mysql84-fixture.js'
import type { ExecutorFixture } from './large-executor-mysql84.js'

export async function exerciseNativePilotGate(f:ExecutorFixture, openPool:()=>Pool) {
    await assertFixture(f,{db:f.observer,database:f.database})
    const pool=openPool(), contender=f.makeClient(), siteId='native-gate-fixture'
    const proxy={siteId,databaseName:f.database,serverUuid:f.uuid}
    const prefix='https://sqs.us-east-1.amazonaws.com/123456789012/', arn='arn:aws:sqs:us-east-1:123456789012:'
    const env={NUCLEO_SITE_ID:siteId,NUCLEO_PROXY_DATABASE_NAME:f.database,NUCLEO_PROXY_SERVER_UUID:f.uuid,
        AWS_REGION:'us-east-1',NEWSLETTER_QUEUE:prefix+'a',NEWSLETTER_NOTIFICATION_QUEUE:prefix+'b',TRANSACTIONAL_NOTIFICATION_QUEUE:prefix+'c'}
    let connections=0, reads=0
    const observer=createPilotObserver({async getConnection(){
        const conn=await pool.getConnection();connections++
        try {
            const [pin]=await conn.query('SELECT DATABASE() AS db, @@server_uuid AS uuid, @@socket AS sock, CURRENT_USER() AS account, @@collation_connection AS c')
            assert.deepEqual([pin.db,pin.uuid,pin.sock,pin.account,pin.c],[f.database,f.uuid,f.socketPath,`${f.restricted.user}@localhost`,f.collation])
            const rows:Record<string,string>[]=await conn.query('SHOW GRANTS')
            assertExactCiGrants(rows.map(row=>Object.values(row)[0]),pin.account,f.database)
            return conn
        } catch(e) {await conn.release();throw e}
    }},proxy,{env,sqs:{async send(cmd:{input:{QueueUrl:string}}){
        reads++;const q=cmd.input.QueueUrl.slice(prefix.length);assert.match(q,/^[abc](?:-dlq)?$/)
        return {Attributes:{QueueArn:arn+q,ApproximateNumberOfMessages:'0',ApproximateNumberOfMessagesNotVisible:'0',
            ApproximateNumberOfMessagesDelayed:'0',...(q.length===1?{RedrivePolicy:JSON.stringify({deadLetterTargetArn:arn+q+'-dlq'})}:{})}}
    }}})
    const gate=freshPilotGate({root:f.dir,approval:{proxy},control:{isPaused:async()=>false},recheck:()=>true,observe:observer.observe})
    let waiter:Promise<unknown> | undefined
    try {
        assert.deepEqual(await gate(),{ok:true,reason:'ok',waits:0})
        // Force one real wait from OTHER sessions; do not rely on an instantaneous
        // poll at the gate endpoint. Let both read-only locking statements finish
        // before the restricted gate measures the increase on its original session.
        await f.db.$transaction(async tx=>{
            const locked=await tx.$queryRaw<{id:string}[]>`SELECT id FROM FixtureKey WHERE parentId='unrelated' FOR UPDATE`
            assert.equal(locked.length,1)
            waiter=contender.$transaction(async other=>{
                const rows=await other.$queryRaw<{id:string}[]>`SELECT id FROM FixtureKey WHERE parentId='unrelated' FOR UPDATE`
                assert.deepEqual(rows,locked)
            },{timeout:15000})
            void waiter.catch(()=>{})
            const end=performance.now()+8000
            for (;;) {
                const [row]=await f.observer.$queryRaw<{Value:string}[]>`SHOW GLOBAL STATUS LIKE 'Innodb_row_lock_current_waits'`
                if (Number(row.Value)>0) break
                assert(performance.now()<end,'contender never waited');await sleep(20)
            }
        },{timeout:12000})
        await waiter
        assert.deepEqual(await gate(),{ok:false,reason:'lock_wait',waits:1})
        assert.equal(connections,1); assert.equal(reads,12)
        console.log(`PASS native pilot gate: restricted #40 grants, resolved row wait, six SQS targets (${f.collation})`)
    } finally {await observer.close();await Promise.allSettled([waiter]);await Promise.all([pool.end(),contender.$disconnect()])}
}
