// Operational controller. Importing it (including --help) opens no clients.
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants as F, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPinnedGhostTotals } from './newsletter-retention-ghost-snapshot.mjs'
import { ghostStateSha256 } from '../service/newsletter-retention-ghost-state.mjs'
import { childTimeoutMs, socketTimeoutMs, workerBudgetMs, smallPilotNightBudgetMs } from '../service/newsletter-retention-campaign-budget.mjs'
import { campaignErrorFrom } from '../service/newsletter-retention-diagnostic.mjs'
import { discover, loadManifest, saveManifest } from './retention-discovery.mjs'
import { runBatch, runPilotBatch } from './retention-batch.mjs'

const ROOT = '/var/lib/nucleo-retention', BUN = '/opt/nucleo-retention/bin/bun'
const script = name => fileURLToPath(new URL(name, import.meta.url))
const snapshotScript = script('./newsletter-retention-ghost-snapshot.mjs'), singleScript = script('./newsletter-retention-single-campaign.ts')
const usage = `Usage: node scripts/retention-routine.mjs discover MANIFEST | simulate MANIFEST | apply MANIFEST | nightly
MANIFEST: a .json filename under ${ROOT}/manifests, or its absolute path.
nightly discovers a new manifest; RETENTION_MODE defaults to simulate. Only explicit apply enables deletion.
RETENTION_LIMIT: 1..100 campaigns (default 10). No automatic retries; RUNNING and PAUSE require operator reconciliation after an uncertain run.
Exact RETENTION_LARGE_PILOT=1 enables the pilot only in nightly apply; non-apply modes run the ordinary small path with a warning. Small campaigns keep RETENTION_LIMIT; then at most one separately approved existing large plan may run.`
const tables = ['batches','messages','errors','notifications'], totals = ['recipients','delivered','failed','opened']
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

const publicErrors = new Set(['invalid_arguments','invalid_configuration','credential_failed','unsafe_state','manifest_save_failed','manifest_load_failed',
    'retention_discovery_failed','discovery_budget_exceeded','report_failed','snapshot_cleanup_failed','routine_failed'])
class ReceiptFailure extends Error {
    constructor(reason, summary) { super(reason); this.summary = summary }
}
function check(ok, reason = 'invalid_configuration') { if (!ok) throw new Error(reason) }
const safeError = e => publicErrors.has(e?.message) ? e.message : 'routine_failed'
const exact = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj,k))
const matches = (v,re) => typeof v === 'string' && !/[\x00-\x1f\x7f]/.test(v) && re.test(v)

const invalidPilotFlag = flag => flag !== undefined && flag !== '0' && flag !== '1'
function command(argv, env, root) {
    const [action, file] = argv, nightly = action === 'nightly'
    check(nightly ? argv.length === 1 : ['discover','simulate','apply'].includes(action) && argv.length === 2, 'invalid_arguments')
    const mode = nightly ? env.RETENTION_MODE ?? 'simulate' : action
    check(!nightly || ['simulate','apply'].includes(mode), 'invalid_arguments')
    const dir = path.join(root,'manifests'), base = nightly ? `${new Date().toISOString().slice(0,10)}-${randomUUID()}.json` : path.basename(file)
    const manifest = path.join(dir,base)
    check(matches(base,/^[A-Za-z0-9][A-Za-z0-9._-]{0,155}\.json$/) && (nightly || file === base || file === manifest), 'invalid_arguments')
    const limit = env.RETENTION_LIMIT ?? '10'; check(matches(limit,/^(?:[1-9]\d?|100)$/), 'invalid_configuration')
    const flag = env.RETENTION_LARGE_PILOT
    const pilot = flag === '1' && mode === 'apply'
    check(!pilot || nightly) // a manual apply is not a pilot entrypoint
    const warning = invalidPilotFlag(flag) ? 'invalid_large_pilot_flag' : flag === '1' && !pilot ? 'large_pilot_requires_apply' : null
    return { action, mode, manifest, limit:Number(limit), pilot, warning }
}

