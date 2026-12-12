// Exclusive with the routine controller. Only the two directories created here
// may be removed; the empty PAUSE inode and durable consent claim are never removed.
import { constants as F, openSync, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { privateDir } from './retention-routine.mjs'
function check(ok) { if (!ok) throw new Error('resume_lease_refused') }
export function underResumeLease(root, claimSha256, work) { return manualLease(root,claimSha256,work,true) }
export function underSealLease(root, claimSha256, work) { return manualLease(root,claimSha256,work,false) }
async function manualLease(root, claimSha256, work, resume) {
    check(typeof claimSha256 === 'string' && claimSha256.length === 64 && !/[^0-9a-f]/.test(claimSha256))
    privateDir(root)
    const running = join(root,'RUNNING'), batch = join(running,'BATCH'), pause = join(root,'PAUSE')
    const claim = join(root,(resume ? 'PILOT-RESUME-' : 'PILOT-SEAL-')+claimSha256), flags = F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK
    const handles = new Map(), uid = BigInt(process.geteuid())
    function pin(path, bits) {
        const fd = openSync(path,flags | bits,0o600); handles.set(path,{fd,st:fstatSync(fd,{bigint:true})}); return fd
    }
    function still(path) {
        const {st} = handles.get(path), named = lstatSync(path,{bigint:true})
        check(st.dev === named.dev && st.ino === named.ino && named.uid === uid)
        if (path === pause || path === claim) check(named.isFile() && named.nlink === 1n && named.size === 0n &&
            (named.mode & 0o7777n) === 0o600n && named.ctimeNs === st.ctimeNs)
        else check(named.isDirectory() && (named.mode & 0o7777n) === 0o700n)
    }
    let absentLatch = false
    function guard() {
        for (const path of handles.keys()) still(path)
        if (absentLatch) check(!lstatSync(pause,{throwIfNoEntry:false}))
    }
    try {
        const rootFd = pin(root,F.O_DIRECTORY)
        if (resume || lstatSync(pause,{throwIfNoEntry:false})) pin(pause,0)
        else absentLatch = true  // preparation preserves either original state
        guard()
        mkdirSync(running,{mode:0o700}); pin(running,F.O_DIRECTORY)
        mkdirSync(batch,{mode:0o700}); pin(batch,F.O_DIRECTORY); guard()
        fsyncSync(pin(claim,F.O_CREAT | F.O_EXCL)); fsyncSync(rootFd); guard()
        const out = await work(guard); guard(); return out
    } finally {
        // Missing/replaced latch or lease: do not clean a foreign directory. Leave
        // surviving locks for reconciliation. Never sweep a failed Ghost publication.
        try {
            guard()
            if (handles.has(batch)) rmdirSync(batch)
            if (handles.has(running)) { still(running); rmdirSync(running) }
            if (handles.has(pause)) still(pause)
        } finally { for (const {fd} of handles.values()) closeSync(fd) }
    }
}
