// Standalone adapters. Importing this module starts no clients or workers.
import { createHash } from 'node:crypto'
import { constants as F } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs'

import { projectPilotReport } from '../service/newsletter-retention-pilot-report.mjs'
import { campaignDriverCode } from '../service/newsletter-retention-diagnostic.mjs'
import { fromPolicy, mainQueues, roles } from './retention-queue-refs.mjs'
const countAttrs = ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed']
const labels = Object.keys(roles).flatMap(k => [k, `${k}Dlq`])
const gateCodes = ['database_unavailable', 'lock_error', 'recent_batches', 'queue_config_invalid', 'newsletter_nonempty', 'newsletter_notifications_over_limit',
    ...labels.map(k => `${k}_unavailable`), ...Object.keys(roles).map(k => `${k}Dlq_nonempty`)]
function check(value) { if (!value) throw new Error('check_failed') }
const isCount = n => Number.isSafeInteger(n) && n >= 0
function count(raw) {
    const n = Number(raw)
    check(['string','number','bigint'].includes(typeof raw) && String(n) === String(raw) && isCount(n))
    return n
}

// The caller supplies its vetted, fresh MariaDB connection or Prisma client (not
// a long-running transaction). Bind siteId; recheck DB/server pins in the same
// single read as the count. Do not acquire another connection using raw inputs.
async function observeDb(proxy, siteId, env) {
    check(typeof siteId === 'string' && siteId.length > 0 && siteId === env.NUCLEO_SITE_ID)
    const db = env.NUCLEO_PROXY_DATABASE_NAME, server = env.NUCLEO_PROXY_SERVER_UUID
    check(typeof db === 'string' && db.length && typeof server === 'string' && server.length)
    const identity = server.startsWith('mariadb:') ? "CONCAT('mariadb:', @@server_id, ':', @@hostname)" : '@@server_uuid'
    const sql = `SELECT DATABASE() AS db, ${identity} AS serverIdentity,
        TIMESTAMPDIFF(MICROSECOND, '1970-01-01', UTC_TIMESTAMP(3)) DIV 1000 AS observedMs,
        COUNT(*) AS recentBatches FROM NewsletterBatch WHERE siteId = ? AND created >= UTC_TIMESTAMP(3) - INTERVAL 15 MINUTE`
    const rows = typeof proxy.query === 'function' ? await proxy.query(sql, [siteId]) : await proxy.$queryRawUnsafe(sql, siteId)
    check(Array.isArray(rows) && rows.length === 1 && rows[0].db === db && rows[0].serverIdentity === server)
    return { observedAtUtc: new Date(count(rows[0].observedMs)).toISOString(), recentBatches: count(rows[0].recentBatches) }
}

export async function observeQueues(env, injected) {
    const queues = {}, reasons = []
    let client
    try {
        const { region, mains } = mainQueues(env)
        const seen = new Set(Object.values(mains).map(q => q.arn))
        // Provision a dedicated IAM role/profile granting ONLY sqs:GetQueueAttributes
        // on these six ARNs. Do not pass application keys or ambient env secrets.
        check(!env.AWS_ACCESS_KEY_ID && !env.AWS_SECRET_ACCESS_KEY && !env.AWS_SESSION_TOKEN)
        client = injected ?? new SQSClient({ region, credentials: await queueCredentials(env), endpoint: new URL(mains.newsletter.url).origin,
            useQueueUrlAsEndpoint: false, maxAttempts: 1 })
        const signal = AbortSignal.timeout(12000)
        async function read(q, label, main) {
            const { Attributes: attrs } = await client.send(new GetQueueAttributesCommand({ QueueUrl: q.url,
                AttributeNames: ['QueueArn', ...countAttrs, ...(main ? ['RedrivePolicy'] : [])] }), { abortSignal: signal })
            check(attrs?.QueueArn === q.arn)
            const [visible,inflight,delayed] = countAttrs.map(k => { check(typeof attrs[k] === 'string'); return count(attrs[k]) })
            queues[label] = { visible, inflight, delayed, observedAtUtc: new Date().toISOString() }
            const any = visible !== 0 || inflight !== 0 || delayed !== 0
            if (main && label === 'newsletter' && any) reasons.push('newsletter_nonempty')
            if (main && label === 'newsletterNotifications' && visible + inflight > 100) reasons.push('newsletter_notifications_over_limit')
            if (!main && any) reasons.push(`${label}_nonempty`)
            return attrs.RedrivePolicy
        }
        await Promise.all(Object.entries(mains).map(async ([label,q]) => {
            let policy
            try { policy = await read(q, label, true) } catch { reasons.push(`${label}_unavailable`) }
            const dlq = `${label}Dlq`
            try {
                const target = fromPolicy(region, q.account, policy)
                check(!seen.has(target.arn)); seen.add(target.arn)
                await read(target, dlq, false)
            } catch { reasons.push(`${dlq}_unavailable`) }
        }))
    } catch { reasons.push('queue_config_invalid') }
    finally { if (!injected) client?.destroy() }
    return { queues, reasons: reasons.sort() }
}

