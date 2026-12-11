// Read-only Linux adapter. No collector, DB, subprocess, env/path override or bootstrap.
// PROVISIONING / PRODUCER CONTRACT (requirements, NOT installed infrastructure):
// Root approves exactly one run/plan/campaign and original four-table counts.
// Hash each private document's literal bytes; scopeSha256 hashes compact UTF-8
// JSON.stringify(approval.scope) without LF. No basename, SQL, cutoff, plan,
// sample, threshold or signing key is accepted from stdin, env or a state dir.
// Source-of-truth owners attest off-worker: release promotion signs off exact
// package bytes + installed immutable tree + independent acceptance evidence;
// restore verifier decrypts THAT ciphertext in isolation, verifies membership,
// scope, manifest and actual B/M/E/N counts. Root publishes their receipts only
// after verification, baseline/restore first and approval last. No withdrawal,
// repository checkout, snapshot of unrelated campaigns, or mere backup intent.
// Use a trusted local Linux mount/namespace with no writable aliases, hostile
// mounts, permissive ACLs, fd delegation or shared UIDs/capabilities. Group is
// a dedicated read-only evidence group. Neither worker nor producer is root;
// worker cannot replace policy, observer code/inputs, or published samples.
// Do not rotate/promote a release or reuse an approval runId across activations.
// The observer independently verifies the systemd worker invocation, proxy/tenant,
// approved clock epoch, upstream read positions and stream completeness. Never
// trust a run ID, zero, watermark or measured value from the retention worker.
//
// newsletter-pilot-metrics/v1, all UTC times integer Unix ms. Per operation
// (create=proxy admission of a message through persistence/handoff; send=one
// attempted provider send through result), measure elapsed monotonic ms for ALL
// completed attempts including errors/retries, newsletter and transactional for
// that exact site/proxy. No test traffic. Group by completion time in the trailing
// (end-300s,end] window. n=actual attempts, p95/p99=nearest rank, positive ms.
// Bounds are independently approved maxima for those two statistics across normal
// complete 5-min windows with the SAME instrumentation/population; baseline n is
// the smallest per-window n. Sparse or uninstrumented nights cannot dispatch.
// sourceId identifies that instrumented population AND the lock collector; any
// deployment/counter restart requires a new epoch, never a reset to a quiet zero.
// interval=(fromMs,endMs]: waits counts ALL newly observed row/metadata lock-wait
// episodes on the pinned proxy DB (including waits not attributable to a tenant,
// conservatively across DB clients). Count 1205/1213 statement results separately.
// Include preexisting active waits in frame 1. Do NOT poll instantaneous waiters
// and call an empty poll zero events. cumulative is the sum since run start, not
// a global server counter/current waiter gauge. No unseen interval or dropped
// event allowed. Complete includes upstream late-event watermark for every source
// and full latency-window coverage, not just successful publication of this file.
// backlogRows is an independent POINT-IN-TIME gauge at backlogAtMs=endMs:
// sum of all remaining eligible newsletter B/M/E/N rows on this tenant/proxy,
// all campaigns including newly eligible arrivals and remaining rows under open
// seals; rolling strict 90-day age on parents + children, excluding ambiguous
// ownership/transactional traffic. Same versioned selection at both endpoints;
// a truncated discovery page, rows deleted, seal size, SQS or a running total
// is not the gauge. If coverage cannot be established, do not publish green.
// The report computes start minus end; a negative net decrease is valid.
//
// One append-only frame sequence per run (startMs fixed, zero-based totals before
// frame 1, contiguous 1..30s intervals, latest <=10s old). Use ~1s publication
// for gates: each requires a *new* end watermark >= the request, within 4s.
// Monotonic-ms source clock origin is paired with startMs; tolerance 1s, no
// backward clocks. Sample binds exact approval bytes, source IDs, counter epoch,
// site/proxy and independently verified systemd INVOCATION_ID. Missing producer,
// baseline, receipt, trustworthy scope, clocks or adequate traffic = NO dispatch.
import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { campaignFits } from '../service/newsletter-retention-campaign-budget.mjs'

