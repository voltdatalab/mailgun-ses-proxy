// SES-RET-ROTINA-15. No bootstrap, credential loading, executor, or DML.
import { randomUUID } from 'node:crypto'
import { constants as F, openSync, closeSync, fstatSync, fsyncSync, linkSync, unlinkSync, readSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const DAY = 86_400_000, AGE = 90 * DAY, CAP = 20_000 // per table, per campaign (executor limit)
const PAGE = 256, PARENTS = 100_000, GROUPS = 4096, CHILD_ROWS = 1_000_000, STATEMENTS = 20_000
// Ranking reads only FK index entries, not recipient rows. The independent cap tolerates
// several million sends; hitting it is a failure, never a partial ranking.
const RANK_ENTRIES = 8_000_000, PROBES = 8, WINDOW = 16
const GHOST_READS = WINDOW, WALL_MS = 180_000, FILE_BYTES = 1024 * 1024
const countsKeys = ['batches', 'messages', 'errors', 'notifications'], ghostKeys = ['recipients', 'delivered', 'failed', 'opened']
const reasons = ['too_recent', 'oversize', 'ambiguous_scope', 'ghost_unavailable', 'not_eligible', 'ghost_mismatch', 'deferred']
const valid = ok => { if (!ok) throw new Error('invalid_retention_data') }
class Budget extends Error {}
const budget = ok => { if (!ok) throw new Budget('discovery_budget_exceeded') }
const integer = n => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0)
const digest = v => typeof v === 'string' && v.length === 64 && !/[^0-9a-f]/.test(v)
const key = v => typeof v === 'string' && v.length > 0 && v.length <= 191
const keys = (o, names) => o !== null && typeof o === 'object' && !Array.isArray(o) &&
    Object.keys(o).length === names.length && names.every(k => Object.hasOwn(o, k))
function checkPins({siteId, databaseName, serverUuid}) {
    valid(key(siteId) && !/[^a-zA-Z0-9._-]/.test(siteId))
    valid(typeof databaseName === 'string' && databaseName.length > 0 && databaseName.length <= 64 && !/[^a-zA-Z0-9_-]/.test(databaseName))
    valid(typeof serverUuid === 'string' && !/[^a-zA-Z0-9._:-]/.test(serverUuid) &&
        (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(serverUuid) || /^mariadb:[0-9]{1,10}:[a-zA-Z0-9._-]{1,253}$/.test(serverUuid)))
}
const total = c => countsKeys.reduce((sum, k) => sum + c.counts[k], 0)
// Same smallest-first order as the batch executor: sends, then events, then commitment.
const order = (a, b) => (a.counts.messages + a.counts.errors) - (b.counts.messages + b.counts.errors) ||
    a.counts.notifications - b.counts.notifications || (a.campaignSha256 < b.campaignSha256 ? -1 : Number(a.campaignSha256 !== b.campaignSha256))
function checkGhost(g) {
    valid(keys(g, ghostKeys) && ghostKeys.every(k => integer(g[k]) && g[k] <= g.recipients))
}
function isoMs(s) {
    const ms = typeof s === 'string' ? Date.parse(s) : NaN
    valid(Number.isSafeInteger(ms) && s.length === 24 && new Date(ms).toISOString() === s)
    return ms
}
function validate(m, pins, now) {
    valid(keys(m, ['version','siteId','databaseName','serverUuid','createdAtUtc','cutoffUtc','campaigns','skips']) && m.version === 1)
    checkPins(pins)
    valid(['siteId','databaseName','serverUuid'].every(k => pins[k] === m[k]))
    const start = isoMs(m.createdAtUtc)
    valid(isoMs(m.cutoffUtc) === start - AGE && start <= now && now - start <= DAY)
    valid(Array.isArray(m.campaigns) && m.campaigns.length <= GHOST_READS && Array.isArray(m.skips) && m.skips.length <= reasons.length)
    const seen = new Set(), skipped = new Set()
    let parents = 0, children = 0, groups = m.campaigns.length
    for (const [i,c] of m.campaigns.entries()) {
        valid(keys(c, ['campaignSha256','counts','ghost']) && digest(c.campaignSha256) && !seen.has(c.campaignSha256)); seen.add(c.campaignSha256)
        valid(keys(c.counts, countsKeys) && countsKeys.every(k => integer(c.counts[k]) && c.counts[k] <= CAP) && c.counts.batches > 0)
        checkGhost(c.ghost)
        valid(c.ghost.recipients > 0 && c.ghost.recipients <= Math.min(CAP,c.counts.messages+c.counts.errors))
        valid(i === 0 || order(m.campaigns[i-1], c) < 0)
        parents += c.counts.batches; children += total(c) - c.counts.batches
    }
    for (const s of m.skips) {
        valid(keys(s, ['reason','count']) && reasons.includes(s.reason) && !skipped.has(s.reason) && integer(s.count) && s.count > 0)
        skipped.add(s.reason); groups += s.count; parents += s.count
    }
    valid(groups <= GROUPS && parents <= PARENTS && children <= CHILD_ROWS)
    return m
}

