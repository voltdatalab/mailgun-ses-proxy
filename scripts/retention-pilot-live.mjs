// Fixed live adapters, imported only by the pilot worker. The generator
// publishes with link/no-replace; keep the FD open until unlink to avoid
// deleting a replaced inode. Never sweep a failed/foreign publication.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants as F, fsyncSync, fstatSync, linkSync, lstatSync, openSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { privateBytes } from './retention-routine.mjs'
import { ghostStateSha256 } from '../service/newsletter-retention-ghost-state.mjs'
const generator = fileURLToPath(new URL('./newsletter-retention-ghost-snapshot.mjs',import.meta.url))
function check(ok) { if (!ok) throw new Error('pilot_worker_failed') }
export function ghostSource(root, pins, spawn = spawnSync) {
    let owned
    function cleanup() {
        if (!owned) return
        const {file,fd,dev,ino} = owned
        try {
            const st = lstatSync(file)
            check(st.isFile() && st.nlink === 1 && st.dev === dev && st.ino === ino)
            unlinkSync(file)
        } finally { closeSync(fd); owned = undefined }
    }
    return { pins, cleanup, async collect() {
        cleanup()
        const file = join(root,'RUNNING','BATCH',randomUUID()+'.json'), start = Date.now()
        const out = spawn('/opt/nucleo-retention/bin/node',[generator,pins.campaignSha256,file],{
            cwd:'/', env:{PATH:'/usr/bin:/bin',LANG:'C'},stdio:['ignore','pipe','pipe'],encoding:'utf8',
            shell:false,timeout:35_000,killSignal:'SIGKILL',maxBuffer:16_384})
        check(!out.error && !out.signal && out.status === 0 && out.stderr === '')
        const {bytes,fd,dev,ino} = privateBytes(file,8*1024*1024); owned = {file,fd,dev,ino}
        try {
            const snap = JSON.parse(bytes), at = Date.parse(snap.readAtUtc)
            check(snap.version === 1 && snap.campaignSha256 === pins.campaignSha256 && snap.serverUuid === pins.serverUuid &&
                snap.databaseName === pins.databaseName && at >= start-60_000 && at <= Date.now() &&
                Object.keys(pins.expected).every(k => snap.totals[k] === pins.expected[k]))
            const receipt = {state:'snapshot_written',totals:snap.totals,ghostStateSha256:ghostStateSha256(pins,snap)}
            check(out.stdout === JSON.stringify(receipt)+'\n')
            return file // executor opens and strictly validates the file again, including its scope digest
        } catch { cleanup(); throw new Error('ghost_mismatch') }
    }}
}
// Pin the tighter wall-clock boundary ONCE onto the parent's monotonic
// timeline. Re-read wall time locally on use: a forward step may revoke work
// sooner; a backward step must never extend the original useful deadline.
export function pilotWindow({day,expiresMs,deadlineMs,nowMs,utcNow = Date.now}) {
    const at = nowMs(), wall = utcNow(), midnight = Date.parse(day+'T00:00:00.000Z') + 86_400_000
    check(Number.isSafeInteger(expiresMs) && Number.isFinite(at) && Number.isFinite(deadlineMs) &&
        Number.isSafeInteger(wall) && new Date(wall).toISOString().slice(0,10) === day)
    const end = Math.min(midnight, expiresMs)
    const until = Math.min(deadlineMs, at + (end-wall))
    check(at < until)
    return {deadlineMs:until, authorized() {
        const current = utcNow()
        return Number.isSafeInteger(current) && current >= wall && current < end
    }}
}
// All inherited descriptors must still name their exact private object. A
// missing/replaced claim or lock is NOT evidence that the worker can continue.
export function workerControl(root,day,claimFd,batchFd) {
    const claim = join(root,'PILOT-NIGHT-'+day), lock = join(root,'RUNNING','BATCH'), pause = join(root,'PAUSE')
    let started = false
    const launched = claim+'.started'
    function lease() {
        for (const [file,fd,dir] of [[claim,claimFd,false],[lock,batchFd,true]]) {
            const s = lstatSync(file), bound = fstatSync(fd)
            check(s.dev === bound.dev && s.ino === bound.ino && s.uid === process.geteuid() &&
                (dir ? s.isDirectory() : s.isFile() && s.nlink === (started ? 2 : 1) && s.size === 0) && (s.mode & 0o7777) === (dir ? 0o700 : 0o600))
        }
        if (started) {
            const other = lstatSync(launched), bound = fstatSync(claimFd)
            check(other.isFile() && other.dev === bound.dev && other.ino === bound.ino)
        }
    }
    return {
        // An internal child started by hand with reopened old descriptors still
        // cannot replay. link() creates the permanent second name of the SAME
        // empty claim inode exactly once, even across a crash before any DB call.
        start() {
            check(!started && new Date().toISOString().slice(0,10) === day); lease()
            linkSync(claim,launched); started = true
            const fd = openSync(root,F.O_RDONLY|F.O_DIRECTORY|F.O_NOFOLLOW); try {fsyncSync(fd)} finally {closeSync(fd)}
            lease()
        },
        isPaused:async () => {
            lease()
            if (lstatSync(pause,{throwIfNoEntry:false}) !== undefined) return true
            // An expired lease must never masquerade as a verified PAUSE latch.
            check(new Date().toISOString().slice(0,10) === day); return false
        },
        pause:async () => {
            try { closeSync(openSync(pause,F.O_WRONLY|F.O_CREAT|F.O_EXCL|F.O_NOFOLLOW,0o600)) } catch (e) { if(e.code !== 'EEXIST') throw e }
            const fd = openSync(root,F.O_RDONLY|F.O_DIRECTORY|F.O_NOFOLLOW); try {fsyncSync(fd)} finally {closeSync(fd)}
        },
    }
}
export function freshPilotGate({pool,env,root,approval,control,observe,telemetry}) {
    return async () => {
        const stop = reason => ({ok:false,reason,waits:null,backlog:null})
        if (await control.isPaused()) return stop('paused')
        // Sample telemetry AFTER the potentially slow DB/SQS query; never
        // reuse a cached green sample or substitute the queue count for backlog.
        const op = await observe(pool,approval.proxy.siteId,{env})
        // A lock refusal from the pinned SQL read is sufficient to stop; don't
        // lose it to a later telemetry timeout or imply we collected a gauge.
        if (op.ok === false && op.reasons?.includes('lock_error')) return stop('lock_error')
        const t = await telemetry({root,approval})
        if (await control.isPaused()) return stop('paused')
        if (t.ok !== true) return t
        if (op.ok !== true) return {...t,ok:false,reason:op.reasons?.includes('recent_batches') ? 'ingestion' :
            op.reasons?.includes('database_unavailable') ? 'telemetry' : 'queue'}
        return t
    }
}