const ROOT = '/var/lib/nucleo-retention', ETC = '/etc/nucleo-retention/pilot'
const SAMPLE = '/var/lib/nucleo-retention-observer/pilot/samples.json', OPT = '/opt/nucleo-retention'
const F = fs.constants, dirFlags = F.O_DIRECTORY | F.O_NOFOLLOW | F.O_RDONLY
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const count = n => Number.isSafeInteger(n) && n >= 0
const positive = n => count(n) && n > 0
const validHex = (s,n) => typeof s === 'string' && s.length === n && !/[^0-9a-f]/.test(s)
const digest = s => validHex(s,64)
const token = s => typeof s === 'string' && s.length > 0 && s.length <= 191 && !/[^a-zA-Z0-9._:-]/.test(s)
function check(ok) { if (!ok) throw new Error('pilot_evidence_invalid') }
function keys(o, names) {
    const list = names.split(' ')
    check(o && Object.getPrototypeOf(o) === Object.prototype && Object.keys(o).length === list.length && list.every(k => Object.hasOwn(o,k)))
}
function freeze(o) { if (o && typeof o === 'object') { for (const v of Object.values(o)) freeze(v); Object.freeze(o) } return o }
const tables = ['B','M','E','N'], ghostKeys = ['recipients','delivered','failed','opened']
const routes = ['create','send'], counters = ['waits','errno1205','errno1213']
const WINDOW = 300_000, AGE = 10_000, MAX_RUN = 3_600_000, DAY = 86_400_000
const handles = new WeakMap(), usedInvocations = new Set()

