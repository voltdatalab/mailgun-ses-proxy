import mariadb from 'mariadb'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import { PrismaClient } from '../lib/generated/index.js'
import { runSingleCampaign, type GhostSnapshot } from '../service/newsletter-retention-single-campaign.js'
import { readGhostSnapshotFile } from '../service/newsletter-retention-ghost-snapshot.js'
import { ghostStateSha256 } from '../service/newsletter-retention-ghost-state.mjs'
import { socketTimeoutMs } from '../service/newsletter-retention-campaign-budget.mjs'
import { campaignFailure, isCampaignRefusal } from '../service/newsletter-retention-diagnostic.mjs'

// Standalone process. Never import the application/bootstrap, dotenv, SQS or migrations.
function requireValue(name: string) {
    const v = process.env[name]
    if (!v) throw new Error('missing configuration')
    return v
}
function options(key: string) {
    const u = new URL(requireValue(key))
    if (u.protocol !== 'mysql:' || !u.hostname || !u.username || !u.password || !/^\/[A-Za-z0-9_-]+$/.test(u.pathname) || u.hash || u.search) throw new Error('invalid connection configuration')
    // Local tunnel or an authenticated TLS connection; no plaintext remote credentials.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
    const pinnedKey = key === 'NUCLEO_PROXY_DATABASE_URL' && local && u.username === 'newsletter_retention' ? {cachingRsaPublicKey:'/etc/nucleo-retention/proxy-rsa-public.pem'} : {}
    return { ...pinnedKey, host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 3306), database: u.pathname.slice(1), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), ssl: local ? undefined : { rejectUnauthorized: true }, timezone: 'Z', connectionLimit: 1, connectTimeout: 5000, acquireTimeout: 5000, socketTimeout: key === 'NUCLEO_PROXY_DATABASE_URL' ? socketTimeoutMs : 12_000, multipleStatements: false }
}
function counts(value: string) {
    if (!/^(0|[1-9]\d{0,4})(,(0|[1-9]\d{0,4})){3}$/.test(value)) throw new Error('invalid counts')
    return value.split(',').map(Number)
}
async function main() {
    const args = process.argv.slice(2)
    if (args.length < 3 || !/^[a-f0-9]{64}$/.test(args[0]) || args[0].length !== 64) throw new Error('usage')
    let file: string | undefined, apply = false
    for (let i = 3; i < args.length; ++i) {
        if (args[i] === '--apply' && !apply) apply = true
        else if (args[i] === '--ghost-snapshot' && file === undefined && args[i + 1] && !args[i + 1].startsWith('-')) file = args[++i]
        else throw new Error('usage')
    }
    const [campaignSha256, pc, gc] = args
    const [batches, messages, errors, notifications] = counts(pc)
    const expectedGhost = counts(gc)
    const p = options('NUCLEO_PROXY_DATABASE_URL'), g = file ? undefined : options('NUCLEO_GHOST_DATABASE_URL')
    const databaseName = requireValue('NUCLEO_PROXY_DATABASE_NAME'), ghostDb = requireValue('NUCLEO_GHOST_DATABASE_NAME')
    const ghostUuid = requireValue('NUCLEO_GHOST_SERVER_UUID'), serverUuid = requireValue('NUCLEO_PROXY_SERVER_UUID'), siteId = requireValue('NUCLEO_SITE_ID')
    if (databaseName !== p.database || (g && ghostDb !== g.database) || (ghostDb === databaseName && ghostUuid === serverUuid)) throw new Error('database pin mismatch')
    const pins = { campaignSha256, databaseName: ghostDb, serverUuid: ghostUuid, expected: {recipients:expectedGhost[0], delivered:expectedGhost[1], failed:expectedGhost[2], opened:expectedGhost[3]} }
    const evidence: { ghostSnapshotSha256?: string; ghostStateSha256?: string } = {}
    const readGhost = async (): Promise<GhostSnapshot> => {
        if (file) {
            const {snapshot, sha256} = await readGhostSnapshotFile(file, pins)
            evidence.ghostSnapshotSha256 = sha256
            evidence.ghostStateSha256 = ghostStateSha256(pins, snapshot)
            return snapshot
        }
        if (!g) throw new Error('missing configuration')
        const c = await mariadb.createConnection(g)
        try {
            await c.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ'); await c.query('SET SESSION TRANSACTION READ ONLY'); await c.query('SET SESSION MAX_EXECUTION_TIME=3000'); await c.query("SET SESSION time_zone='+00:00'"); await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT')
            const [identity] = await c.query('SELECT DATABASE() db, @@server_uuid uuid')
            if (identity.db !== ghostDb || identity.uuid !== ghostUuid) throw new Error('Ghost identity')
            const campaigns = await c.query('SELECT id,email_count,delivered_count,failed_count,opened_count FROM emails WHERE SHA2(id,256)=? LIMIT 2', [campaignSha256])
            if (campaigns.length !== 1) throw new Error('Ghost scope')
            const e = campaigns[0], totals = { recipients: Number(e.email_count), delivered: Number(e.delivered_count), failed: Number(e.failed_count), opened: Number(e.opened_count) }
            if (Object.values(totals).some((x,i) => x !== expectedGhost[i]) || totals.recipients > 20000) throw new Error('Ghost count mismatch')
            const rows: Array<{digest:string; delivered:Date|null; failed:Date|null; opened:Date|null}> = await c.query('SELECT SHA2(LOWER(TRIM(member_email)),256) digest, delivered_at delivered, failed_at failed, opened_at opened FROM email_recipients WHERE email_id=? LIMIT 20001', [e.id])
            const recipients = rows.map(r => ({ digest:r.digest, deliveredAt:r.delivered?.toISOString() ?? null, failedAt:r.failed?.toISOString() ?? null, openedAt:r.opened?.toISOString() ?? null }))
            await c.rollback(); return { recipients, totals }
        } finally { await c.end() }
    }
    const client = () => new PrismaClient({ adapter:new PrismaMariaDb(p) })
    const proxy = client(), readback = client()
    let keepPrimaryHalt = false
    try {
        const receipt = await runSingleCampaign({proxy, readback, readGhost, scope:{siteId,campaignSha256,databaseName,serverUuid,expected:{batches,messages,errors,notifications}},apply, ghostSource: file ? 'snapshot-file' : undefined})
        console.log(JSON.stringify({...receipt, ...evidence}))
    } catch (err) {
        const failure = campaignFailure(err, batches, apply)
        if (!failure) throw new Error('execution_failed')
        keepPrimaryHalt = !isCampaignRefusal(failure.state)
        return failure
    }
    finally {
        // A broken socket may fail teardown too. Preserve the executor's
        // primary halt; do not emit a skippable refusal after failed teardown.
        const closed = await Promise.allSettled([proxy, readback].map(async c => c.$disconnect()))
        if (!keepPrimaryHalt && closed.some(c => c.status === 'rejected')) throw new Error('execution_failed')
    }
}
void main().then(failure => {
    if (failure) { console.error(JSON.stringify(failure)); process.exitCode = 1 }
}).catch((err: unknown) => {
    // Do not print driver errors (can contain connection strings, queries or recipients).
    const configErrors = ['missing configuration','invalid connection configuration','invalid counts','usage','database pin mismatch']
    let state = 'execution_failed'
    try {
        const message = err instanceof Error && Object.getOwnPropertyDescriptor(err, 'message')?.value
        if (configErrors.includes(message)) state = message
    } catch { /* malformed exception */ }
    console.error(JSON.stringify({state})); process.exitCode = 1
})
