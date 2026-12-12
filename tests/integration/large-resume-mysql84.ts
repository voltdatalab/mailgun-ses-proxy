/** Called only by the hosted MySQL 8.4.7 socket harness for EACH collation. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { underResumeLease } from '../../scripts/retention-pilot-resume-lock.mjs'
import { resumePausedPilot } from '../../scripts/retention-pilot-resume.js'
import { runRoutine } from '../../scripts/retention-routine.mjs'
import { suspendLargeJournal } from '../../service/newsletter-retention-large-journal.js'
import { assertFixture } from './large-mysql84-fixture.js'
import { observe, seedPilot, type ExecutorFixture } from './large-executor-mysql84.js'
const hash = (s:string) => createHash('sha256').update(s).digest('hex')
export async function exerciseManualResume(f:ExecutorFixture) {
    for (const scenario of ['clean','writer-drift','before-cas-latch-loss','after-cas-latch-loss','post-commit-drift'] as const) {
        const s = await seedPilot(f,'resume-'+scenario,[3,3,3,3,3])
        const initial = await s.run(1,f.restricted.client()); assert.equal(initial.committedParts,1)
        const w=f.restricted.client(), r=f.restricted.client(), root=await mkdtemp(join(f.dir,'manual-resume-'))
        try {
            for (const db of [w,r]) {
                await assertFixture({...f,user:f.restricted.user},{db,database:f.database})
                const [row]=await db.$queryRaw<{c:string;v:string}[]>`SELECT @@collation_connection AS c, VERSION() AS v`
                assert.equal(row.c,f.collation); assert.match(row.v,/^8\.4\.7(?:-|$)/)
            }
            await suspendLargeJournal(w,s.plan,0); const before=await s.read()
            assert.equal(before.state,'suspended'); assert.equal(before.stateVersion,1); assert.equal(before.receipts.length,1)
            const pause=join(root,'PAUSE'); await writeFile(pause,'',{flag:'wx',mode:0o600}); const latch=await stat(pause)
            const filter={where:{id:{startsWith:s.batchId+'-'}},orderBy:{id:'asc' as const}}
            const source=()=>Promise.all([f.observer.newsletterBatch.findMany(filter),f.observer.newsletterMessages.findMany(filter),
                f.observer.newsletterErrors.findMany(filter),f.observer.newsletterNotifications.findMany(filter)])
            const original=await source(), ghost=s.ghost, approval={proxy:{siteId:s.scope.siteId,databaseName:f.database,serverUuid:f.uuid},
                ghost:{databaseName:ghost.pins.databaseName,serverUuid:ghost.pins.serverUuid},counts:s.expected,ghostTotals:ghost.pins.expected,
                planSha256:s.plan.planSha256,campaignSha256:s.scope.campaignSha256,manifestSha256:s.scope.manifestSha256,
                stateVersion:before.stateVersion,committedParts:1,receiptSha256:hash(JSON.stringify(before.receipts))}
            assert(s.manifestFile); const manifestBytes=await readFile(s.manifestFile)
            let updates=0, writers=0, readerProofs=0
            const alterSource = async () => {
                const changed = await f.db.newsletterErrors.updateMany({where:{id:s.E[0].id},data:{toEmail:'changed@example.invalid'}})
                assert.equal(changed.count,1)
            }
            const writer=observe(w,async (_tx,sql,issue)=>{
                assert(!/^(?:DELETE|INSERT|REPLACE)\b/i.test(sql))
                if (/^UPDATE\b/i.test(sql)) { assert.match(sql,/^UPDATE NewsletterRetentionLargeJournal SET status = \?, stateVersion = stateVersion \+ 1 /); updates++ }
                const result=await issue()
                if (scenario==='after-cas-latch-loss' && /^UPDATE\b/i.test(sql)) {
                    assert.equal(result,1); await rename(pause,pause+'.moved') // real uncommitted CAS must roll back
                }
                return result
            },async ()=>{
                writers++
                // After the initial RR reader AND Ghost, before writer BEGIN.
                if (scenario==='writer-drift') await alterSource()
                if (scenario==='before-cas-latch-loss') await rename(pause,pause+'.moved')
            })
            const reader=observe(r,async (_tx,sql,issue)=>{
                assert(!/^(?:UPDATE|DELETE|INSERT|REPLACE)\b/i.test(sql)); if (/^SELECT \* FROM NewsletterRetentionLargeJournal /.test(sql)) readerProofs++
                return issue()
            },async ()=>{ if (scenario==='post-commit-drift' && updates===1) await alterSource() })
            const attempt=(a:typeof approval,label:string)=>underResumeLease(root,hash(label),async (guard:()=>void)=>
                resumePausedPilot({writer,reader,approval:a,ghost,guard,manifestBytes}))
            for (const [i,bad] of [{stateVersion:3},{committedParts:0},{receiptSha256:hash('wrong')},{manifestSha256:hash('wrong')},
                {planSha256:hash('wrong')},{campaignSha256:hash('wrong')},{counts:{...s.expected,M:0}}].entries()) {
                await assert.rejects(attempt({...approval,...bad},`refusal-${i}`)); assert.deepEqual(await s.read(),before)
            }
            assert.equal(writers,0); assert.equal(updates,0); assert.deepEqual(await source(),original)
            readerProofs=0
            if (scenario.endsWith('latch-loss')) {
                await assert.rejects(attempt(approval,scenario)); assert.equal(writers,1); assert.equal(readerProofs,1)
                assert.equal(updates,Number(scenario==='after-cas-latch-loss')); assert.deepEqual(await s.read(),before)
                assert.deepEqual(await source(),original); await assert.rejects(stat(pause),{code:'ENOENT'})
                assert.equal((await stat(pause+'.moved')).ino,latch.ino)
                assert((await stat(join(root,'RUNNING','BATCH'))).isDirectory()) // unsafe lease stays fenced
            } else if (scenario==='post-commit-drift') {
                await assert.rejects(attempt(approval,scenario)); assert.equal(writers,1); assert.equal(updates,1); assert.equal(readerProofs,2)
                assert.deepEqual(await s.read(),{...before,state:'open',stateVersion:2,nextOrdinal:2})
                assert.equal((await source())[2].find(e=>e.id===s.E[0].id)?.toEmail,'changed@example.invalid')
            } else if (scenario==='writer-drift') {
                await assert.rejects(attempt(approval,'drift')); assert.equal(updates,0); assert.equal(writers,1)
                assert.equal(readerProofs,1); assert.deepEqual(await s.read(),before)
                assert.equal((await source())[2].find(e=>e.id===s.E[0].id)?.toEmail,'changed@example.invalid')
            } else {
                const receipt=await attempt(approval,'reviewed-consent')
                assert.deepEqual(receipt,{state:'open_verified',stateVersion:2,committedParts:1,pausePresent:true}); assert.equal(readerProofs,2)
                const after=await s.read(); assert.deepEqual(after,{...before,state:'open',stateVersion:2,nextOrdinal:2})
                await assert.rejects(attempt(approval,'reviewed-consent')); await assert.rejects(attempt(approval,'already-open'))
                assert.equal(writers,1); assert.equal(updates,1); assert.deepEqual(await source(),original)
                // Header is open, but even an explicit next nightly invocation stops at PAUSE before discovery/dispatch.
                const stopped=await Reflect.apply(runRoutine,undefined,[['nightly'],{RETENTION_MODE:'apply',RETENTION_LIMIT:'1',RETENTION_LARGE_PILOT:'1'},
                    {root,report:async()=>{},pilotWorker:()=>assert.fail('automatic dispatch')}]); assert.equal(stopped.status,'paused')
                assert.deepEqual(await s.read(),after); assert.deepEqual(await source(),original)
            }
            if (!scenario.endsWith('latch-loss')) { assert.equal((await stat(pause)).ino,latch.ino); assert.equal(await readFile(pause,'utf8'),'') }
        } finally { await Promise.all([w.$disconnect(),r.$disconnect()]) }
        console.log(`PASS manual resume case: ${scenario} (${f.collation})`)
    }
    console.log(`PASS manual resume: generation, residual, independent prefix readback, PAUSE retained (${f.collation})`)
}