// Derive forced index names from the pinned schema: the migration accepts legacy names.
const access = {
    parents: ['NewsletterBatch','siteId'], messages: ['NewsletterMessages','newsletterBatchId'], errors: ['NewsletterErrors','newsletterBatchId'],
    notifications: ['NewsletterNotifications','messageId'], orphan: ['NewsletterNotificationOrphan','messageId'], system: ['SystemMails','messageId'],
    messageAlias: ['NewsletterMessages','messageId'], errorAlias: ['NewsletterErrors','messageId'],
}
async function indexes(query) {
    const tables = [...new Set(Object.values(access).map(([t]) => t))]
    const rows = await query(`SELECT s.TABLE_NAME tbl, s.INDEX_NAME idx, s.COLUMN_NAME col, s.SEQ_IN_INDEX seq, s.SUB_PART prefixLen
      FROM information_schema.STATISTICS s JOIN information_schema.TABLES t ON t.TABLE_SCHEMA=s.TABLE_SCHEMA AND t.TABLE_NAME=s.TABLE_NAME
      WHERE s.TABLE_SCHEMA=DATABASE() AND t.ENGINE='InnoDB' AND s.INDEX_TYPE='BTREE' AND s.TABLE_NAME IN (${marks(tables)}) LIMIT 257`, tables)
    valid(rows.length <= 256)
    const result = {}
    for (const [name,[table,column]] of Object.entries(access)) {
        const ix = rows.find(x => x.tbl === table && x.col === column && Number(x.seq) === 1 && x.prefixLen === null &&
            (name !== 'parents' || !rows.some(y => y.tbl === table && y.idx === x.idx && Number(y.seq) === 2 && (y.col !== 'id' || y.prefixLen !== null))))
        valid(ix && typeof ix.idx === 'string' && ix.idx.length <= 64 && /^[A-Za-z0-9_]+$/.test(ix.idx))
        result[name] = `${table} FORCE INDEX (\`${ix.idx}\`)`
    }
    return result
}
const marks = arr => arr.map(() => '?').join(',')
function* chunks(arr) { for (let i=0; i<arr.length; i+=PAGE) yield arr.slice(i,i+PAGE) }
function flag(v) { valid(v === 0 || v === 1 || v === 0n || v === 1n); return Boolean(v) }
const old = row => flag(row.isOld)