/** Always check `result.ok === true`. SQS counts are approximate point-in-time observations, not a lock. */
export async function operationalGate(proxy, siteId, { env = process.env, sqs } = {}) {
    let dbFailure = 'database_unavailable'
    const [database, { queues, reasons }] = await Promise.all([
        observeDb(proxy, siteId, env).catch(error => {
            if (['1205','1213'].includes(campaignDriverCode(error))) dbFailure = 'lock_error'
            return null
        }), observeQueues(env, sqs),
    ])
    if (!database) reasons.unshift(dbFailure)
    else if (database.recentBatches !== 0) reasons.unshift('recent_batches')
    return { ok: reasons.length === 0, reasons, database, queues }
}

// Pilot only. Keep one physical read-only observation session for the entire
// dispatch: a reconnect, server restart or lost connection cannot establish a
// new zero. InnoDB status is server-wide, not attributable to this campaign;
// it measures row waits, not metadata locks. SHOW STATUS needs no PROCESS or
// performance_schema grants. Never reset the server counters.
/** @param {*} pool @param {*} proxy @param {{env: object, sqs?: object}} options */
export function createPilotObserver(pool, proxy, options) {
    const {env, sqs} = options
    let conn, first, last, closed = false, measuring = false, failed = false
    const result = (reason, waits = null) => ({ok:reason === 'ok', reason, waits})
    async function locks() {
        check(!closed)
        const rows = await conn.query("SHOW GLOBAL STATUS WHERE Variable_name IN ('Innodb_row_lock_current_waits','Innodb_row_lock_waits')")
        check(Array.isArray(rows) && rows.length === 2)
        const get = name => count(rows.find(row => row.Variable_name === name)?.Value)
        return {active:get('Innodb_row_lock_current_waits'), total:get('Innodb_row_lock_waits')}
    }
    async function sample() {
        check(proxy.databaseName === env.NUCLEO_PROXY_DATABASE_NAME && proxy.serverUuid === env.NUCLEO_PROXY_SERVER_UUID)
        if (!conn) {
            const client = await pool.getConnection()
            if (closed) { await client.release(); throw new Error('observer_closed') }
            conn = client
        }
        // Cover waits that start and resolve during the very first ingestion read.
        if (!first) { first = await locks(); last = first.total }
        const database = await observeDb(conn,proxy.siteId,env)
        check(!closed)
        const {queues,reasons} = await observeQueues(env,sqs)
        const end = await locks()
        check(!closed && end.total >= last); last = end.total
        const waits = Math.max(end.active, first.active + (end.total-first.total))
        check(isCount(waits))
        if (waits) return result('lock_wait',waits)
        // Transactional main is observational. Keep all existing DLQ gates,
        // and require all three notification counters zero for pilot (only).
        if (labels.some(k => !queues[k]) || reasons.some(r => r.endsWith('_unavailable') || r === 'queue_config_invalid')) return result('gate_unavailable',waits)
        if (database.recentBatches !== 0) return result('ingestion',waits)
        const n = queues.newsletterNotifications
        if (reasons.length || n.visible || n.inflight || n.delayed) return result('queue',waits)
        return result('ok',waits)
    }
    return { async observe() {
        if (closed || failed || measuring) { failed = true; return result('gate_unavailable') }
        measuring = true
        try {
            const value = await sample()
            if (failed || closed) return result('gate_unavailable')
            failed = !value.ok; return value
        } catch (error) {
            failed = true
            return result(['1205','1213'].includes(campaignDriverCode(error)) ? 'lock_error' : 'gate_unavailable')
        } finally { measuring = false }
    }, close() {
        closed = true
        const held = conn; conn = undefined
        return held?.release() // ordinary pool return, never issue KILL to cancel a slow gate
    } }
}

