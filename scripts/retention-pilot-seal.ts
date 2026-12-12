// Manual only. The operator selects one fixed controller instance, never a URL,
// SQL string, executable, candidate receipt or path. The unit passes just its mode.
import { statSync, writeSync, openSync, closeSync, writeFileSync, fsyncSync, constants as F } from 'node:fs'
import { join } from 'node:path'
import type { Prisma, PrismaClient } from '../lib/generated/index.js'
import { readGhostSnapshotFile } from '../service/newsletter-retention-ghost-snapshot.js'
import { ghostStateSha256 } from '../service/newsletter-retention-ghost-state.mjs'
import { journalStorage, type JournalDatabase } from '../service/newsletter-retention-large-journal.js'
import { inspectPilotSeal, recordApprovedPilotSeal } from './retention-pilot-preseal.js'
import { bindPilotManifest } from './retention-pilot-manifest.js'
import { loadSealPolicy } from './retention-pilot-inputs.mjs'
import { ghostSource } from './retention-pilot-live.mjs'
import { underSealLease } from './retention-pilot-resume-lock.mjs'
import { pins, sealProxyOptions } from './retention-routine.mjs'

const ROOT = '/var/lib/nucleo-retention'
type Mode = 'inspect' | 'record'
type Config = ReturnType<typeof pins>
function check(ok: unknown): asserts ok { if (!ok) throw new Error('pilot_seal_refused') }
function unit(mode:Mode,env:NodeJS.ProcessEnv) {
    const dir = env.CREDENTIALS_DIRECTORY ?? ''
    check(new RegExp(`^/run/credentials/nucleo-retention-pilot-${mode}@[a-f0-9]{32}-seal-${mode}\\.service$`).test(dir) && !/[\r\n]/.test(dir))
    const ns = statSync('/proc/self/ns/net'), target = statSync('/run/netns/nucleo-retention-proxy')
    check(ns.dev === target.dev && ns.ino === target.ino)
}
async function openLane(env:NodeJS.ProcessEnv, writing:boolean, guard:()=>void) {
    const [{PrismaMariaDb},{PrismaClient}] = await Promise.all([import('@prisma/adapter-mariadb'),import('../lib/generated/index.js')])
    const sql = sealProxyOptions(env,writing), client:PrismaClient = new PrismaClient({adapter:new PrismaMariaDb(sql)})
    const db:JournalDatabase<Prisma.TransactionClient> = { $transaction(fn,options) {
        guard(); return client.$transaction(async tx => {
            const [r] = await tx.$queryRaw<{account:string;db:string;uuid:string;ro:bigint|number;iso:string}[]>`
                SELECT CURRENT_USER() AS account, DATABASE() AS db, @@server_uuid AS uuid, @@global.read_only AS ro, @@session.transaction_isolation AS iso`
            check(r && r.account === sql.user+'@127.0.0.1' && r.db === sql.database && r.uuid === env.NUCLEO_PROXY_SERVER_UUID &&
                Number(r.ro) === 0 && r.iso === 'REPEATABLE-READ')
            if (writing) {
                await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout=1, SESSION lock_wait_timeout=1`
                await tx.$queryRaw`SELECT ordinal FROM NewsletterRetentionLargeJournal LIMIT 0`
                await journalStorage(tx)
            }
            guard(); const out = await fn(tx); guard(); return out
        },options)
    }}
    return {db,close:()=>client.$disconnect()}
}
function receipt(root:string,digest:string,out:object) {
    const dir = openSync(root,F.O_DIRECTORY|F.O_NOFOLLOW|F.O_RDONLY)
    try {
        const fd = openSync(join(`/proc/self/fd/${dir}`,'PILOT-SEAL-'+digest+'.json'),F.O_WRONLY|F.O_NOFOLLOW|F.O_CREAT|F.O_EXCL,0o600)
        try { writeFileSync(fd,JSON.stringify(out)+'\n'); fsyncSync(fd) } finally { closeSync(fd) }
        fsyncSync(dir)
    } finally { closeSync(dir) }
}
const live = {root:ROOT,unit,policy:(mode:Mode,env:NodeJS.ProcessEnv,config:Config) => loadSealPolicy({root:ROOT,mode,env,...config}),
    lease:underSealLease,openLane,ghost:ghostSource,receipt}
// Offline fixture seam only; production argv/env cannot override dependencies.
export async function runSealCLI(argv:string[],env:NodeJS.ProcessEnv,fixture?:Partial<typeof live>) {
    const ops = {...live,...fixture}
    const [mode] = argv; check(argv.length === 1 && (mode === 'inspect' || mode === 'record'))
    ops.unit(mode,env)
    const p = ops.policy(mode,env,pins(env)), a = p.a, s = a.scope, root = ops.root
    const scope = {...s.proxy,batchId:a.batchId,cutoffUtc:a.cutoffUtc,campaignSha256:s.campaignSha256,
        manifestSha256:s.manifestSha256,expected:s.counts,partSize:100 as const}
    const ghost = ops.ghost(root,{...s.ghost,campaignSha256:s.campaignSha256,expected:s.ghostTotals})
    const manifestBytes = p.manifestBytes; check(manifestBytes instanceof Uint8Array)
    bindPilotManifest({manifestBytes,scope,ghost}) // before SSH, credentials, or DB
    const out = await ops.lease(root,p.sha,async (lease:()=>void) => {
        const guard = () => { lease(); p.guard() }
        const lanes = [] as Awaited<ReturnType<typeof openLane>>[]
        try {
            guard(); const path = await ghost.collect()
            const file = await readGhostSnapshotFile(path,ghost.pins), state = ghostStateSha256(ghost.pins,file.snapshot)
            guard(); const reader = await ops.openLane(env,false,guard); lanes.push(reader)
            const input = {manifestBytes,scope:{...scope,ghostStateSha256:state},proxy:reader.db,ghost:{pins:ghost.pins,path}}
            if (mode === 'inspect') return {...await inspectPilotSeal(input),ghostStateSha256:state}
            // No candidate lookup; only the explicitly authorized digest is passed.
            const writer = await ops.openLane(env,true,guard); lanes.push(writer)
            return {...await recordApprovedPilotSeal(input,writer.db,s.planSha256),ghostStateSha256:state}
        } finally {
            const r = await Promise.allSettled([...lanes.map(l => l.close()),Promise.resolve().then(()=>ghost.cleanup())]);
            check(r.every(o => o.status === 'fulfilled')); guard()
        }
    })
    p.guard(); ops.receipt(root,p.sha,out) // no success until resources and locks are released
}
if (import.meta.main) {
    process.umask(0o077)
    runSealCLI(process.argv.slice(2),process.env).catch(() => {
        writeSync(2,'{"state":"seal_halted","action":"reconcile_no_replay"}\n'); process.exitCode = 1
    })
}