async function parentGroups(query, source, siteId, cutoff) {
    const groups = new Map(), visited = new Set()
    let cursor
    for (;;) {
        // InnoDB's siteId secondary index includes the primary id. No age predicate here:
        // a newer sibling, even on the last page, disqualifies the entire logical campaign.
        const rows = await query(`SELECT id, siteId, SHA2(NULLIF(batchId,''),256) campaign, SHA2(WEIGHT_STRING(batchId AS CHAR(191)),256) logicalKey,
            (created < ?) isOld, EXISTS (SELECT 1 FROM NewsletterRetentionLargeJournal j
                WHERE j.siteId = NewsletterBatch.siteId AND j.batchId = NewsletterBatch.batchId) AS reserved FROM ${source} WHERE siteId=? ${cursor === undefined ? '' : 'AND id > ?'} ORDER BY id LIMIT ${PAGE}`,
            cursor === undefined ? [cutoff,siteId] : [cutoff,siteId,cursor])
        valid(Array.isArray(rows) && rows.length <= PAGE)
        for (const row of rows) {
            valid(row.siteId === siteId && key(row.id) && !visited.has(row.id) && digest(row.campaign) && digest(row.logicalKey))
            visited.add(row.id); budget(visited.size <= PARENTS)
            const g = groups.get(row.logicalKey) ?? {campaign:row.campaign, ids:[], reason:null}
            // Executor resolves batchId using DB collation, not binary SHA equality.
            if (g.campaign !== row.campaign) g.reason = 'ambiguous_scope'
            if (flag(row.reserved)) g.reason ??= 'not_eligible'
            if (!old(row)) g.reason ??= 'too_recent'
            g.ids.push(row.id); if (g.ids.length > CAP) g.reason ??= 'oversize'
            groups.set(row.logicalKey,g); budget(groups.size <= GROUPS)
        }
        if (rows.length < PAGE) return groups.values()
        cursor = rows.at(-1).id
    }
}
// Count up to the executor cap + one sentinel using only the leading parent-FK
// index. LIMIT is INSIDE the derived table: LIMIT on COUNT(*) does not bound work.
// Combining scalar probes reduces round trips without aggregating a whole child table.
async function rankGroups(query, ix, groups, skip) {
    const ranked = []
    for (const g of groups) {
        if (g.reason) skip(g.reason)
        else ranked.push({...g, messages:0, errors:0})
    }
    let pending = [], entries = 0
    async function flush() {
        const probes = pending; pending = []
        const sql = probes.map(({kind,parents,limit},i) => `SELECT ${i} probe, COUNT(*) n FROM
            (SELECT 1 FROM ${ix[kind]} WHERE newsletterBatchId IN (${marks(parents)}) LIMIT ${limit}) bounded`).join(' UNION ALL ')
        const rows = await query(sql,probes.flatMap(p => p.parents))
        valid(rows.length === probes.length)
        const seen = new Set()
        for (const row of rows) {
            const i = Number(row.probe), n = Number(row.n)
            valid(row.probe != null && integer(i) && i < probes.length && !seen.has(i)); seen.add(i)
            const {g,kind,limit} = probes[i]
            valid(row.n != null && integer(n) && n <= limit)
            entries += n; budget(entries <= RANK_ENTRIES)
            g[kind] += n
        }
    }
    for (const g of ranked) for (const parents of chunks(g.ids)) {
        if (g.messages > CAP || g.errors > CAP) break
        for (const kind of ['messages','errors']) {
            pending.push({g,kind,parents,limit:CAP+1-g[kind]})
            if (pending.length === PROBES) await flush()
        }
    }
    if (pending.length) await flush()
    return ranked.filter(g => {
        if (g.messages > CAP || g.errors > CAP) skip('oversize')
        else if (g.messages+g.errors === 0) skip('not_eligible')
        else return true
        return false
    }).sort((a,b) => a.messages+a.errors-b.messages-b.errors || (a.campaign < b.campaign ? -1 : 1))
}

async function childCounts(query, ix, g, cutoff, charge) {
    const counts = {batches:g.ids.length, messages:0, errors:0, notifications:0}
    for (const parents of chunks(g.ids)) {
        for (const kind of ['messages','errors']) {
            const rows = await query(`SELECT newsletterBatchId, messageId, (created < ?) isOld FROM ${ix[kind]}
                WHERE newsletterBatchId IN (${marks(parents)}) LIMIT ${CAP+1-counts[kind]}`, [cutoff,...parents])
            charge(rows.length); counts[kind] += rows.length
            if (counts[kind] > CAP) return 'oversize'
            if (rows.some(row => !old(row))) return 'too_recent'
            const parentSet = new Set(parents)
            if (rows.some(row => !parentSet.has(row.newsletterBatchId) || !key(row.messageId))) return 'ambiguous_scope'
            for (const ids of chunks(rows.map(r => r.messageId))) {
                const where = `WHERE messageId IN (${marks(ids)})`
                const aliases = [ix.system,ix.orphan,kind === 'messages' ? ix.errorAlias : ix.messageAlias]
                    .map(table => `EXISTS (SELECT 1 FROM ${table} ${where} LIMIT 1)`).join(' OR ')
                if ((await query(`SELECT 1 WHERE ${aliases} LIMIT 1`,[...ids,...ids,...ids])).length) return 'ambiguous_scope'
                const limit = CAP+1-counts.notifications
                // Return one summary, not potentially thousands of event keys. The index
                // lookup uses DB collation; also require an exact binary link to one key.
                const [events] = await query(`SELECT COUNT(*) n, COALESCE(MIN(isOld),1) isOld, COALESCE(MIN(linked),1) linked FROM
                    (SELECT COALESCE(created < ? AND \`timestamp\` < ?,0) isOld, CAST(messageId AS BINARY) IN (${marks(ids)}) linked
                     FROM ${ix.notifications} ${where} LIMIT ${limit}) bounded`, [cutoff,cutoff,...ids,...ids])
                const n = Number(events.n); valid(events.n != null && integer(n) && n <= limit)
                charge(n); counts.notifications += n
                if (counts.notifications > CAP) return 'oversize'
                if (!old(events)) return 'too_recent'
                if ((n && kind !== 'messages') || !flag(events.linked)) return 'ambiguous_scope'
            }
        }
    }
    return counts.messages + counts.errors === 0 ? 'not_eligible' : counts
}