const chatId = -1003911081648, threadId = 43569
const statuses = new Set([...gateCodes, 'ok', 'completed', 'paused', 'limit', 'limit_reached', 'locked', 'concurrent_run', 'skipped', 'blocked',
    'preflight_ok', 'preflight_failed', 'campaign_reserved', 'reservation_read_failed', 'reservation_write_failed', 'delete_failed', 'commit_unknown', 'committed_readback_failed', 'committed_readback_ok',
    'committed_proxy_verified_ghost_pending', 'ghost_read_failed', 'ghost_state_mismatch', 'operational_gate_failed', 'execution_failed', 'failed',
    'halted', 'invalid_input', 'control_path_failed', 'lock_exists', 'pause_present', 'gate_failed', 'invalid_receipt', 'ghost_readback_failed',
    'batch_failed', 'campaign_budget_exceeded', 'worker_budget_exceeded', 'ghost_parity', 'database_identity_or_schema', 'scope_count_age_or_correlation', 'queue_busy', 'queue_gate',
    'ghost_unavailable', 'ghost_mismatch', 'count_drift', 'too_recent', 'ambiguous_scope', 'scope_mismatch', 'not_eligible',
    'out_of_scope', 'ambiguous', 'orphan', 'unmatched', 'oversize', 'other_manifest_skip', 'deferred', 'credential_failed', 'retention_discovery_failed', 'discovery_budget_exceeded', 'manifest_load_failed', 'manifest_save_failed', 'unsafe_state', 'invalid_configuration'])
const safeStatus = s => statuses.has(s) ? s : 'other'
const digest = s => typeof s === 'string' && s.length === 64 && /^[0-9a-f]+$/.test(s)
const counts = ['total','limit','selected','available','discovered','eligible','attempted','processed','succeeded','simulated','committed','applied','skipped','failed','remaining','batches','messages','errors','notifications','recipients','delivered','opened']
function project(record) {
    const out = []
    for (const k of ['state','status','reason']) if (typeof record?.[k] === 'string') out.push(`${k}=${safeStatus(record[k])}`)
    for (const k of counts) {
        const n = record?.counts?.[k] ?? record?.totals?.[k] ?? record?.[k]
        if (isCount(n)) out.push(`${k}=${n}`)
    }
    if (typeof record?.ghostVerified === 'boolean') out.push(`ghostVerified=${record.ghostVerified}`)
    for (const k of ['receiptSha256','campaignSha256','stoppedCampaignSha256','manifestSha256','ghostSnapshotSha256','ghostStateSha256']) {
        if (digest(record?.[k])) out.push(`${k}=${record[k]}`)
    }
    return out.join(' ') || 'details_unavailable'
}
// Separate projection: never pass a pilot receipt through project(), including
// its digest, generic counts, arbitrary reason maps or nested receipt handling.
function pilotReportParts(s) {
    const reason = s.reason
    if (['pilot_night_claimed','lock_exists','pause_present','worker_budget_exceeded','control_path_failed','worker_not_launched','small_gate_blocked'].includes(reason)) {
        check(s.status === (reason === 'lock_exists' ? 'locked' : reason === 'pause_present' ? 'paused' : ['worker_not_launched','small_gate_blocked'].includes(reason) ? 'skipped' : 'halted') && s.attempted === 0 && s.succeeded === 0)
        return [`Núcleo retention\nmode=pilot status=${s.status} reason=${reason} attempted=0 succeeded=0`]
    }
    s = projectPilotReport(s)
    const fields = ['status','state','reason','parts','rows','partP95Ms','partMaxMs','partWriterMaxMs','closeMs','waits','backlogStart','backlogEnd','backlogNet','writeDispatched']
    return ['Núcleo retention\nmode=pilot ' + fields.map(k => `${k}=${s[k] === null ? 'unknown' : s[k]}`).join(' ')]
}
export function reportParts(summary) {
    if (summary?.mode === 'pilot') return pilotReportParts(summary)
    const lines = ['Núcleo retention', project(summary)]
    if (['simulate','simulation','apply'].includes(summary?.mode)) lines.push(`mode=${summary.mode}`)
    // Never echo an unknown option or warning key/value from the environment.
    for (const warning of ['invalid_large_pilot_flag','large_pilot_requires_apply']) {
        if (summary?.warnings?.[warning] === 1) lines.push(`warnings: ${warning}=1`)
    }
    const reasons = new Map()
    function addReason(reason, n) {
        const key = safeStatus(reason), next = (reasons.get(key) ?? 0) + n
        check(isCount(next)); reasons.set(key, next)
    }
    if (Array.isArray(summary?.reasons)) for (const r of summary.reasons) addReason(r, 1)
    else for (const [k,n] of Object.entries(summary?.reasons ?? {})) if (isCount(n)) addReason(k, n)
    for (const [k,n] of Object.entries(summary?.skips ?? {})) if (isCount(n)) addReason(k, n)
    if (reasons.size) lines.push(`reasons: ${[...reasons].sort().map(([k,n]) => `${k}=${n}`).join(' ')}`)
    const receipts = summary?.receipts
    if (Array.isArray(receipts)) {
        lines.push(`receipts=${receipts.length}`)
        const hash = createHash('sha256')
        let shown = 0
        for (const r of receipts) {
            const line = project(r)
            hash.update(line + '\n')
            if (shown < 100) { lines.push(`receipt: ${line}`); shown++ }
        }
        lines.push(`receipts_omitted=${receipts.length - shown}`, `projectedReceiptsSha256=${hash.digest('hex')}`)
    }
    const parts = []; let text = ''
    for (const line of lines) {
        check(line.length <= 4000)
        if (text.length + 1 + line.length > 4000) { parts.push(text); text = '' }
        text += (text ? '\n' : '') + line
    }
    parts.push(text)
    return parts.length === 1 ? parts : parts.map((part, i) => `Núcleo retention ${i + 1}/${parts.length}\n${part}`)
}

