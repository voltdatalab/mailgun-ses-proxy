// Only reached by the hosted test's module-scoped import hook. Re-root the
// authority filesystem, its uid and runtime path, NOT its validation or policy.
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join, relative } from 'node:path'
import { sealProxyOptions as fixedOptions } from '../../../scripts/retention-routine.mjs'
export { pins } from '../../../scripts/retention-routine.mjs'
export const host = {lanes:[], reads:[], mutations:[], writerGuards:[]}
export const commit='a'.repeat(40), release=`/opt/nucleo-retention/releases/${commit}`
const local = p => join(host.root,p)
export const {constants,readSync,closeSync}=fs
export function openSync(p,...a) {
    assert(p==='/' || p.startsWith('/proc/self/fd/')); return fs.openSync(p==='/'?local('/'):p,...a)
}
export function fstatSync(fd,options) {
    const s=fs.fstatSync(fd,options); assert(fs.readlinkSync('/proc/self/fd/'+fd).startsWith(host.root))
    s.uid=options?.bigint?0n:0; return s
}
export function lstatSync(p,options) {
    if(p.startsWith('/proc/self/fd/')) return fs.lstatSync(p,options)
    const s=fs.lstatSync(local(p),options); s.uid=0; return s
}
export const readlinkSync=p=>fs.readlinkSync(local(p))
export const realpathSync=p=>p==='/proc/self/exe'?release+'/runtime/node':'/'+relative(host.root,fs.realpathSync(local(p)))
export function fileURLToPath(url) {
    assert.equal(url,new URL('../../../scripts/retention-pilot-inputs.mjs',import.meta.url).href)
    return release+'/scripts/retention-pilot-inputs.mjs'
}
// Keep production roles, credentials, fixed loopback and lane/transaction checks.
// Only the independently pinned fixture RSA key and connection charset differ.
export function sealProxyOptions(env,writing) {
    const opts=fixedOptions(env,writing); host.lanes.push(writing?'writer':'reader')
    assert(['utf8mb4_0900_ai_ci','utf8mb4_unicode_ci','latin1_swedish_ci'].includes(host.collation))
    // Fail authentication/initialization if this physical session uses another
    // charset or collation: JSON_EXTRACT refuses malformed input on MySQL 8.
    return {...opts,cachingRsaPublicKey:host.key,collation:host.collation,
        initSql:`SELECT JSON_EXTRACT(IF(@@collation_connection='${host.collation}','{}','bad'),'$')`,
        logParam:false,logger:{warning:()=>{},query(sql) {
        // Observe the actual driver path without retaining SQL, parameters or keys.
        const statement=sql.replace(/^(?:QUERY:|EXECUTE: \(\d+\) sql:)\s*/,'').trim()
        if (writing && /^SET SESSION innodb_lock_wait_timeout=1, SESSION lock_wait_timeout=1$/i.test(statement)) host.writerGuards.push('waits')
        if (writing && /^SELECT ordinal FROM NewsletterRetentionLargeJournal LIMIT 0$/i.test(statement)) host.writerGuards.push('metadata-lock')
        if (/^SELECT \* FROM NewsletterRetentionLargeJournal /i.test(statement)) host.reads.push(writing?'writer':'reader')
        if (/^(?:INSERT|REPLACE|UPDATE|DELETE|TRUNCATE)\b/i.test(statement)) host.mutations.push(
            writing && /^INSERT INTO NewsletterRetentionLargeJournal\b/i.test(statement)?'journal-insert':'unexpected')
    }}}
}