// Independent Ghost reader: return exact numeric totals, or null only for a confirmed
// missing campaign. Exceptions/malformed results invalidate the whole discovery.
export async function discover({proxy, siteId, databaseName, serverUuid, ghostTotals, now = Date.now}) {
    try {
        const pins = {siteId,databaseName,serverUuid}; checkPins(pins); valid(typeof ghostTotals === 'function')
        const localStart = Number(typeof now === 'function' ? now() : now)
        valid(Number.isSafeInteger(localStart) && localStart > AGE)
        const deadline = performance.now() + WALL_MS, tick = () => budget(performance.now() < deadline)
        const campaigns = [], candidates = [], skips = new Map()
        const skip = (reason,n=1) => skips.set(reason,(skips.get(reason) ?? 0)+n)
        let statements = 0, childRows = 0, createdAtUtc, cutoffUtc
        const charge = n => { childRows += n; budget(childRows <= CHILD_ROWS) }
        let snapshot = false
        const c = await proxy.getConnection()
        const query = async (sql,args=[]) => { tick(); budget(++statements <= STATEMENTS); return c.query(sql,args) }
        try {
            const [{version,dbMs}] = await query(`SELECT VERSION() version,
                TIMESTAMPDIFF(MICROSECOND,'1970-01-01',UTC_TIMESTAMP(3)) DIV 1000 dbMs`)
            valid(typeof version === 'string'); const maria = /mariadb/i.test(version)
            await query(maria ? 'SET SESSION max_statement_time=3' : 'SET SESSION MAX_EXECUTION_TIME=3000')
            await query("SET SESSION time_zone='+00:00'"); await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            await query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY'); snapshot = true
            const [{db,identity}] = await query(`SELECT DATABASE() db, ${maria ? "CONCAT('mariadb:', @@server_id, ':', @@hostname)" : '@@server_uuid'} identity`)
            valid(db === databaseName && identity === serverUuid && Number.isSafeInteger(Number(dbMs)) && Math.abs(localStart-Number(dbMs)) <= 60_000)
            const start = Math.min(localStart,Number(dbMs)) // never borrow age from a clock ahead of the snapshot
            createdAtUtc = new Date(start).toISOString(); cutoffUtc = new Date(start - AGE).toISOString()
            const cutoff = cutoffUtc.slice(0,-1).replace('T',' '), ix = await indexes(query)
            const ranked = await rankGroups(query,ix,await parentGroups(query,ix.parents,siteId,cutoff),skip)
            // Always inspect the first WINDOW by total sends (ties: campaign digest).
            // Notifications break ties only in the manifest, after inspection. 'deferred'
            // means not inspected, not ineligible. If ineligible small campaigns fill the
            // window or the smallest keep failing preflight, an operator must review the
            // blockers; do not rotate, force through a gate, or backfill from larger ranks.
            const window = ranked.slice(0,WINDOW)
            if (ranked.length > window.length) skip('deferred',ranked.length-window.length)
            for (const g of window) {
                const result = await childCounts(query,ix,g,cutoff,charge)
                if (typeof result === 'string') skip(result)
                else {
                    valid(result.messages === g.messages && result.errors === g.errors)
                    candidates.push({campaignSha256:g.campaign, counts:result})
                }
            }
        } finally {
            // Don't hand a session with a custom timeout/timezone or an uncertain read view back to the pool.
            try { if (snapshot) await c.rollback() } finally { c.destroy() }
        }
        for (const item of candidates) {
            tick(); let timer, ghost
            try {
                ghost = await Promise.race([ghostTotals(item.campaignSha256), new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Budget()), Math.min(30_000,deadline-performance.now()))
                })])
            } finally { clearTimeout(timer) }
            tick()
            if (ghost === null) { skip('ghost_unavailable'); continue }
            checkGhost(ghost)
            if (ghost.recipients > CAP) skip('oversize')
            else if (!ghost.recipients || ghost.recipients > item.counts.messages+item.counts.errors) skip('ghost_mismatch')
            else campaigns.push({...item,ghost:{...ghost}})
        }
        tick(); campaigns.sort(order)
        return validate({version:1,...pins,createdAtUtc,cutoffUtc,campaigns,skips:[...skips].sort(([a],[b]) => a.localeCompare(b)).map(([reason,count])=>({reason,count}))},pins,localStart)
    } catch (err) { throw new Error(err instanceof Budget ? 'discovery_budget_exceeded' : 'retention_discovery_failed') }
}