// Every link is opened relative to the preceding verified directory FD. No sticky,
// service-owned or writable ancestor exceptions. Only the sample's immediate
// parent belongs to the independently pinned writer. Atomic publish: new inode,
// fsync, rename in that directory, fsync directory. Never mutate a published inode.
function secureBytes(file, { uid = 0, modes = [0o440], max = 16384, writerDir = false, privateDir = true, metadataOnly = false } = {}) {
    let d = fs.openSync('/', dirFlags), f
    try {
        function directory(s, owner, leaf) {
            check(s.isDirectory() && s.uid === owner && !(s.mode & 0o7022) && (!leaf || !privateDir || (s.mode & 0o7777) === 0o750))
        }
        directory(fs.fstatSync(d),0,false)
        const parts = dirname(file).slice(1).split('/')
        for (const [i,part] of parts.entries()) {
            const leaf = i === parts.length - 1
            const n = fs.openSync(`/proc/self/fd/${d}/${part}`,dirFlags); fs.closeSync(d); d = n
            directory(fs.fstatSync(d), leaf && writerDir ? uid : 0, leaf)
        }
        const target = `/proc/self/fd/${d}/${basename(file)}`
        f = fs.openSync(target,F.O_RDONLY | F.O_NONBLOCK | F.O_NOFOLLOW)
        const st = fs.fstatSync(f,{bigint:true})
        check(st.isFile() && st.uid === BigInt(uid) && modes.includes(Number(st.mode & 0o7777n)) && st.nlink === 1n && st.size > 0n && st.size <= BigInt(max))
        check(typeof st.ctimeNs === 'bigint'); if (metadataOnly) return
        const buf = Buffer.alloc(Number(st.size) + 1); let n = 0, got
        do { got = fs.readSync(f,buf,n,buf.length-n,null); n += got } while (got && n < buf.length)
        const end = fs.fstatSync(f,{bigint:true}), named = fs.lstatSync(target,{bigint:true})
        check(n === Number(st.size) && end.ctimeNs === st.ctimeNs && end.size === st.size && named.ino === st.ino && named.dev === st.dev && named.ctimeNs === st.ctimeNs)
        return buf.subarray(0,n)
    } finally { if (f !== undefined) fs.closeSync(f); fs.closeSync(d) }
}
// All JSON documents are UTF-8 compact JSON.stringify + LF (key order chosen by
// producer, immutable thereafter). Reject duplicate keys, alternate number syntax,
// lossy UTF-8, trailing records etc.; hashes cover exactly those bytes, LF included.
function document(bytes) {
    const o = JSON.parse(bytes)
    check(bytes.equals(Buffer.from(JSON.stringify(o)+'\n'))); return o
}
function readDoc(file, opts) { const bytes = secureBytes(file,opts); return { data:document(bytes), sha:hash(bytes) } }
function binding(a,env,proxy,ghost) {
    const s = a.scope
    keys(s,'proxy ghost planSha256 manifestSha256 campaignSha256 counts ghostTotals')
    keys(s.proxy,'siteId databaseName serverUuid'); keys(s.ghost,'databaseName serverUuid')
    for (const [obj,pin,name,k] of [[s.proxy,proxy,'NUCLEO_SITE_ID','siteId'],[s.proxy,proxy,'NUCLEO_PROXY_DATABASE_NAME','databaseName'],
        [s.proxy,proxy,'NUCLEO_PROXY_SERVER_UUID','serverUuid'],[s.ghost,ghost,'NUCLEO_GHOST_DATABASE_NAME','databaseName'],[s.ghost,ghost,'NUCLEO_GHOST_SERVER_UUID','serverUuid']]) {
        check(token(obj[k]) && obj[k] === pin[k] && obj[k] === env[name])
    }
    check(s.proxy.databaseName !== s.ghost.databaseName || s.proxy.serverUuid.toLowerCase() !== s.ghost.serverUuid.toLowerCase())
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
    check(/^[A-Za-z0-9._-]{1,191}$/.test(s.proxy.siteId) && [s.proxy,s.ghost].every(p => /^[A-Za-z0-9_-]{1,64}$/.test(p.databaseName)) &&
        (uuid.test(s.proxy.serverUuid) || /^mariadb:\d{1,10}:[A-Za-z0-9._-]{1,253}$/.test(s.proxy.serverUuid)) && uuid.test(s.ghost.serverUuid))
    check([s.planSha256,s.manifestSha256,s.campaignSha256].every(digest))
    keys(s.counts,'B M E N'); keys(s.ghostTotals,'recipients delivered failed opened')
    const {B,M,E,N} = s.counts, g = s.ghostTotals
    check(tables.every(k => count(s.counts[k])) && B > 0 && B <= 256 && M+E+N <= 60_000 && M+E > 0)
    check(!campaignFits({batches:B,messages:M,errors:E,notifications:N}))
    check(positive(g.recipients) && g.recipients <= M+E && ghostKeys.every(k => count(g[k]) && g[k] <= g.recipients))
    return hash(JSON.stringify(s))
}
function quantiles(x) {
    keys(x,'n p95Ms p99Ms'); check(count(x.n) && x.n >= 100 && x.n <= 1_000_000 &&
        Number.isFinite(x.p95Ms) && x.p95Ms > 0 && Number.isFinite(x.p99Ms) && x.p99Ms >= x.p95Ms && x.p99Ms <= 3_600_000)
}
function policy(a,b,r,env,proxy,ghost,now,worker) {
    keys(a,'version decision runId startMs expiresMs releaseCommit buildSha256 baselineSha256 restoreSha256 backupSha256 producerUid sourceId backlogSourceId epochId scope')
    check(a.version === 1 && a.decision === 'authorize-single-campaign-pilot' && validHex(a.runId,32) && validHex(env.INVOCATION_ID,32) &&
        positive(a.startMs) && positive(a.expiresMs) && a.startMs <= now && now < a.expiresMs && a.expiresMs-a.startMs <= MAX_RUN &&
        validHex(a.releaseCommit,40) && [a.buildSha256,a.baselineSha256,a.restoreSha256,a.backupSha256].every(digest) &&
        positive(worker) && positive(a.producerUid) && a.producerUid < 4294967294 && a.producerUid !== worker &&
        token(a.sourceId) && token(a.backlogSourceId) && a.sourceId !== a.backlogSourceId && validHex(a.epochId,32))
    const scopeSha256 = binding(a,env,proxy,ghost)
    keys(b,'version metricVersion scopeSha256 releaseCommit sourceId backlogSourceId normalFromMs normalToMs windowMs create send')
    check(b.version === 1 && b.metricVersion === 'newsletter-pilot-metrics/v1' && b.scopeSha256 === scopeSha256 && b.releaseCommit === a.releaseCommit &&
        b.sourceId === a.sourceId && b.backlogSourceId === a.backlogSourceId && b.windowMs === WINDOW && positive(b.normalFromMs) &&
        positive(b.normalToMs) && b.normalToMs <= a.startMs && b.normalToMs - b.normalFromMs >= WINDOW && a.startMs-b.normalFromMs <= 30*DAY)
    for (const k of routes) { quantiles(b[k]); check(b[k].p99Ms <= 60_000) }
    keys(r,'version state coverage scopeSha256 backupSha256 completedMs restoredMs restoredCounts')
    check(r.version === 1 && r.state === 'encrypted-backup-restored-and-verified' && r.coverage === 'only-approved-campaign-all-four-tables' &&
        r.scopeSha256 === scopeSha256 && r.backupSha256 === a.backupSha256 && positive(r.completedMs) && positive(r.restoredMs) &&
        r.completedMs <= r.restoredMs && r.restoredMs <= a.startMs)
    keys(r.restoredCounts,'B M E N'); check(tables.every(k => r.restoredCounts[k] === a.scope.counts[k]))
}
function release(a) {
    // The promotion authority creates this receipt *inside* the physical release
    // only after independent artifact/tree/runtime verification. Never infer build
    // identity from a branch, SOURCE_COMMIT alone, or a worker-supplied digest.
    const dir = `${OPT}/releases/${a.releaseCommit}`
    const opts = {modes:[0o444], privateDir:false}
    for (const p of ['release','bin']) { const st = fs.lstatSync(`${OPT}/${p}`); check(st.isSymbolicLink() && st.uid === 0 && st.nlink === 1) }
    check(fileURLToPath(import.meta.url) === `${dir}/scripts/retention-pilot-inputs.mjs` &&
        fs.realpathSync('/proc/self/exe') === `${dir}/runtime/node` && fs.realpathSync(`${OPT}/bin/node`) === `${dir}/runtime/node` &&
        fs.readlinkSync(`${OPT}/release`) === `releases/${a.releaseCommit}` && fs.readlinkSync(`${OPT}/bin`) === 'release/runtime')
    const build = readDoc(`${dir}/PILOT_BUILD.json`,opts), v = build.data
    keys(v,'version acceptance sourceCommit artifactSha256 acceptanceSha256 applicationVersion nodeVersion bunVersion executorVersion')
    check(build.sha === a.buildSha256 && v.version === 1 && v.acceptance === 'reviewed-and-accepted' && v.sourceCommit === a.releaseCommit &&
        typeof v.applicationVersion === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(v.applicationVersion) && !/[\r\n]/.test(v.applicationVersion) &&
        v.applicationVersion === JSON.parse(secureBytes(`${dir}/package.json`,{...opts,max:64*1024})).version &&
        digest(v.artifactSha256) && digest(v.acceptanceSha256) && v.executorVersion === 'newsletter-retention/large-plan/header/v2' &&
        v.nodeVersion === process.version && typeof v.bunVersion === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v.bunVersion) && !/[\r\n]/.test(v.bunVersion) &&
        secureBytes(`${dir}/SOURCE_COMMIT`,opts).equals(Buffer.from(a.releaseCommit+'\n')))
    secureBytes(`${dir}/scripts/retention-pilot-inputs.mjs`,{...opts,metadataOnly:true,max:128*1024})
    secureBytes(`${dir}/runtime/node`,{...opts,metadataOnly:true,max:512*1024*1024,modes:[0o555]})
}
function readPolicy(root,env,proxy,ghost) {
    check(root === ROOT)
    const approval = readDoc(`${ETC}/approval.json`), a = approval.data
    const b = readDoc(`${ETC}/baseline.json`), r = readDoc(`${ETC}/restore.json`)
    check(b.sha === a.baselineSha256 && r.sha === a.restoreSha256)
    policy(a,b.data,r.data,env,proxy,ghost,Date.now(),process.geteuid()); release(a)
    return {sha:approval.sha,a,b:b.data}
}
export function loadPilotApproval({root,env,proxy,ghost}) {
    try {
        const {sha,a,b} = readPolicy(root,env,proxy,ghost)
        // A second load in this worker must not reset the replay/failure fence.
        check(!usedInvocations.has(env.INVOCATION_ID)); usedInvocations.add(env.INVOCATION_ID)
        const handle = freeze({...a.scope,backupSha256:a.backupSha256,runId:a.runId,expiresMs:a.expiresMs})
        // Retain only the nonsecret identity pins; never copy the process env into evidence.
        const pins = Object.fromEntries(['INVOCATION_ID','NUCLEO_SITE_ID','NUCLEO_PROXY_DATABASE_NAME','NUCLEO_PROXY_SERVER_UUID','NUCLEO_GHOST_DATABASE_NAME','NUCLEO_GHOST_SERVER_UUID'].map(k => [k,env[k]]))
        handles.set(handle,{sha,a,b,pins,wall:Date.now(),mono:performance.now(),len:0,prefix:null,failed:false}); return handle
    } catch { throw new Error('pilot_approval_invalid') }
}
const unavailable = () => ({ok:false,reason:'telemetry',waits:null,backlog:null})
function evaluate(doc,h,now,mono) {
    const {a,b} = h
    keys(doc,'version metricVersion approvalSha256 invocationId runId sourceId backlogSourceId epochId proxy originMonoMs frames')
    keys(doc.proxy,'siteId databaseName serverUuid')
    check(doc.version === 1 && doc.metricVersion === b.metricVersion && doc.approvalSha256 === h.sha && doc.invocationId === h.pins.INVOCATION_ID &&
        doc.runId === a.runId && doc.sourceId === a.sourceId && doc.backlogSourceId === a.backlogSourceId && doc.epochId === a.epochId &&
        Object.keys(a.scope.proxy).every(k => doc.proxy[k] === a.scope.proxy[k]) && count(doc.originMonoMs) &&
        now >= h.wall && mono >= h.mono && Math.abs((now-h.wall)-(mono-h.mono)) <= 1000 && now < a.expiresMs)
    // Full append-only coverage from the approved run boundary, not a rolling
    // last-N buffer. Verify skipped publications and the previously consumed prefix.
    const frames = doc.frames
    check(Array.isArray(frames) && frames.length > h.len && frames.length <= MAX_RUN/1000)
    let end = a.startMs, tick = doc.originMonoMs, totals = [0,0,0], latency = false
    const prefix = len => hash(JSON.stringify([doc.originMonoMs,frames.slice(0,len)]))
    if (h.len) check(prefix(h.len) === h.prefix)
    for (const [i,f] of frames.entries()) {
        keys(f,'seq fromMs endMs endMonoMs complete dropped windowFromMs create send interval cumulative backlogAtMs backlogRows')
        check(f.seq === i+1 && f.complete === true && f.dropped === 0 && f.fromMs === end && positive(f.endMs) && count(f.endMonoMs) &&
            f.endMs-f.fromMs >= 1000 && f.endMs-f.fromMs <= 30_000 && f.endMonoMs > tick &&
            Math.abs((f.endMonoMs-doc.originMonoMs)-(f.endMs-a.startMs)) <= 1000 && f.windowFromMs === f.endMs-WINDOW &&
            f.backlogAtMs === f.endMs && count(f.backlogRows))
        for (const k of routes) {
            quantiles(f[k]); check(f[k].n >= b[k].n) // approved minimum normal-window population, per route
            latency ||= f[k].p95Ms > b[k].p95Ms || f[k].p99Ms > b[k].p99Ms
        }
        keys(f.interval,'waits errno1205 errno1213'); keys(f.cumulative,'waits errno1205 errno1213')
        totals = counters.map((k,j) => {
            check(count(f.interval[k]) && count(f.cumulative[k]) && f.cumulative[k] === totals[j]+f.interval[k]); return f.cumulative[k]
        })
        end = f.endMs; tick = f.endMonoMs
    }
    check(end <= now && now-end <= AGE)
    const reason = totals[1] || totals[2] ? 'lock_error' : totals[0] ? 'lock_wait' : latency ? 'latency' : 'ok'
    h.len = frames.length; h.prefix = prefix(h.len); h.failed = reason !== 'ok'
    return {ok:reason === 'ok',reason,waits:totals[0],backlog:frames.at(-1).backlogRows}
}
export async function readPilotTelemetry({root,approval}) {
    const h = handles.get(approval)
    if (!h || h.failed || h.busy) return unavailable()
    h.busy = true
    try {
        // Revoke on removal, replacement with different bytes, expiry, release
        // switch or loss of protection. The handle is not a deserializable token.
        check(readPolicy(root,h.pins,h.a.scope.proxy,h.a.scope.ghost).sha === h.sha)
        const requestMs = Date.now(), entered = performance.now()
        check(requestMs >= (h.lastWall ?? h.wall) && entered >= (h.lastMono ?? h.mono))
        // A post-part/post-close watermark must include that dispatch. Wait only
        // for the next local atomic publication (no retries of SQL or dispatch).
        // Identical bytes can remain on disk between ticks, but cannot clear two
        // gates. Any observed replacement must advance the authenticated prefix.
        let lastSha = h.sampleSha, lastLen = h.len, lastPrefix = h.prefix, previousWall = requestMs, previousMono = entered
        for (;;) {
            const {data,sha} = readDoc(SAMPLE,{uid:h.a.producerUid,writerDir:true,max:4*1024*1024})
            const now = Date.now(), mono = performance.now()
            check(now >= previousWall && mono >= previousMono && now < h.a.expiresMs && mono-entered <= 4000 && Math.abs((now-h.wall)-(mono-h.mono)) <= 1000)
            previousWall = now; previousMono = mono
            if (sha !== lastSha) {
                const next = {...h,len:lastLen,prefix:lastPrefix}
                const result = evaluate(data,next,now,mono)
                lastSha = sha; lastLen = next.len; lastPrefix = next.prefix
                if (!result.ok || data.frames.at(-1).endMs >= requestMs) {
                    check(readPolicy(root,h.pins,h.a.scope.proxy,h.a.scope.ghost).sha === h.sha)
                    const wall = Date.now(), end = performance.now()
                    check(wall >= now && end >= mono && end-entered <= 4000 && wall < h.a.expiresMs && wall-data.frames.at(-1).endMs <= AGE &&
                        Math.abs((wall-h.wall)-(end-h.mono)) <= 1000)
                    Object.assign(h,{len:lastLen,prefix:lastPrefix,sampleSha:sha,lastWall:wall,lastMono:end,failed:!result.ok})
                    return result
                }
            }
            await sleep(200)
        }
    } catch { h.failed = true; return unavailable() } finally { h.busy = false }
}
