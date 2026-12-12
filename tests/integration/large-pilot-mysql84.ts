/** Hosted socket fixture only. Invoke through the pinned MySQL harness, never an ambient URL. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, fstatSync, readFileSync } from 'node:fs'
import type { Pool } from 'mariadb'
import { smallFixture } from './large-pilot-small-lane.js'
import { runRoutine } from '../../scripts/retention-routine.mjs'
import { discover } from '../../scripts/retention-discovery.mjs'
import { freshPilotGate, ghostSource, pilotWindow } from '../../scripts/retention-pilot-live.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPilotObserver, reportParts } from '../../scripts/retention-ops.mjs'
import { pilotTopicSummary } from '../../scripts/retention-pilot-dispatch.mjs'
import { suspendLargeJournal } from '../../service/newsletter-retention-large-journal.js'
import { runLargePilotNight, type PilotReport } from '../../service/newsletter-retention-large-pilot.js'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { PrismaClient } from '../../lib/generated/index.js'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { assertFixture } from './large-mysql84-fixture.js'
import { observe, seedPilot, type ExecutorFixture } from './large-executor-mysql84.js'
import { assertExactCiGrants } from './single-campaign-ci-grants.js'

type Seed = Awaited<ReturnType<typeof seedPilot>>
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const tables = ['B','M','E','N'] as const
type Table = typeof tables[number]
const total = (s: Seed) => tables.reduce((n,t) => n+s[t].length,0)

// Derive expected residual IDs from the original seed and the exact sealed prefix;
// never join through a possibly deleted parent, or trust the routine's own counters.
async function readPrefix(f: ExecutorFixture, s: Seed, n: number, arrival?: string) {
    const journal = await s.read(), parts = s.plan.parts.slice(0,n)
    assert.deepEqual(journal.plan,s.plan)
    assert.deepEqual(journal.receipts.map(p => [p.ordinal,p.partSha256,p.affectedRows]),
        parts.map(p => [p.ordinal,p.partSha256,p.rowCount]))
    const remaining = Object.fromEntries(tables.map(t => [t,new Set(s[t].map(row => row.id))])) as Record<Table,Set<string>>
    for (const part of parts) {
        const body: { table: Table; rows: string[][] } = JSON.parse(part.bodyJson)
        for (const [id] of body.rows) assert(remaining[body.table].delete(id))
    }
    if (arrival) remaining.N.add(arrival)
    const byId = { where: { id: { startsWith:s.batchId+'-' } }, select:{ id:true } }
    const db = f.observer
    const actual = await Promise.all([db.newsletterBatch.findMany(byId),db.newsletterMessages.findMany(byId),
        db.newsletterErrors.findMany(byId),db.newsletterNotifications.findMany(byId)])
    tables.forEach((t,i) => assert.deepEqual(actual[i].map(r => r.id).sort(),[...remaining[t]].sort()))
    return journal
}

async function checkGhostClose(s: Seed) {
    const closed = await s.read(), evidence = closed.finalEvidence
    assert.equal(closed.state,'closed'); assert.equal(closed.nextOrdinal,null); assert(evidence)
    // A routine may collect another fresh file after the close ACK. Match the actual
    // close evidence to a newly collected file, never just to a hash from the plan.
    const bytes = await Promise.all(s.files.slice(1).map(path => readFile(path)))
    const final = bytes.find(b => sha(b) === evidence.ghostFileSha256); assert(final)
    const snapshot = JSON.parse(final.toString())
    assert.equal(snapshot.readAtUtc,evidence.ghostReadAtUtc); assert(evidence.ghostReadAtUtc > evidence.proxyReadAtUtc)
    assert.equal(ghostStateSha256(s.ghost.pins,snapshot),evidence.ghostStateSha256)
    assert.equal(evidence.ghostStateSha256,s.scope.ghostStateSha256)
    assert.equal(evidence.receiptSha256,sha(JSON.stringify(closed.receipts)))
}

// Both execution clients must actually authenticate with exact grants and distinct
// physical sessions on this fixture, not run as the seed/independent oracle user.
async function checkClient(f: ExecutorFixture, db: PrismaClient) {
    await assertFixture({...f,user:f.restricted.user},{db,database:f.database})
    const [session] = await db.$queryRaw<{ id: bigint; c: string; version:string }[]>`
        SELECT CONNECTION_ID() AS id, @@collation_connection AS c, VERSION() AS version`
    assert.equal(session.c,f.collation); assert.match(session.version,/^8\.4\.7(?:-|$)/)
    const rows = await db.$queryRaw<Record<string,string>[]>`SHOW GRANTS`
    assertExactCiGrants(rows.map(row => Object.values(row)[0]),`${f.restricted.user}@localhost`,f.database)
    return session.id
}

type Trace = { active: number; peak: number; deleteAttempts:number; deletes: number[]; admissions: number[]; closed: number }
function tracedWriter(db: PrismaClient, trace: Trace, scenario: Scenario) {
    const observed = observe(db,async (_tx,sql,issue) => {
        const deleting = /^DELETE\s+(?:\w+\s+)?FROM\s+Newsletter/i.test(sql)
        if (deleting) trace.deleteAttempts++
        const result = await issue()
        if (deleting) {
            assert.equal(trace.active,1); trace.deletes.push(Number(result))
            if (scenario === 'slow' && trace.deletes.length === 1) await sleep(2_100) // real DELETE and locks, before COMMIT
        }
        if (sql.includes("SET status = 'closed'")) { assert.equal(result,1); trace.closed++; if (scenario === 'budget') await sleep(2_100) }
        return result
    })
    // Include transaction acquisition and COMMIT ACK in the concurrency bound.
    return new Proxy(observed,{ get(target,key) {
        if (key === '$transaction') return async (...args: Parameters<typeof db.$transaction>) => {
            trace.peak = Math.max(trace.peak,++trace.active)
            try { return await target.$transaction(...args) } finally { trace.active-- }
        }
        return Reflect.get(target,key)
    } })
}
// Replace only the generator transport: the real live adapter checks its receipt,
// pins the private BATCH inode and unlinks it. Its contents come from a fresh RR
// Ghost query and must still pass the executor's own strict file reader.
function fixtureGhost(root:string, s:Seed, pins:Seed['ghost']['pins']) {
    let source:string | undefined
    const generate = (_exe:string, [script,campaign,file]:string[]) => {
        assert(source); assert(script.endsWith('/newsletter-retention-ghost-snapshot.mjs'))
        assert.equal(campaign,pins.campaignSha256); assert.equal(dirname(file),join(root,'RUNNING','BATCH'))
        copyFileSync(source,file,constants.COPYFILE_EXCL); source=undefined
        const snap = JSON.parse(readFileSync(file,'utf8'))
        return {status:0,stderr:'',stdout:JSON.stringify({state:'snapshot_written',totals:snap.totals,
            ghostStateSha256:ghostStateSha256(pins,snap)})+'\n'}
    }
    const live: ReturnType<typeof ghostSource> = Reflect.apply(ghostSource,undefined,[root,pins,generate])
    return {pins,cleanup:live.cleanup,collect:async () => { source=await s.ghost.collect(); return live.collect() }}
}

type Input = Parameters<typeof runLargePilotNight>[0]
type Context = { root:string; env:NodeJS.ProcessEnv; config:{ proxy:Input['proxyPins']; ghost:{ databaseName:string; serverUuid:string } };
    control:Input['control']; nowMs:() => number; deadlineMs:number; day:string; batchFd:number; claimFd:number }
type Scenario = 'before' | 'slow' | 'queue' | 'missing' | 'arrival' | 'budget' | 'clock' | 'small-red' | 'initial-ghost' | 'initial-residual' | 'initial-suspended' | 'expired'

async function controller(f: ExecutorFixture, s: Seed, scenario: Scenario, openPool: () => Pool) {
    const root = await mkdtemp(join(f.dir,'routine-')), creds = join(root,'creds'), reports: unknown[] = []
    const url = (name:string) => `https://sqs.us-east-1.amazonaws.com/123456789012/${name}`
    const env: NodeJS.ProcessEnv = { NODE_ENV:'test', AWS_REGION:'us-east-1', NEWSLETTER_QUEUE:url('a'), NEWSLETTER_NOTIFICATION_QUEUE:url('b'),
        TRANSACTIONAL_NOTIFICATION_QUEUE:url('c'), RETENTION_MODE:'apply', RETENTION_LIMIT:'1', RETENTION_LARGE_PILOT:'1',
        NUCLEO_SITE_ID:s.scope.siteId, NUCLEO_PROXY_DATABASE_NAME:f.database, NUCLEO_PROXY_SERVER_UUID:f.uuid,
        NUCLEO_GHOST_DATABASE_NAME:f.ghostTarget.database, NUCLEO_GHOST_SERVER_UUID:f.uuid, CREDENTIALS_DIRECTORY:creds }
    await mkdir(creds,{mode:0o700})
    // proxyOptions still validates the legacy credential file; only the confined
    // restricted socket factory can provide an actual connection in this suite.
    await writeFile(join(creds,'proxy-password'),'not-an-account\n',{mode:0o400,flag:'wx'})
    const initialWall = Date.UTC(2025,0,1,1)
    const handoff = { expiresMs:initialWall+600_000, planSha256:s.plan.planSha256, manifestSha256:s.scope.manifestSha256, campaignSha256:s.scope.campaignSha256,
        proxy:{ siteId:s.scope.siteId,databaseName:f.database,serverUuid:f.uuid }, counts:s.expected,
        ghost:{ databaseName:s.ghost.pins.databaseName, serverUuid:s.ghost.pins.serverUuid }, ghostTotals:s.ghost.pins.expected }
    const handoffFile = join(root,'fixture-approval.json'), bytes = JSON.stringify(handoff)+'\n'
    await writeFile(handoffFile,bytes,{mode:0o600,flag:'wx'})
    let wall = initialWall, started = performance.now(), clockOffset = 0, calls = 0, arrivals = 0, blocked = 0
    const trace:Trace = { active:0,peak:0,deleteAttempts:0,deletes:[],admissions:[],closed:0 }
    const arrivalId = s.batchId+'-late-arrival', outsideId = 'untargeted-'+s.batchId
    const initialSmall = 'small-'+s.batchId
    if (scenario === 'budget' || scenario === 'small-red') {
        const toEmail = 'first-small@example.invalid'
        await f.ghostTarget.db.$executeRaw`INSERT INTO FixtureGhostRecipients (batchId,digest) VALUES (${initialSmall},${sha(toEmail)})`
        await f.db.$transaction(async tx => {
            if (scenario === 'small-red') {
                const recent = 'recent-'+s.batchId
                await tx.newsletterBatch.create({data:{id:recent,batchId:recent,siteId:s.scope.siteId,fromEmail:toEmail,contents:'{}'}}) // DB default CURRENT_TIMESTAMP
            }
            await tx.newsletterBatch.create({data:{...s.B[0],id:initialSmall,batchId:initialSmall,fromEmail:toEmail,contents:'{}'}})
            await tx.newsletterErrors.create({data:{...s.E[0],id:initialSmall+'-err',newsletterBatchId:initialSmall,messageId:initialSmall+'-ses',toEmail,formatedContents:'{}',error:'{}'}})
        })
    }
    let discovery = 0
    const deps = { root, utcNow:() => wall, now:() => clockOffset + performance.now()-started,
        discover, openPool: async () => { discovery++; return openPool() },
        ...smallFixture(f,root,s.scope.siteId,env,[initialSmall,outsideId]),
        report:async (summary: {mode:string;reason:string|null;status:string}) => {
            assert(existsSync(join(root,'RUNNING')))
            const wire = JSON.stringify(summary)+'\n', file = join(root,`report-${reports.length}.json`)
            await writeFile(file,wire,{mode:0o600,flag:'wx'})
            assert.equal((await stat(file)).mode & 0o777,0o600); assert.equal(await readFile(file,'utf8'),wire)
            assert(!wire.includes(s.batchId) && !wire.includes(s.scope.campaignSha256) && !wire.includes('@example.invalid'))
            if (summary.mode === 'pilot') {
                const [text] = reportParts(pilotTopicSummary(summary))
                assert(text.startsWith('Núcleo retention\nmode=pilot '))
                assert(!text.includes(s.batchId) && !text.includes(s.scope.campaignSha256) && !text.includes('@example.invalid'))
                if (['approval_invalid','ghost_mismatch','plan_suspended','sealed_residual_drift'].includes(summary.reason ?? '')) {
                    assert(text.includes(`reason=${summary.reason} `))
                    if (summary.status === 'skipped') assert(text.includes('parts=0 rows=0 ') && text.includes('writeDispatched=false'))
                }
                if (summary.reason === 'pilot_night_claimed') assert.equal(text,
                    'Núcleo retention\nmode=pilot status=halted reason=pilot_night_claimed attempted=0 succeeded=0')
            }
            reports.push(JSON.parse(wire))
        },
        pilotWorker:async (ctx:Context) => {
            ++calls
            assert.equal(ctx.root,root); assert.deepEqual(ctx.env,{...env,RETENTION_LIMIT:'1'})
            const previous = reports.at(-1) as {mode:string;status:string;succeeded:number;receipts:{campaignSha256:string;ghostVerified:boolean}[]}
            assert.equal(previous.mode,'apply'); assert.equal(previous.status,'completed')
            if (scenario === 'budget' && calls === 1) {
                assert.equal(previous.succeeded,1); assert.equal(previous.receipts[0].campaignSha256,sha(initialSmall)); assert(previous.receipts[0].ghostVerified)
                assert.equal(await f.observer.newsletterBatch.count({where:{id:initialSmall}}),0)
                assert.equal(await f.observer.newsletterErrors.count({where:{newsletterBatchId:initialSmall}}),0)
                assert.deepEqual(await f.observer.$queryRaw`SELECT status FROM NewsletterRetentionLargeJournal WHERE siteId=${s.scope.siteId} AND batchId=${initialSmall}`, [{status:'small_done'}])
            }
            assert.deepEqual(ctx.config.proxy,handoff.proxy)
            assert.deepEqual(ctx.config.ghost,{ databaseName:s.ghost.pins.databaseName, serverUuid:s.ghost.pins.serverUuid })
            const claim = await stat(join(root,'PILOT-NIGHT-'+ctx.day))
            assert.equal(claim.ino,fstatSync(ctx.claimFd).ino); assert.equal(claim.mode & 0o777,0o600)
            assert.equal((await stat(join(root,'RUNNING','BATCH'))).ino,fstatSync(ctx.batchFd).ino)
            assert.equal((await stat(handoffFile)).mode & 0o777,0o600)
            const received = await readFile(handoffFile); assert.equal(sha(received),sha(bytes))
            const input:typeof handoff = JSON.parse(received.toString())
            assert(s.manifestFile); assert.equal((await stat(s.manifestFile)).mode & 0o777,0o600)
            assert.equal(sha(await readFile(s.manifestFile)),input.manifestSha256)
            const w = f.restricted.client(), r = f.restricted.client(), gatePool = openPool(), ghost = fixtureGhost(root,s,{...input.ghost,campaignSha256:input.campaignSha256,expected:input.ghostTotals})
            const sqs = {send:async (cmd:{input:{QueueUrl:string}}) => {
                const name = cmd.input.QueueUrl.split('/').at(-1); assert(name)
                if (scenario === 'missing' && name === 'a') throw Error('fixture SQS unavailable')
                const busy = scenario === 'queue' ? trace.deletes.length === 1 : scenario === 'before' && trace.admissions.length === 2
                const arn = 'arn:aws:sqs:us-east-1:123456789012:'
                return {Attributes:{QueueArn:arn+name,ApproximateNumberOfMessages:busy && name === 'a' ? '1' : '0',
                    ApproximateNumberOfMessagesNotVisible:'0',ApproximateNumberOfMessagesDelayed:'0',
                    ...(name.length === 1 ? {RedrivePolicy:JSON.stringify({deadLetterTargetArn:arn+name+'-dlq'})} : {})}}
            }}
            // Real pinned DB/lock observations; only SQS is a fixture transport.
            const observer = createPilotObserver(gatePool,input.proxy,{env,sqs})
            let ownWriter = true
            try {
                const [gateSession] = await gatePool.query('SELECT CONNECTION_ID() AS id, CURRENT_USER() AS account, @@collation_connection AS c')
                assert.deepEqual([gateSession.account,gateSession.c],[`${f.restricted.user}@localhost`,f.collation])
                assert.equal(new Set([await checkClient(f,w),await checkClient(f,r),gateSession.id].map(String)).size,3)
                const recheckBeforeWrite = () => sha(readFileSync(handoffFile)) === sha(bytes) && sha(readFileSync(s.manifestFile!)) === input.manifestSha256
                const gate = freshPilotGate({root,approval:input,control:ctx.control,recheck:recheckBeforeWrite,
                    observe:async () => {
                    // No external gate may execute under a writer transaction.
                    assert.equal(trace.active,0); if (blocked) { blocked++; assert.fail('gate retried after refusal') }
                    const done = trace.deletes.length; trace.admissions.push(done)
                    // Advance only the programmatic monotonic clock, after a real observed ACK.
                    // Exhaust admission headroom, not the useful deadline itself:
                    // the final Ghost/proxy/gate proof still has to finish in time.
                    if (scenario === 'clock' && done === 1) clockOffset=ctx.deadlineMs-180_000
                    if (scenario === 'budget' && done === 1 && !arrivals) {
                        const toEmail = 'unrelated@example.invalid'
                        await f.ghostTarget.db.$executeRaw`INSERT INTO FixtureGhostRecipients (batchId,digest) VALUES (${outsideId},${sha(toEmail)})`
                        await f.db.$transaction(async tx => {
                            await tx.newsletterBatch.create({data:{...s.B[0],id:outsideId,batchId:outsideId,fromEmail:toEmail,contents:'{}'}})
                            await tx.newsletterErrors.create({data:{...s.E[0],id:outsideId+'-err',newsletterBatchId:outsideId,
                                messageId:outsideId+'-ses',toEmail,formatedContents:'{}',error:'{}'}})
                        })
                        arrivals++
                    }
                    if (scenario === 'arrival' && done === 1 && !arrivals) {
                        const n = s.N[0]
                        await f.db.newsletterNotifications.create({data:{...n,id:arrivalId,notificationId:arrivalId,rawEvent:'{}'}})
                        arrivals++
                    }
                    const observation = await observer.observe()
                    if (!observation.ok) blocked++
                    return observation
                }})
                // The approval was valid at handoff; the independent wall clock is at its
                // exclusive end before the executor opens its first view. Use the same
                // authorization predicate as the live worker, not a prebuilt skip receipt.
                let approvalWall = wall
                const window = scenario === 'expired' ? pilotWindow({day:ctx.day,expiresMs:input.expiresMs,
                    nowMs:ctx.nowMs,deadlineMs:ctx.deadlineMs,utcNow:() => approvalWall}) : undefined
                if (window) { assert(window.authorized()); approvalWall = input.expiresMs; assert(!window.authorized()) }
                ownWriter = false // the executor consumes this lane; never retry its disconnect
                return await runLargePilotNight({writer:tracedWriter(w,trace,scenario),reader:r,proxyPins:ctx.config.proxy,
                    planSha256:input.planSha256,manifestSha256:input.manifestSha256,campaignSha256:input.campaignSha256,
                    expectedCounts:input.counts,ghost,control:ctx.control,gate,recheckBeforeWrite,nowMs:ctx.nowMs,deadlineMs:ctx.deadlineMs,...window})
            } finally { try { await observer.close(); ghost.cleanup() } finally { await Promise.all([ownWriter && w.$disconnect(),r.$disconnect(),gatePool.end()]) } }
        },
    }
    return { trace,arrivalId,outsideId,env,root,reports, calls:() => calls,discovery:() => discovery,blocked:() => blocked,
        nextNight:() => { wall+=86_400_000 }, run:async () => {
            started=performance.now(); clockOffset=0; const prior=reports.length
            // JS infers the CLI-only Telegram receipt type for report(); this sink writes only to the fixture root.
            const result = await Reflect.apply(runRoutine,undefined,[['nightly'],env,deps]) as {status:string;reason:string|null;mode:string;attempted:number;
                succeeded:number;skips?:Record<string,number>;small?:{attempted:number;succeeded:number;skips:Record<string,number>}} & Partial<Omit<PilotReport,'mode'|'status'|'reason'>>
            // Retain only sanitized aggregates in CI; the small receipt contains a campaign digest.
            const {status,reason,state,parts,rows,partWriterMaxMs,closeMs,waits,writeDispatched}=result
            console.log(`PILOT_OBSERVATION ${f.collation} ${scenario} ${JSON.stringify({status,reason,state,parts,rows,partWriterMaxMs,closeMs,waits,writeDispatched,
                small:result.small && {attempted:result.small.attempted,succeeded:result.small.succeeded,skips:result.small.skips}})}`)
            if (result.small) {
                const {small,...pilot}=result
                if (['closed','partial_verified'].includes(state ?? '')) console.log(`PILOT_NIGHT_REPORT ${f.collation} ${JSON.stringify(pilot)}`)
                assert.equal(reports.length,prior+2); assert.deepEqual(small,reports[prior]); assert.deepEqual(pilot,reports[prior+1])
            } else {assert.equal(reports.length,prior+1); assert.deepEqual(result,reports[prior])}
            assert(!existsSync(join(root,'RUNNING')))
            return result
        } }
}
export async function exerciseLargePilot(f: ExecutorFixture, openPool: () => Pool) {
    const completed = new Set<string>()
    const run = async (name:string, test:() => Promise<void>) => {
        assert(!completed.has(name))
        try { await test() } catch (error) { console.error(`FAIL pilot case: ${name} (${f.collation})`); throw error }
        completed.add(name); console.log(`PASS pilot case: ${name} (${f.collation})`)
    }
    await assertFixture(f,{db:f.observer,database:f.database})
    await run('small-ingestion-red-blocks-handoff',async () => {
        const s = await seedPilot(f,'small-red',[3,3,3,3,3]), c = await controller(f,s,'small-red',openPool)
        const original = await readPrefix(f,s,0), res = await c.run()
        assert.equal(res.small?.attempted,1); assert.equal(res.small?.succeeded,0); assert.equal(res.small?.skips.recent_batches,1)
        assert.equal(res.status,'skipped'); assert.equal(res.reason,'small_gate_blocked'); assert.equal(res.attempted,0)
        assert.equal(c.calls(),0); assert.equal(c.trace.deleteAttempts,0); assert.equal(c.trace.admissions.length,0)
        assert(!existsSync(join(c.root,'PILOT-NIGHT-2025-01-01')) && !existsSync(join(c.root,'PAUSE')))
        const smallId = 'small-'+s.batchId
        assert.equal(await f.observer.newsletterBatch.count({where:{id:smallId}}),1)
        assert.equal(await f.observer.newsletterErrors.count({where:{newsletterBatchId:smallId}}),1)
        assert.deepEqual(await readPrefix(f,s,0),original)
    })
    // Five parents is outside the whole-campaign policy even with just 35 rows.
    for (const [scenario,name] of [['before','queue-red-before-first-delete'],['queue','queue-between-parts'],
        ['missing','missing-signal-no-retry'],['arrival','arrival-suspends']] as const) {
        const s = await seedPilot(f,scenario,[3,3,3,3,3]), c = await controller(f,s,scenario,openPool)
        if (scenario === 'before') await run('default-off-legacy',async () => {
            delete c.env.RETENTION_LARGE_PILOT
            const res = await c.run()
            assert.equal(res.status,'completed'); assert.equal(res.succeeded,0); assert.deepEqual(res.skips,{not_eligible:1})
            assert.equal(c.discovery(),1); assert.equal(c.calls(),0); assert.equal(c.trace.admissions.length,0)
            assert(!existsSync(join(c.root,'PILOT-NIGHT-2025-01-01')))
            assert.equal((await readPrefix(f,s,0)).state,'open')
            c.env.RETENTION_LARGE_PILOT='1'
        })
        await run(name,async () => {
            const initial = await s.read()
            const p = await c.run(), n = scenario === 'queue' || scenario === 'arrival' ? 1 : 0
            assert.equal(p.mode,'pilot'); assert.equal(p.status,n ? 'halted':'skipped'); assert.equal(p.succeeded,0); assert.equal(p.writeDispatched,n !== 0)
            assert.equal(p.state,n ? 'suspended':'not_started'); assert.equal(p.pauseVerified,n !== 0)
            assert.equal(p.reason,({before:'queue',queue:'queue',missing:'gate_unavailable',arrival:'sealed_residual_drift'})[scenario])
            assert.equal(p.parts,n); assert.equal(p.rows,n ? s.plan.parts[0].rowCount : 0)
            if (scenario === 'before') assert.deepEqual(c.trace.admissions,[0,0]) // red AFTER the initial green and fresh Ghost
            assert.equal(p.closeMs,null); assert.equal(c.trace.closed,0); assert.equal(c.calls(),1)
            assert.deepEqual(c.trace.deletes,s.plan.parts.slice(0,n).map(p => p.rowCount))
            assert.equal(c.trace.deleteAttempts,n)
            assert.equal(c.blocked(),scenario === 'arrival' ? 0 : 1)
            assert.equal(existsSync(join(c.root,'PAUSE')),n !== 0)
            const before = await readPrefix(f,s,n,scenario === 'arrival' ? c.arrivalId : undefined)
            if (n) {
                assert.equal(before.state,'suspended'); assert.equal(before.nextOrdinal,null); assert.equal(before.finalEvidence,null)
                if (scenario === 'queue') assert.equal(p.prefixReconciled,true)
                c.nextNight(); assert.equal((await c.run()).status,'paused')
            } else {
                assert.deepEqual(before,initial); assert.equal(c.trace.peak,0)
                assert.equal((await c.run()).reason,'pilot_night_claimed')
            }
            assert.equal(c.calls(),1)
            assert.deepEqual(await s.read(),before)
        })
    }
    for (const [scenario,reason] of [['initial-residual','sealed_residual_drift'],['initial-ghost','ghost_mismatch'],
        ['initial-suspended','plan_suspended'],['expired','approval_invalid']] as const) {
        await run(`${scenario}-no-write`,async () => {
            const s = await seedPilot(f,scenario,[3,3,3,3,3]), c = await controller(f,s,scenario,openPool)
            const prefix = scenario === 'initial-suspended' ? 1 : 0
            if (prefix) {
                assert.equal((await s.run(1,f.restricted.client())).committedParts,1)
                const prior = await s.read(); await suspendLargeJournal(f.db,s.plan,prior.stateVersion)
            }
            const extra = scenario === 'initial-residual' ? c.arrivalId : undefined
            if (extra) await f.db.newsletterNotifications.create({data:{...s.N[0],id:extra,notificationId:extra,rawEvent:'{}'}})
            if (scenario === 'initial-ghost') {
                // Same totals, changed recipient identity in the independently pinned Ghost schema.
                const original = sha(s.M[0].id+'@example.invalid'), other = sha('changed-'+s.batchId)
                assert.equal(await f.ghostTarget.db.$executeRaw`UPDATE FixtureGhostRecipients SET digest=${other}
                    WHERE batchId=${s.batchId} AND digest=${original}`,1)
            }
            const prior = await readPrefix(f,s,prefix,extra), res = await c.run()
            assert.equal(prior.state,prefix ? 'suspended' : 'open')
            assert.deepEqual([res.mode,res.status,res.state,res.reason,res.attempted,res.succeeded],['pilot','skipped','not_started',reason,1,0])
            assert.deepEqual([res.writeDispatched,res.parts,res.rows,res.closeMs,res.pauseVerified],[false,0,0,null,false])
            assert.equal(c.trace.peak,0,'no executor writer transaction, including journal-only updates')
            assert.equal(c.trace.deleteAttempts,0); assert.equal(c.trace.closed,0); assert(!existsSync(join(c.root,'PAUSE')))
            assert.equal((await c.run()).reason,'pilot_night_claimed'); assert.equal(c.calls(),1)
            assert.deepEqual(await readPrefix(f,s,prefix,extra),prior)
        })
    }
    await run('red-before-dispatch-preserves-prior-prefix',async () => {
        const s = await seedPilot(f,'previous-prefix',[3,3,3,3,3])
        assert.equal((await s.run(1,f.restricted.client())).committedParts,1)
        const prior = await readPrefix(f,s,1), c = await controller(f,s,'before',openPool)
        const res = await c.run()
        assert.equal(res.state,'not_started'); assert.equal(res.reason,'queue'); assert.equal(res.status,'skipped')
        assert.deepEqual([res.parts,res.rows,res.writeDispatched,res.pauseVerified],[0,0,false,false])
        assert.deepEqual(c.trace.admissions,[0,0]); assert.equal(c.blocked(),1); assert.equal(c.trace.peak,0)
        assert.equal(prior.state,'open'); assert.deepEqual(await readPrefix(f,s,1),prior); assert(!existsSync(join(c.root,'PAUSE')))
    })
    await run('time-budget-safe-return',async () => {
        const s = await seedPilot(f,'clock',[3,3,3,3,3]), c = await controller(f,s,'clock',openPool)
        const res = await c.run()
        assert.equal(res.state,'partial_verified'); assert.equal(res.reason,'time_budget'); assert.equal(res.succeeded,0)
        assert.deepEqual([res.parts,res.rows,c.trace.deleteAttempts,c.calls()],[1,3,1,1])
        const journal = await readPrefix(f,s,1); assert.equal(journal.state,'open'); assert.equal(journal.nextOrdinal,2)
        assert.equal(journal.finalEvidence,null); assert(!existsSync(join(c.root,'PAUSE')))
    })
    await run('delete-writer-over-2s-suspends',async () => {
        const slow = await seedPilot(f,'slow',[3,3,3,3,3]), other = await controller(f,slow,'slow',openPool)
        const stopped = await other.run()
        assert.equal(stopped.reason,'delete_slow'); assert.equal(stopped.status,'halted'); assert.equal(stopped.state,'suspended')
        assert.equal(stopped.writeDispatched,true); assert.equal(stopped.prefixReconciled,true); assert.equal(stopped.pauseVerified,true)
        assert(stopped.partWriterMaxMs! > 2_000); assert.equal(stopped.parts,1); assert.equal(stopped.rows,slow.plan.parts[0].rowCount)
        assert.equal(other.trace.deleteAttempts,1); assert.equal(other.trace.closed,0); assert(existsSync(join(other.root,'PAUSE')))
        assert.equal((await readPrefix(f,slow,1)).state,'suspended')
    })
    // 7 rows under the first parent, then 99 whole 100-row parts: 9,907.
    // The next indivisible part would hit 10,007. The remainder is exactly 10,000
    // (including E/M/B), so both non-fitting and inclusive equality are tested.
    const s = await seedPilot(f,'budget',[3,19896]), c = await controller(f,s,'budget',openPool)
    assert.equal(total(s),19907)
    const n = 103, first = s.plan.parts.slice(0,n), rest = s.plan.parts.slice(n)
    assert.equal(first.reduce((a,p) => a+p.rowCount,0),9907); assert.equal(rest[0].rowCount,100)
    assert.equal(rest.reduce((a,p) => a+p.rowCount,0),10000)
    let prefix:Awaited<ReturnType<Seed['read']>>
    await run('serial-small-then-large-row-cap-partial',async () => {
        const p = await c.run()
        assert.equal(p.mode,'pilot'); assert.equal(p.status,'partial'); assert.equal(p.succeeded,0); assert.equal(p.attempted,1)
        assert.equal(p.state,'partial_verified'); assert.equal(p.reason,'row_budget'); assert.equal(p.parts,n); assert.equal(p.rows,9907)
        assert.deepEqual([p.backlogStart,p.backlogEnd,p.backlogNet],[null,null,null]); assert(p.partWriterMaxMs! > 0 && p.partWriterMaxMs! <= 2_000)
        assert.equal(p.waits,0); assert.equal(p.closeMs,null); assert(p.partP95Ms! > 0 && p.partMaxMs! >= p.partP95Ms!)
        assert.equal(c.trace.active,0); assert.equal(c.trace.peak,1); assert.equal(c.trace.closed,0)
        assert.deepEqual(c.trace.deletes,first.map(x => x.rowCount)); assert.equal(c.calls(),1); assert.equal(c.discovery(),1)
        assert.equal(c.trace.deleteAttempts,n)
        prefix = await readPrefix(f,s,n); assert.equal(prefix.state,'open'); assert.equal(prefix.nextOrdinal,n+1); assert.equal(prefix.finalEvidence,null)
        assert(!existsSync(join(c.root,'PAUSE'))); assert(s.files.length >= 3)
    })
    await run('same-night-no-dispatch',async () => {
        const prior = c.trace.admissions.length, files = s.files.length, res = await c.run()
        assert.equal(res.reason,'pilot_night_claimed'); assert.equal(res.small?.succeeded,1); assert.equal(res.attempted,0); assert.equal(res.succeeded,0)
        assert.equal(c.calls(),1); assert.equal(c.trace.admissions.length,prior); assert.equal(s.files.length,files)
        assert.deepEqual(await s.read(),prefix); assert.deepEqual(c.trace.deletes,first.map(x => x.rowCount))
    })
    await run('next-night-exact-close-over-2s',async () => {
        c.nextNight(); const p = await c.run()
        assert.equal(p.mode,'pilot'); assert.equal(p.status,'completed'); assert.equal(p.succeeded,1); assert.equal(p.attempted,1)
        assert.equal(p.state,'closed'); assert.equal(p.reason,'ok'); assert.equal(p.rows,10000); assert.equal(p.parts,rest.length)
        assert.deepEqual([p.backlogStart,p.backlogEnd,p.backlogNet],[null,null,null]); assert(p.partWriterMaxMs! > 0 && p.partWriterMaxMs! <= 2_000)
        assert.equal(p.waits,0); assert(p.closeMs! > 2_000 && p.partP95Ms! > 0 && p.partMaxMs! >= p.partP95Ms!)
        assert.equal(c.calls(),2); assert.equal(c.trace.active,0); assert.equal(c.trace.peak,1); assert.equal(c.trace.closed,1)
        assert.deepEqual(c.trace.deletes,s.plan.parts.map(x => x.rowCount))
        // Every pair of successive DELETEs was separated by a completed external gate.
        assert.deepEqual([...new Set(c.trace.admissions)],Array.from({length:s.plan.parts.length+1},(_,i) => i))
        const closed = await readPrefix(f,s,s.plan.parts.length); assert.deepEqual(closed.receipts.slice(0,n),prefix.receipts)
        await checkGhostClose(s); assert(!existsSync(join(c.root,'PAUSE')))
        assert.equal(c.trace.deleteAttempts,s.plan.parts.length)
        assert.equal(await f.observer.newsletterBatch.count({where:{id:c.outsideId}}),0)
    })
    assert.equal(completed.size,16); console.log(`PILOT_SUITE_PASS ${f.collation} ${completed.size}/16`)
}