// Linux: pin each component by FD. A private enclosing directory fences off its
// descendants; otherwise only trusted non-writable dirs or root sticky dirs may be traversed.
const dirFlags = F.O_DIRECTORY | F.O_NOFOLLOW | F.O_RDONLY, proc = fd => `/proc/self/fd/${fd}`
function withDir(file, fn) {
    valid(typeof file === 'string' && path.isAbsolute(file) && path.resolve(file) === file && Array.from(file).every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127))
    const uid = process.geteuid(), dirs = path.dirname(file).split('/').filter(Boolean); valid(dirs.length)
    let fd = openSync('/',dirFlags), fenced = false
    try {
        for (const dir of dirs) {
            const next = openSync(`${proc(fd)}/${dir}`,dirFlags); closeSync(fd); fd = next
            const s = fstatSync(fd); valid(s.uid === 0 || s.uid === uid)
            valid(fenced || !(s.mode & 0o022) || (s.uid === 0 && (s.mode & 0o1000)))
            fenced ||= !(s.mode & 0o077)
        }
        const s = fstatSync(fd); valid(s.uid === uid && (s.mode & 0o7777) === 0o700)
        return fn(fd,`${proc(fd)}/${path.basename(file)}`)
    } finally { closeSync(fd) }
}
function regular(s) { valid(s.isFile() && s.uid === process.geteuid() && (s.mode & 0o7777) === 0o600 && s.nlink === 1) }
const wire = m => JSON.stringify(m)+'\n'
export function saveManifest(file, manifest) {
    try {
        validate(manifest,manifest,Date.now()); const bytes = wire(manifest); valid(Buffer.byteLength(bytes) <= FILE_BYTES)
        validate(JSON.parse(bytes),manifest,Date.now())
        withDir(file,(dir,target) => {
            const stage = `${proc(dir)}/.retention-${randomUUID()}.partial`
            const out = openSync(stage,F.O_NOFOLLOW|F.O_EXCL|F.O_CREAT|F.O_WRONLY,0o600)
            try {
                try { regular(fstatSync(out)); writeFileSync(out,bytes); fsyncSync(out) } finally { closeSync(out) }
                linkSync(stage,target) // atomic, never replaces an existing manifest or follows its symlink
            } finally { unlinkSync(stage) }
            fsyncSync(dir)
        })
    } catch { throw new Error('manifest_save_failed') }
}
export function loadManifest(file, pins) {
    try {
        return withDir(file,(_,target) => {
            const fd = openSync(target,F.O_NOFOLLOW|F.O_NONBLOCK|F.O_RDONLY)
            try {
                const s = fstatSync(fd); regular(s); valid(s.size > 0 && s.size <= FILE_BYTES)
                const buf = Buffer.alloc(s.size+1); let n=0, read
                do { read = readSync(fd,buf,n,buf.length-n,null); n+=read } while (read && n < buf.length)
                const end = fstatSync(fd); regular(end); valid(n === s.size && end.size === n && end.ctimeMs === s.ctimeMs)
                const m = JSON.parse(buf.toString('utf8',0,n)); validate(m,pins,Date.now())
                // Accept exactly the writer's JSON encoding: duplicate keys cannot hide unvalidated content.
                valid(buf.subarray(0,n).equals(Buffer.from(wire(m)))); return m
            } finally { closeSync(fd) }
        })
    } catch { throw new Error('manifest_load_failed') }
}
