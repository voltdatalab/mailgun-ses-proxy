// Manual only. The nightly controller never imports or invokes this entry point.
import { createHash } from 'node:crypto'
import { statSync, writeSync } from 'node:fs'
import type { Prisma, PrismaClient } from '../lib/generated/index.js'
import { readGhostSnapshotFile } from '../service/newsletter-retention-ghost-snapshot.js'
import { ghostStateSha256 } from '../service/newsletter-retention-ghost-state.mjs'
import { ATTESTED_HEADER, verifyPlanHeader } from '../service/newsletter-retention-large-plan.js'
import { assertLargeResidual } from '../service/newsletter-retention-large-residual.js'
import { journalStorage, JournalCommitUnknown, readLargeJournalTx, resumeLargeJournal, type FinalGhostSource, type JournalDatabase } from '../service/newsletter-retention-large-journal.js'
import { bindPilotManifest } from './retention-pilot-manifest.js'
import { loadResumePolicy } from './retention-pilot-inputs.mjs'
import { ghostSource } from './retention-pilot-live.mjs'
import { underResumeLease } from './retention-pilot-resume-lock.mjs'
import { pins, proxyOptions } from './retention-routine.mjs'

type Tx = Prisma.TransactionClient
type Pins = FinalGhostSource['pins']
type Approval = { planSha256:string; manifestSha256:string; campaignSha256:string; proxy:{siteId:string;databaseName:string;serverUuid:string};
    ghost:Pick<Pins,'databaseName'|'serverUuid'>; counts:Record<'B'|'M'|'E'|'N',number>; ghostTotals:Pins['expected'];
    stateVersion:number; committedParts:number; receiptSha256:string }
const ROOT = '/var/lib/nucleo-retention', readBudget = {isolationLevel:'RepeatableRead' as const,maxWait:2000,timeout:118000}
function check(ok: unknown): asserts ok { if (!ok) throw new Error('manual_resume_refused') }