// A real, non-replaceable path. A root-owned sticky temp root is safe for
// offline fixtures; the service path is constant, never taken from env/argv.
export function privateDir(dir, credential = false) {
    check(path.isAbsolute(dir) && realpathSync(dir) === dir, 'unsafe_state')
    let part = '/', fenced = false; const uid = process.geteuid()
    for (const name of dir.slice(1).split('/')) {
        part = path.join(part,name); const s = lstatSync(part)
        check(s.isDirectory() && [uid,0].includes(s.uid) && (fenced || !(s.mode & 0o022) || (s.uid === 0 && (s.mode & 0o1000))), 'unsafe_state')
        fenced ||= !(s.mode & 0o077)
        if (part === dir) check(credential ? !(s.mode & 0o077) : s.uid === uid && (s.mode & 0o7777) === 0o700, 'unsafe_state')
    }
}
export function privateBytes(file, max, credential = false) {
    const fd = openSync(file,F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK)
    let keep = false
    try {
        const s = fstatSync(fd), mode = s.mode & 0o7777
        check(s.isFile() && s.nlink === 1 && (s.uid === process.geteuid() || (credential && s.uid === 0)) &&
            (mode === 0o600 || (credential && mode === 0o400)) && s.size > 0 && s.size <= max)
        const buf = Buffer.alloc(s.size+1); let n = 0, got
        do { got = readSync(fd,buf,n,buf.length-n,null); n += got } while (got && n < buf.length)
        const end = fstatSync(fd); check(n === s.size && end.ctimeMs === s.ctimeMs && end.size === n)
        keep = !credential // pin the published inode until cleanup (no inode reuse)
        return { bytes:buf.subarray(0,n), fd, dev:s.dev, ino:s.ino }
    } finally { if (!keep) closeSync(fd) }
}
export function proxyOptions(env) { return fixedProxyOptions(env,'newsletter_retention','proxy-password') }
export function sealProxyOptions(env, writing) {
    return writing ? fixedProxyOptions(env,'newsletter_seal_writer','seal-writer-password') : fixedProxyOptions(env,'newsletter_seal_reader','seal-reader-password')
}
function fixedProxyOptions(env,user,credential) {
    const database = env.NUCLEO_PROXY_DATABASE_NAME
    check(matches(database,/^[a-zA-Z0-9_-]{1,64}$/))
    let password
    try {
        const dir = env.CREDENTIALS_DIRECTORY; privateDir(dir,true)
        const {bytes} = privateBytes(path.join(dir,credential),4096,true)
        try { password = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes).replace(/\r?\n$/,'') } finally { bytes.fill(0) }
        check(password.length > 0 && !/[\x00-\x1f\x7f]/.test(password))
    } catch { throw new Error('credential_failed') }
    return { host:'127.0.0.1', port:3306, user, database, password, connectionLimit:1, cachingRsaPublicKey:'/etc/nucleo-retention/proxy-rsa-public.pem',
        minimumIdle:0, connectTimeout:5000, acquireTimeout:5000, socketTimeout:socketTimeoutMs, multipleStatements:false, timezone:'Z' }
}
export function pins(env) {
    const proxy = {siteId:env.NUCLEO_SITE_ID,databaseName:env.NUCLEO_PROXY_DATABASE_NAME,serverUuid:env.NUCLEO_PROXY_SERVER_UUID}
    const ghost = {databaseName:env.NUCLEO_GHOST_DATABASE_NAME,serverUuid:env.NUCLEO_GHOST_SERVER_UUID}
    check(matches(proxy.siteId,/^[a-zA-Z0-9._-]{1,191}$/) && [proxy,ghost].every(p => matches(p.databaseName,/^[a-zA-Z0-9_-]{1,64}$/)) &&
        (matches(proxy.serverUuid,uuid) || matches(proxy.serverUuid,/^mariadb:\d{1,10}:[A-Za-z0-9._-]{1,253}$/)) && matches(ghost.serverUuid,uuid) &&
        (proxy.databaseName !== ghost.databaseName || proxy.serverUuid.toLowerCase() !== ghost.serverUuid.toLowerCase()))
    return {proxy,ghost}
}
function child(exe, args, env, timeout, spawn) {
    return spawn(exe,args,{cwd:'/',env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout,killSignal:'SIGKILL',maxBuffer:16384,shell:false})
}
// Accept only the child's own single, canonical JSON line. Never forward its
// raw stdout/stderr, driver exceptions or partially emitted receipts.
function line(wire) {
    try { const obj = JSON.parse(wire); return JSON.stringify(obj)+'\n' === wire ? obj : null } catch { return null }
}
function success(result) { return !result.error && !result.signal && result.status === 0 }
function campaignCallbacks({env, config, sql, pool, work, spawn, observe, onApply}) {
    const childEnv = { PATH:'/usr/bin:/bin', LANG:'C', NODE_ENV:'production',
        NUCLEO_SITE_ID:config.proxy.siteId, NUCLEO_PROXY_DATABASE_NAME:config.proxy.databaseName, NUCLEO_PROXY_SERVER_UUID:config.proxy.serverUuid,
        NUCLEO_GHOST_DATABASE_NAME:config.ghost.databaseName, NUCLEO_GHOST_SERVER_UUID:config.ghost.serverUuid,
        NUCLEO_PROXY_DATABASE_URL:`mysql://newsletter_retention:${encodeURIComponent(sql.password)}@127.0.0.1:${sql.port}/${sql.database}` }
    let owned, evidence
    function cleanup() {
        if (!owned) return
        const {file,fd,dev,ino} = owned
        try {
            const s = lstatSync(file)
            check(s.isFile() && s.dev === dev && s.ino === ino && s.nlink === 1)
            unlinkSync(file)
        } catch { throw new Error('snapshot_cleanup_failed') }
        finally { closeSync(fd); owned = undefined; evidence = undefined }
    }
    async function generate(c) {
        check(!owned)
        const file = path.join(work,`${randomUUID()}.json`), start = Date.now()
        const result = await child(process.execPath,[snapshotScript,c.campaignSha256,file],{ PATH:'/usr/bin:/bin', LANG:'C' },35000,spawn)
        if (!success(result)) {
            const err = line(result.stderr)
            if (!result.error && !result.signal && result.status === 1 && !result.stdout && err?.state === 'ghost_read_failed') throw new Error('ghost_read_failed')
            throw new Error('snapshot_generation_failed')
        }
        const receipt = line(result.stdout)
        check(exact(receipt,['state','totals','ghostStateSha256']) && receipt.state === 'snapshot_written','invalid_snapshot_receipt')
        const {bytes,fd,dev,ino} = privateBytes(file,8*1024*1024); owned = {file,fd,dev,ino}
        const snap = JSON.parse(bytes), at = Date.parse(snap.readAtUtc)
        check(snap.version === 1 && snap.campaignSha256 === c.campaignSha256 && snap.databaseName === config.ghost.databaseName &&
            snap.serverUuid === config.ghost.serverUuid && Number.isSafeInteger(at) && at >= start-60000 && at <= Date.now() &&
            exact(snap.totals,totals) && exact(receipt.totals,totals) && totals.every(k => snap.totals[k] === c.ghost[k] && receipt.totals[k] === c.ghost[k]),'ghost_mismatch')
        const state = ghostStateSha256(snap,snap); check(state === receipt.ghostStateSha256,'ghost_mismatch')
        return {file,campaign:c.campaignSha256,ghostStateSha256:state,ghostSnapshotSha256:createHash('sha256').update(bytes).digest('hex')}
    }
    return {
        cleanup,
        async gate(c) {
            try {
                evidence = await generate(c)
                // Observe both operational gates last, immediately before dispatch.
                const gate = await observe(pool,config.proxy.siteId,{env})
                if (gate.ok !== true) throw new Error(gate.reasons?.[0] ?? 'unknown_gate_result')
                return true
            } catch (error) { cleanup(); throw error }
        },
        async execute(c, mode) {
            try {
                check(evidence?.campaign === c.campaignSha256 && ['simulate','apply'].includes(mode))
                const args = ['--no-env-file',singleScript,c.campaignSha256,tables.map(k => c.counts[k]).join(','),totals.map(k => c.ghost[k]).join(','),'--ghost-snapshot',evidence.file]
                if (mode === 'apply') { args.push('--apply'); onApply() }
                const result = await child(BUN,args,childEnv,childTimeoutMs(c.counts, mode === 'apply'),spawn)
                if (!success(result)) {
                    if (!result.error && !result.signal && result.status === 1 && result.stdout === '') {
                        const err = campaignErrorFrom(line(result.stderr), c.counts.batches)
                        if (err) throw err
                    }
                    // stdout is receipt-only; even a well-formed refusal there is ambiguous.
                    throw new Error('execution_failed')
                }
                const receipt = line(result.stdout)
                const valid = result.stderr === '' && exact(receipt,['state','counts','ghostSnapshotSha256','ghostStateSha256']) &&
                    receipt.state === (mode === 'apply' ? 'committed_proxy_verified_ghost_pending' : 'preflight_ok') &&
                    exact(receipt.counts,tables) && tables.every(k => receipt.counts[k] === c.counts[k]) &&
                    receipt.ghostStateSha256 === evidence.ghostStateSha256 && receipt.ghostSnapshotSha256 === evidence.ghostSnapshotSha256
                return valid ? receipt : null // runBatch's typed invalid_receipt halt/latch
            } finally { cleanup() }
        },
        async postVerify(c, receipt) {
            try { return (await generate(c)).ghostStateSha256 === receipt.ghostStateSha256 } finally { cleanup() }
        },
    }
}