// systemd LoadCredential=telegram-token:... ; never accept the token from env,
// argv, the report, or a URL override. Pin the private directory while opening.
async function credentialText(dir, name, max) {
    check(typeof dir === 'string' && path.isAbsolute(dir) && await realpath(dir) === dir)
    const safeOwner = uid => uid === process.geteuid() || uid === 0
    const d = await open(dir, F.O_DIRECTORY | F.O_NOFOLLOW | F.O_RDONLY)
    try {
        const ds = await d.stat(); check(safeOwner(ds.uid) && !(ds.mode & 0o077))
        const f = await open(`/proc/self/fd/${d.fd}/${name}`, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK)
        try {
            const s = await f.stat(); check(s.isFile() && safeOwner(s.uid) && [0o400,0o600].includes(s.mode & 0o7777) && s.nlink === 1 && s.size > 0 && s.size <= max)
            return await f.readFile('utf8')
        } finally { await f.close() }
    } finally { await d.close() }
}

async function botToken() {
    const token = (await credentialText(process.env.CREDENTIALS_DIRECTORY, 'telegram-token', 256)).replace(/\r?\n$/, '')
    check(/^[1-9]\d{0,19}:[A-Za-z0-9_-]{20,128}$/.test(token)); return token
}

// This unit's one static-key profile. No SDK credential chain, command, second
// profile, implicit role assumption, home configuration or metadata fallback.
export async function queueCredentials(env) {
    const dir = env.CREDENTIALS_DIRECTORY
    check(typeof dir === 'string' && env.AWS_SHARED_CREDENTIALS_FILE === path.join(dir, 'aws-credentials') &&
        (env.AWS_PROFILE === undefined || env.AWS_PROFILE === 'nucleo-retention'))
    const lines = (await credentialText(dir, 'aws-credentials', 8192)).split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    check(lines.shift() === '[nucleo-retention]')
    const fields = new Map()
    for (const line of lines) {
        const m = /^(aws_access_key_id|aws_secret_access_key|aws_session_token)\s*=\s*([A-Za-z0-9/+=_-]+)$/.exec(line)
        check(m && !fields.has(m[1])); fields.set(m[1], m[2])
    }
    const accessKeyId = fields.get('aws_access_key_id'), secretAccessKey = fields.get('aws_secret_access_key')
    check(accessKeyId && secretAccessKey)
    return {accessKeyId, secretAccessKey, ...(fields.has('aws_session_token') ? {sessionToken:fields.get('aws_session_token')} : {})}
}

export async function checkTelegramAccess() {
    try {
        const token = await botToken()
        async function get(method) {
            const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
                method:'GET', redirect:'error', signal:AbortSignal.timeout(10000),
            })
            check(resp.ok); const {ok,result} = await resp.json(); check(ok === true); return result
        }
        const me = await get('getMe')
        check(me?.is_bot === true && String(me.id) === token.split(':')[0])
        const chat = await get(`getChat?chat_id=${chatId}`)
        check(chat?.id === chatId && chat.type === 'supergroup' && chat.is_forum === true)
    } catch { throw new Error('telegram_access_failed') }
}

/** Capped plain-text messages. Never retry a failed/ambiguous delivery automatically. */
export async function sendTopicReport(summary) {
    try {
        const parts = reportParts(summary), token = await botToken(), messageIds = []
        for (const text of parts) {
            const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', redirect: 'error',
                signal: AbortSignal.timeout(10000), headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ chat_id: chatId, message_thread_id: threadId, text, protect_content: true }) })
            check(resp.ok)
            const { ok, result } = await resp.json()
            check(ok === true && result?.chat?.id === chatId && result.message_thread_id === threadId && isCount(result.message_id) && result.message_id > 0 && result.text === text)
            check(!messageIds.includes(result.message_id)); messageIds.push(result.message_id)
        }
        return { chatId, threadId, messageIds, reportSha256: createHash('sha256').update(parts.join('\n')).digest('hex') }
    } catch { throw new Error('topic_report_failed') } // fetch errors may contain the bot token
}