// Programmatic seam for the isolated fixture. CLI constructs two independent,
// restricted primary pools; never accepts a caller's factory, path or SQL.
export async function resumePausedPilot({writer,reader,approval:a,manifestBytes,ghost,guard}: {
    writer:PrismaClient; reader:PrismaClient; approval:Approval; manifestBytes:Uint8Array; ghost:FinalGhostSource; guard:()=>void
}) {
    guard(); check(writer !== reader && Number.isSafeInteger(a.stateVersion) && a.stateVersion > 0 &&
        ghost.pins.campaignSha256 === a.campaignSha256 && ghost.pins.databaseName === a.ghost.databaseName &&
        ghost.pins.serverUuid === a.ghost.serverUuid && (['recipients','delivered','failed','opened'] as const).every(k => ghost.pins.expected[k] === a.ghostTotals[k]))
    const writerIds = new Set<string>(), readerIds = new Set<string>()
    function lane(db:PrismaClient, writing:boolean): JournalDatabase<Tx> {
        return {async $transaction(fn, options) {
            guard(); check(options.isolationLevel === 'RepeatableRead')
            let entered = false, finished = false
            const result = await db.$transaction(async tx => {
                check(!entered); entered = true
                await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = 1, SESSION lock_wait_timeout = 1`
                const rows = await tx.$queryRaw<{id:bigint;ro:bigint|number;iso:string;db:string;uuid:string;mdl:bigint|number;lk:bigint|number}[]>`
                    SELECT CONNECTION_ID() AS id, @@global.read_only AS ro, @@session.transaction_isolation AS iso,
                    DATABASE() AS db, @@server_uuid AS uuid, @@session.lock_wait_timeout AS mdl, @@session.innodb_lock_wait_timeout AS lk`
                const s = rows[0], id = String(s?.id)
                check(rows.length === 1 && (s.ro === 0 || s.ro === BigInt(0)) && s.iso === 'REPEATABLE-READ' &&
                    (s.mdl === 1 || s.mdl === BigInt(1)) && (s.lk === 1 || s.lk === BigInt(1)) &&
                    s.db === a.proxy.databaseName && s.uuid === a.proxy.serverUuid && /^[1-9]\d*$/.test(id) && !(writing ? readerIds : writerIds).has(id))
                const seen = writing ? writerIds : readerIds; seen.add(id)
                guard(); const out = await fn(tx); guard(); finished = true; return out
            },options)
            check(finished); return result
        }}
    }
    async function proof(tx:Tx, open:boolean) {
        const s = await readLargeJournalTx(tx,a.planSha256)
        check(s && s.state === (open ? 'open' : 'suspended') && s.stateVersion === a.stateVersion + Number(open) && !s.finalEvidence)
        await journalStorage(tx)
        const {scope,domain} = verifyPlanHeader(s.plan.planSha256,s.plan.headerJson)
        check(domain === ATTESTED_HEADER && scope.partSize === 100 && scope.siteId === a.proxy.siteId && scope.databaseName === a.proxy.databaseName &&
            scope.serverUuid === a.proxy.serverUuid && scope.campaignSha256 === a.campaignSha256 && scope.manifestSha256 === a.manifestSha256 &&
            (['B','M','E','N'] as const).every(k => scope.expected[k] === a.counts[k]))
        bindPilotManifest({manifestBytes,scope,ghost})
        check(s.receipts.length === a.committedParts && createHash('sha256').update(JSON.stringify(s.receipts)).digest('hex') === a.receiptSha256)
        await assertLargeResidual(tx,s.plan,s.receipts.length)
        const times = await tx.$queryRaw<{at:Date}[]>`SELECT UTC_TIMESTAMP(3) AS at`
        check(times.length === 1 && times[0].at instanceof Date && times[0].at.getTime()-Date.parse(scope.cutoffUtc) >= 90*86400000)
        return {s,at:times[0].at,scope}
    }
    const reads = lane(reader,false), writes = lane(writer,true)
    const before = await reads.$transaction(tx => proof(tx,false),readBudget)
    guard(); const file = await readGhostSnapshotFile(await ghost.collect(),ghost.pins)
    check(Date.parse(file.readAtUtc) > before.at.getTime() && ghostStateSha256(ghost.pins,file.snapshot) === before.scope.ghostStateSha256)
    guard()
    const readback = () => reads.$transaction(tx => proof(tx,true),readBudget)
    try {
        await resumeLargeJournal(writes,before.s.plan,a.stateVersion,{prior:before.s,guard,prove:async tx => { await proof(tx,false) }})
    } catch (error) {
        // A visible new generation cannot turn a lost ACK into success. At most
        // one read-only observation, never replay, re-suspend, clear PAUSE or dispatch.
        if (error instanceof JournalCommitUnknown) { try { await readback() } catch { /* indeterminate */ } }
        throw error
    }
    const after = await readback(); guard()
    return {state:'open_verified' as const,stateVersion:after.s.stateVersion,committedParts:after.s.receipts.length,pausePresent:true as const}
}

async function main() {
    const env = process.env
    check(process.argv.length === 3 && process.argv[2] === 'resume' && /^\/run\/credentials\/nucleo-retention-pilot-resume@[0-9a-f]{32}-resume\.service$/.test(env.CREDENTIALS_DIRECTORY ?? '') &&
        !/[\r\n]/.test(env.CREDENTIALS_DIRECTORY ?? ''))
    const ns = statSync('/proc/self/ns/net'), target = statSync('/run/netns/nucleo-retention-proxy')
    check(ns.dev === target.dev && ns.ino === target.ino)
    const config = pins(env), policy = loadResumePolicy({root:ROOT,env,...config})
    return underResumeLease(ROOT,policy.claimSha256,async (paused:()=>void) => {
        const guard = () => { paused(); policy.guard() }
        guard()
        const [{PrismaMariaDb},{PrismaClient}] = await Promise.all([import('@prisma/adapter-mariadb'),import('../lib/generated/index.js')])
        const sql = proxyOptions(env), create = () => new PrismaClient({adapter:new PrismaMariaDb({...sql})})
        const manifestBytes = policy.manifestBytes; check(manifestBytes instanceof Uint8Array)
        const writer = create(), reader = create(), a = policy.approval
        const ghost = ghostSource(ROOT,{...a.ghost,expected:a.ghostTotals,campaignSha256:a.campaignSha256})
        try { return await resumePausedPilot({writer,reader,approval:a,manifestBytes,ghost,guard}) }
        finally {
            const closed = await Promise.allSettled([writer.$disconnect(),reader.$disconnect(),Promise.resolve().then(() => ghost.cleanup())])
            check(closed.every(r => r.status === 'fulfilled')); guard()
        }
    })
}
if (import.meta.main) {
    process.umask(0o077)
    main().then(out => writeSync(1,JSON.stringify(out)+'\n')).catch(() => {
        writeSync(2,'{"state":"resume_halted","action":"reconcile_no_replay"}\n'); process.exitCode = 1
    })
}