const live = {
    root: ROOT, spawn:spawnSync, discover, ghostTotals:readPinnedGhostTotals,
    openPool: async sql => (await import('mariadb')).default.createPool(sql),
    observe: async (...args) => (await import('./retention-ops.mjs')).operationalGate(...args),
    report: async summary => {
        const { sendTopicReport } = await import('./retention-ops.mjs')
        if (summary.mode !== 'pilot') return sendTopicReport(summary)
        return sendTopicReport((await import('./retention-pilot-dispatch.mjs')).pilotTopicSummary(summary))
    },
}
// Dependency injection is programmatic and offline only: CLI accepts no hooks,
// executable paths, credential values, DB URLs, state roots or transport overrides.
export async function runRoutine(argv, env = process.env, deps = live) {
    if (argv.length === 1 && argv[0] === '--help') return {help:usage}
    const {root} = deps, {action,mode,manifest,limit,pilot,warning} = command(argv,env,root)
    const work = path.join(root,'RUNNING'), pause = path.join(root,'PAUSE')
    const noDispatch = pilot ? {mode:'pilot',attempted:0,succeeded:0} : {mode}
    let locked = false, smallApplyInvoked = false, workFd, attemptedReport, small, pool, callbacks
    function checkRunning() {
        if (workFd === undefined) return
        const owner = fstatSync(workFd), named = lstatSync(work,{throwIfNoEntry:false})
        if (!named || !named.isDirectory() || owner.ino !== named.ino || owner.dev !== named.dev) {
            locked = false // not ours to unlink, even if the replacement is empty
            throw new Error('unsafe_state')
        }
    }
    function withWarning(s) { return warning ? {...s,warnings:{[warning]:1}} : s }
    function cleanupFailure() {
        // Reporting already happened under the lock. Never resend; retain exact
        // worker evidence in the private CLI record even if lock removal fails.
        const s = attemptedReport
        return new ReceiptFailure('unsafe_state',{...s,small,status:'halted',succeeded:0,pauseVerified:false,
            state:s.state === 'partial_verified' ? 'unknown' : s.state,
            reason:s.pilot?.status === 'halted' ? s.pilot.reason : 'pilot_execution_failed'})
    }
    async function report(summary) {
        check(!attemptedReport); summary = withWarning(summary); attemptedReport = summary
        try { await deps.report(summary) } catch {
            // The pilot batch handles its own confirmed or ambiguous dispatch.
            // Carry the small apply fact across both reports, not a gate count.
            if (locked && smallApplyInvoked) {
                try { closeSync(openSync(pause,F.O_CREAT|F.O_EXCL|F.O_NOFOLLOW|F.O_WRONLY,0o600)) }
                catch (err) { if (err.code !== 'EEXIST') locked = false /* retain RUNNING */ }
            }
            // Setup/discovery failures report from the outer catch, before a
            // batch exists to attach the original reason to the CLI failure.
            throw new ReceiptFailure('report_failed',summary)
        }
        return summary
    }
    try {
        privateDir(root)
        try { mkdirSync(work,{mode:0o700}); locked = true } catch (err) {
            if (err.code !== 'EEXIST') throw err
            return await report({status:'locked',reason:'lock_exists',...noDispatch})
        }
        if (pilot) {
            try { workFd = openSync(work,F.O_RDONLY|F.O_DIRECTORY|F.O_NOFOLLOW) }
            catch { locked = false; throw new Error('unsafe_state') }
        }
        const paused = () => lstatSync(pause,{throwIfNoEntry:false}) !== undefined
        if (paused()) return await report({status:'paused',reason:'pause_present',...noDispatch})
        // A nightly invocation cannot claim tomorrow after a long small phase.
        const utcNow = pilot ? deps.utcNow ?? Date.now : undefined
        const night = pilot ? new Date(utcNow()).toISOString().slice(0,10) : undefined
        const dir = path.dirname(manifest)
        try { mkdirSync(dir,{mode:0o700}) } catch (err) { if (err.code !== 'EEXIST') throw err }
        privateDir(dir)
        const config = pins(env), sql = proxyOptions(env)
        pool = await deps.openPool(sql)
        if (action === 'nightly' || action === 'discover') {
            const found = await deps.discover({proxy:pool,...config.proxy,ghostTotals:campaign => deps.ghostTotals(campaign,config.ghost)})
            if (paused()) return await report({status:'paused',reason:'pause_present',mode})
            saveManifest(manifest,found)
            if (action === 'discover') return await report({status:'completed',eligible:found.campaigns.length,
                skipped:found.skips.reduce((n,s) => n+s.count,0),skips:Object.fromEntries(found.skips.map(s => [s.reason,s.count]))})
        }
        const saved = loadManifest(manifest,config.proxy)
        callbacks = campaignCallbacks({env,config,sql,pool,work,spawn:deps.spawn,observe:deps.observe,onApply:() => { smallApplyInvoked = true }})
        // performance.now() starts at worker process startup, not after discovery.
        let smallPreflightLock = false
        const result = await runBatch({manifest:saved,mode,limit,pausePath:pause,lockPath:path.join(work,'BATCH'),...callbacks,
            deadlineMs:pilot ? smallPilotNightBudgetMs : workerBudgetMs, now:deps.now,discardPrepared:callbacks.cleanup,report,
            onPreflightLock:() => { smallPreflightLock = true }})
        if (!pilot || result.status !== 'completed') return withWarning(result)
        // A completed empty batch is healthy. Release every small resource (not RUNNING)
        // before opening the pilot lane. Never let a foreign work file or BATCH be reused.
        small = result
        callbacks.cleanup(); callbacks = undefined
        const smallPool = pool; pool = undefined; await smallPool.end()
        checkRunning(); check(readdirSync(work).length === 0,'unsafe_state')
        attemptedReport = undefined // separate topic receipt, still under the same lifecycle lock
        const large = await runPilotBatch({root, report, retainRunning:() => { locked = false }, now:deps.now, utcNow, night, smallApplyInvoked, smallPreflightLock, smallSkips:small.skips, checkLifecycle:checkRunning,
            execute:async ctx => {
                const invoke = deps.pilotWorker ?? (await import('./retention-pilot-dispatch.mjs')).dispatchPilot
                return invoke({...ctx,root,config,env:{...env,RETENTION_LIMIT:'1'}})
            }})
        return {...large,small}
    } catch (err) {
        if (!attemptedReport) await report({status:'halted',reason:safeError(err),mode})
        // A Telegram failure does not undo a commit. Preserve the sanitized
        // batch receipts for the private journal without attempting a resend.
        if (safeError(err) === 'report_failed') throw new ReceiptFailure('report_failed',small ? {...attemptedReport,small} : attemptedReport)
        if (attemptedReport?.mode === 'pilot' && attemptedReport.attempted === 1) throw cleanupFailure()
        if ((pilot || warning) && attemptedReport) throw new ReceiptFailure(safeError(err),attemptedReport)
        throw new Error(safeError(err))
    } finally {
        try { callbacks?.cleanup() } finally {
            try { if (pool) await pool.end() } finally {
                // Never delete an unrecognized file or stale lock to make progress.
                try { if (locked) {checkRunning(); rmdirSync(work)} } catch (error) {
                    if (attemptedReport?.mode === 'pilot' && attemptedReport.attempted === 1) throw cleanupFailure()
                    if (pilot && attemptedReport) throw new ReceiptFailure('unsafe_state',attemptedReport)
                    throw error
                } finally { if (workFd !== undefined) closeSync(workFd) }
            }
        }
    }
}
export async function runRoutineCli(argv, env = process.env, deps = live) {
    try {
        const result = await runRoutine(argv,env,deps); console.log(result.help ?? JSON.stringify(result))
        return result.help || result.status === 'completed' || (result.mode === 'pilot' && result.status === 'partial' && result.state === 'partial_verified') ? 0 : 1
    } catch (err) {
        const summary = err instanceof ReceiptFailure ? err.summary : undefined
        const warnings = !summary && invalidPilotFlag(env.RETENTION_LARGE_PILOT) ? {invalid_large_pilot_flag:1} : undefined
        console.error(JSON.stringify({status:'halted',reason:safeError(err),summary,warnings})); return 1
    }
}
if (import.meta.main) {
    process.umask(0o077)
    process.exitCode = await runRoutineCli(process.argv.slice(2))
}
