// Fixed, root-owned private evidence. Root publishes the restored-backup receipt
// first and the single UTC-day approval last. No CLI/env path overrides.
import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { campaignFits } from '../service/newsletter-retention-campaign-budget.mjs'

const ROOT = '/var/lib/nucleo-retention', ETC = '/etc/nucleo-retention/pilot'
const OPT = '/opt/nucleo-retention'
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
const handles = new WeakMap(), usedInvocations = new Set()

// Open every link relative to the preceding root-owned verified directory FD.
function secureBytes(file, { modes = [0o440], max = 16384, privateDir = true, metadataOnly = false } = {}) {
    let d = fs.openSync('/', dirFlags), f
    try {
        function directory(s, leaf) {
            check(s.isDirectory() && s.uid === 0 && !(s.mode & 0o7022) && (!leaf || !privateDir || (s.mode & 0o7777) === 0o750))
        }
        directory(fs.fstatSync(d),false)
        const parts = dirname(file).slice(1).split('/')
        for (const [i,part] of parts.entries()) {
            const leaf = i === parts.length - 1
            const n = fs.openSync(`/proc/self/fd/${d}/${part}`,dirFlags); fs.closeSync(d); d = n
            directory(fs.fstatSync(d), leaf)
        }
        const target = `/proc/self/fd/${d}/${basename(file)}`
        f = fs.openSync(target,F.O_RDONLY | F.O_NONBLOCK | F.O_NOFOLLOW)
        const st = fs.fstatSync(f,{bigint:true})
        check(st.isFile() && st.uid === 0n && modes.includes(Number(st.mode & 0o7777n)) && st.nlink === 1n && st.size > 0n && st.size <= BigInt(max))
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
function binding(a,env,proxy,ghost,inspect = false) {
    const s = a.scope
    keys(s,inspect ? 'proxy ghost manifestSha256 campaignSha256 counts ghostTotals' : 'proxy ghost planSha256 manifestSha256 campaignSha256 counts ghostTotals')
    keys(s.proxy,'siteId databaseName serverUuid'); keys(s.ghost,'databaseName serverUuid')
    for (const [obj,pin,name,k] of [[s.proxy,proxy,'NUCLEO_SITE_ID','siteId'],[s.proxy,proxy,'NUCLEO_PROXY_DATABASE_NAME','databaseName'],
        [s.proxy,proxy,'NUCLEO_PROXY_SERVER_UUID','serverUuid'],[s.ghost,ghost,'NUCLEO_GHOST_DATABASE_NAME','databaseName'],[s.ghost,ghost,'NUCLEO_GHOST_SERVER_UUID','serverUuid']]) {
        check(token(obj[k]) && obj[k] === pin[k] && obj[k] === env[name])
    }
    check(s.proxy.databaseName !== s.ghost.databaseName || s.proxy.serverUuid.toLowerCase() !== s.ghost.serverUuid.toLowerCase())
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
    check(/^[A-Za-z0-9._-]{1,191}$/.test(s.proxy.siteId) && [s.proxy,s.ghost].every(p => /^[A-Za-z0-9_-]{1,64}$/.test(p.databaseName)) &&
        (uuid.test(s.proxy.serverUuid) || /^mariadb:\d{1,10}:[A-Za-z0-9._-]{1,253}$/.test(s.proxy.serverUuid)) && uuid.test(s.ghost.serverUuid))
    check((inspect || digest(s.planSha256)) && digest(s.manifestSha256) && digest(s.campaignSha256))
    keys(s.counts,'B M E N'); keys(s.ghostTotals,'recipients delivered failed opened')
    const {B,M,E,N} = s.counts, g = s.ghostTotals
    check(tables.every(k => count(s.counts[k])) && B > 0 && B <= 256 && M+E+N <= 60_000 && M+E > 0)
    check(!campaignFits({batches:B,messages:M,errors:E,notifications:N}))
    check(positive(g.recipients) && g.recipients <= M+E && ghostKeys.every(k => count(g[k]) && g[k] <= g.recipients))
    return hash(JSON.stringify(s))
}
function policy(a,r,env,proxy,ghost,day,now,worker) {
    keys(a,'version decision runId day startMs expiresMs releaseCommit buildSha256 restoreSha256 backupSha256 scope')
    check(a.version === 2 && a.decision === 'authorize-single-campaign-pilot' && validHex(a.runId,32) && validHex(env.INVOCATION_ID,32) &&
        typeof day === 'string' && day.length === 10 && /^\d{4}-\d{2}-\d{2}$/.test(day) && a.day === day &&
        positive(a.startMs) && positive(a.expiresMs) && a.startMs <= now && now < a.expiresMs && a.expiresMs-a.startMs <= 3_600_000 &&
        new Date(a.startMs).toISOString().slice(0,10) === day && new Date(a.expiresMs-1).toISOString().slice(0,10) === day &&
        validHex(a.releaseCommit,40) && [a.buildSha256,a.restoreSha256,a.backupSha256].every(digest) && positive(worker))
    const scopeSha256 = binding(a,env,proxy,ghost)
    restored(a,r,scopeSha256)
}
function restored(a,r,scopeSha256) {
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
function readPolicy(root,env,proxy,ghost,day) {
    check(root === ROOT)
    const {sha,data:a} = readDoc(`${ETC}/approval.json`), r = readDoc(`${ETC}/restore.json`)
    check(r.sha === a.restoreSha256)
    policy(a,r.data,env,proxy,ghost,day,Date.now(),process.geteuid()); release(a)
    return {sha,a}
}
export function loadPilotApproval({root,env,proxy,ghost,day}) {
    try {
        const {sha,a} = readPolicy(root,env,proxy,ghost,day)
        check(!usedInvocations.has(env.INVOCATION_ID)); usedInvocations.add(env.INVOCATION_ID)
        const handle = freeze({...a.scope,backupSha256:a.backupSha256,runId:a.runId,day:a.day,expiresMs:a.expiresMs})
        const pins = Object.fromEntries(['INVOCATION_ID','NUCLEO_SITE_ID','NUCLEO_PROXY_DATABASE_NAME','NUCLEO_PROXY_SERVER_UUID','NUCLEO_GHOST_DATABASE_NAME','NUCLEO_GHOST_SERVER_UUID'].map(k => [k,env[k]]))
        handles.set(handle,{sha,pins}); return handle
    } catch { throw new Error('pilot_approval_invalid') }
}
// Do not accept a deserialized handle; permanently revoke on changed bytes,
// missing evidence, loss of protection, release switch or authorization expiry.
export function recheckPilotApproval({root,approval}) {
    try {
        const h = handles.get(approval)
        check(h && readPolicy(root,h.pins,approval.proxy,approval.ghost,approval.day).sha === h.sha)
        return true
    } catch { handles.delete(approval); return false }
}

// A preparation authorization is not a NIGHT. Inspect needs no prior plan or
// backup. Record must carry the independently approved plan IN its scope, and
// trust precisely the same restored-backup binding later used by the nightly.
export function loadSealPolicy({root,mode,env,proxy,ghost}) {
    check(root === ROOT && (mode === 'inspect' || mode === 'record') && positive(process.geteuid()) && validHex(env.INVOCATION_ID,32))
    const inspect = mode === 'inspect'
    const current = () => {
        const {sha,data:a} = readDoc(`${ETC}/seal-${mode}.json`), now = Date.now()
        const fields = 'version decision releaseCommit buildSha256 startMs expiresMs batchId cutoffUtc scope'
        keys(a,inspect ? fields : fields+' restoreSha256 backupSha256')
        check(a.version === 1 && a.decision === (inspect ? 'inspect-v2-seal' : 'record-restored-v2-seal') &&
            positive(a.startMs) && positive(a.expiresMs) && a.startMs <= now && now < a.expiresMs && a.expiresMs-a.startMs <= 3600000 &&
            validHex(a.releaseCommit,40) && digest(a.buildSha256) && typeof a.batchId === 'string' && a.batchId.length > 0 &&
            Buffer.byteLength(a.batchId) <= 768 && !/[\p{Cs}\p{Cc}]/u.test(a.batchId) && hash(a.batchId) === a.scope.campaignSha256 &&
            typeof a.cutoffUtc === 'string' && new Date(a.cutoffUtc).toISOString() === a.cutoffUtc)
        const scopeSha256 = binding(a,env,proxy,ghost,inspect)
        const manifestBytes = secureBytes(`${ETC}/manifest.json`); check(hash(manifestBytes) === a.scope.manifestSha256)
        release(a)
        if (!inspect) {
            const r = readDoc(`${ETC}/restore.json`)
            check(digest(a.backupSha256) && r.sha === a.restoreSha256); restored(a,r.data,scopeSha256)
        }
        return {sha,a:freeze(a),manifestBytes}
    }
    const initial = current(), wall = Date.now(), mono = performance.now()
    return {...initial, guard() {
        check(current().sha === initial.sha && Date.now() >= wall && performance.now()-mono < initial.a.expiresMs-wall)
    }}
}

// Only the manual resume command opens the extra resume consent. Re-open the trust chain
// before and after the CAS; the consent digest also names its single-use claim.
export function loadResumePolicy({root,env,proxy,ghost}) {
    const current = () => {
        const {sha,a} = readPolicy(root,env,proxy,ghost,new Date(Date.now()).toISOString().slice(0,10))
        const {data:v,sha:claimSha256} = readDoc(`${ETC}/resume.json`)
        keys(v,'version decision approvalSha256 planSha256 stateVersion committedParts receiptSha256 startMs expiresMs')
        const now = Date.now()
        check(v.version === 1 && v.decision === 'resume-suspended-header-only' && v.approvalSha256 === sha &&
            v.planSha256 === a.scope.planSha256 && positive(v.stateVersion) && v.stateVersion < 2147483647 &&
            count(v.committedParts) && digest(v.receiptSha256) && positive(v.startMs) && positive(v.expiresMs) &&
            a.startMs <= v.startMs && v.startMs <= now && now < v.expiresMs && v.expiresMs <= a.expiresMs)
        const manifestBytes = secureBytes(`${ETC}/manifest.json`); check(hash(manifestBytes) === a.scope.manifestSha256)
        return {approval:freeze({...a.scope,stateVersion:v.stateVersion,committedParts:v.committedParts,receiptSha256:v.receiptSha256}),
            claimSha256,expiresMs:v.expiresMs,manifestBytes}
    }
    const initial = current(), wall = Date.now(), mono = performance.now()
    return {...initial, guard() {
        check(current().claimSha256 === initial.claimSha256 && Date.now() >= wall && performance.now()-mono < initial.expiresMs-wall)
    }}
}
