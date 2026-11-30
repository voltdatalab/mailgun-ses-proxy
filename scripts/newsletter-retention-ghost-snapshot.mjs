// Offline controller entry point; no application imports or service bootstrap.
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants as F, openSync, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ghostStateSha256 } from '../service/newsletter-retention-ghost-state.mjs'

const repo = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const maxRows = 20000
const digestPattern = /^[0-9a-f]{64}$/
const emptyDigest = createHash('sha256').update('').digest('hex')
function requireTrue(ok) { if (!ok) throw new Error('check failed') }
function isDigest(value) { return typeof value === 'string' && value.length === 64 && digestPattern.test(value) }

// No SQL or secrets in SSH/Docker argv. The two shells below run on N01 and
// inside its DB container respectively; neither evaluates operator input.
const shellQuote = text => "'" + text.replaceAll("'", "'\\''") + "'"
export const mysqlCommand = `set -eu
: "\${MYSQL_DATABASE:?}"
: "\${MYSQL_USER:?}" "\${MYSQL_PASSWORD:?}"
user=$MYSQL_USER; export MYSQL_PWD="$MYSQL_PASSWORD"
exec mysql --no-defaults --protocol=SOCKET --socket="\${MYSQL_SOCKET:-/opt/bitnami/mysql/tmp/mysql.sock}" --skip-reconnect --connect-timeout=5 --batch --skip-column-names --default-character-set=utf8mb4 --user="$user" --database="$MYSQL_DATABASE"`
const docker = '/usr/bin/docker --host=unix:///var/run/docker.sock'
const remoteCommand = `set -eu
id=$(${docker} ps --no-trunc --filter 'label=com.docker.swarm.service.name=srv-captain--nucleo-ghost-db' --filter status=running --format '{{.ID}}')
case "$id" in ''|*[!0-9a-f]*) exit 1;; esac
[ "\${#id}" -eq 64 ]
exec ${docker} exec -i "$id" sh -c ${shellQuote(mysqlCommand)}`

const isoSql = column => `CONCAT(LEFT(DATE_FORMAT(${column},'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')`
class GhostReadError extends Error {
    constructor(stderr) {
        super('ghost_read_failed')
        // Never retain the diagnostic text; publish only a bounded numeric token.
        const digits = typeof stderr === 'string' && /^ERROR ([1-9][0-9]{3,4})(?= \([A-Z0-9]{5}\)|:|\r?$)/m.exec(stderr)?.[1]
        this.mysqlErrorCode = digits ? `ERROR ${digits}` : undefined
    }
}
export function sshOutput(result) {
    if (result.error || result.status !== 0 || result.signal) throw new GhostReadError(result.stderr)
    return result.stdout
}
export function failureReceipt(state, error) {
    return state === 'ghost_read_failed' && error instanceof GhostReadError && error.mysqlErrorCode
        ? { state, mysqlErrorCode: error.mysqlErrorCode } : { state }
}
// Shared with the access check: same identity, host key policy and route.
export function ghostSshArgs(remote) {
    return [
        '-F', '/dev/null', '-T', '-i', path.join(userInfo().homedir, '.ssh/id_ed25519_archlinux'),
        '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
        '-o', 'PreferredAuthentications=publickey', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'UpdateHostKeys=no', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no',
        '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1', 'nuclia@10.0.0.1',
        remote,
    ]
}
function readGhost(campaign, totalsOnly = false) {
    requireTrue(isDigest(campaign)) // sole variable in the SQL stream
    // Sample time immediately BEFORE opening the read view, never after data transfer.
    // A scalar subquery with two matches errors; zero matches produces no totals row.
    const sql = `SET SESSION time_zone='+00:00';
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
SET SESSION TRANSACTION READ ONLY;
SET SESSION MAX_EXECUTION_TIME=3000;
SET @campaign='${campaign}';
SET @snapshot_start=UTC_TIMESTAMP(3);
START TRANSACTION WITH CONSISTENT SNAPSHOT;
SELECT 'I', DATABASE(), @@server_uuid, ${isoSql('@snapshot_start')};
SET @email_id=(SELECT id FROM emails WHERE SHA2(id,256)=@campaign LIMIT 2);
SELECT 'T', email_count, delivered_count, failed_count, opened_count FROM emails WHERE id=@email_id;
${totalsOnly ? '' : `SELECT 'R', SHA2(LOWER(TRIM(member_email)),256), ${isoSql('delivered_at')}, ${isoSql('failed_at')}, ${isoSql('opened_at')} FROM email_recipients WHERE email_id=@email_id LIMIT ${maxRows + 1};`}
SELECT 'E', COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('emails','email_recipients') AND engine='InnoDB';
ROLLBACK;
SELECT 'END';
`
    const ssh = spawnSync('/usr/bin/ssh', ghostSshArgs(
        `exec /usr/bin/timeout -k 2s 20s sh -c ${shellQuote(remoteCommand)}`,
    ), { input: sql, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
        env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['pipe', 'pipe', 'pipe'] })
    return sshOutput(ssh)
}

function timestamp(value) {
    requireTrue(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && new Date(value).toISOString() === value)
    return value
}
// No proxy input, no recipient scan. Only a successful, complete read on the
// independently pinned Ghost identity may turn an absent totals row into null.
export function decodePinnedTotals(wire, {databaseName, serverUuid}) {
    const lines = wire.split('\n')
    requireTrue(lines.pop() === '' && lines.pop() === 'END' && lines.pop() === 'E\t2')
    const fields = lines.shift()?.split('\t')
    requireTrue(fields?.length === 4 && fields[0] === 'I' && fields[1] === databaseName && fields[2] === serverUuid)
    timestamp(fields[3])
    if (lines.length === 0) return null
    const [tag,...raw] = lines[0].split('\t')
    requireTrue(lines.length === 1 && tag === 'T' && raw.length === 4 && raw.every(x => /^(?:0|[1-9]\d*)$/.test(x) && Number.isSafeInteger(Number(x))))
    const [recipients,delivered,failed,opened] = raw.map(Number)
    requireTrue([delivered,failed,opened].every(n => n <= recipients))
    return {recipients,delivered,failed,opened}
}
export function readPinnedGhostTotals(campaignSha256, pins) {
    try { return decodePinnedTotals(readGhost(campaignSha256, true), pins) }
    catch { throw new Error('ghost_read_failed') }
}
export function decode(wire, campaignSha256) {
    const lines = wire.split('\n')
    requireTrue(lines.length >= 6 && lines.length <= maxRows + 5 && lines.pop() === '' && lines.pop() === 'END' && lines.pop() === 'E\t2')
    const [identity, summary, ...rows] = lines
    const fields = identity.split('\t')
    const [tag, databaseName, serverUuid, readAtUtc] = fields
    requireTrue(fields.length === 4 && tag === 'I' && /^[A-Za-z0-9_-]{1,64}$/.test(databaseName) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(serverUuid))
    timestamp(readAtUtc)
    const [totalsTag, ...counts] = summary.split('\t')
    requireTrue(totalsTag === 'T' && counts.length === 4 && counts.every(c => /^(?:0|[1-9]\d{0,4})$/.test(c) && Number(c) <= maxRows))
    const [recipientCount, delivered, failed, opened] = counts.map(Number)
    requireTrue(recipientCount > 0 && rows.length === recipientCount)
    const totals = { recipients: recipientCount, delivered, failed, opened }
    const seen = new Set()
    const observed = { delivered: 0, failed: 0, opened: 0 }
    const recipients = rows.map(row => {
        const [type, digest, ...dates] = row.split('\t')
        requireTrue(type === 'R' && isDigest(digest) && digest !== emptyDigest && !seen.has(digest) && dates.length === 3)
        seen.add(digest)
        const [deliveredAt, failedAt, openedAt] = dates.map(d => d === 'NULL' ? null : timestamp(d))
        if (deliveredAt !== null) observed.delivered++
        if (failedAt !== null) observed.failed++
        if (openedAt !== null) observed.opened++
        return { digest, deliveredAt, failedAt, openedAt }
    })
    requireTrue(Object.keys(observed).every(k => observed[k] === totals[k]))
    recipients.sort((a, b) => a.digest < b.digest ? -1 : 1)
    return { version: 1, campaignSha256, readAtUtc, databaseName, serverUuid, recipients, totals }
}

// Linux controller. Walk trusted directories by pinned FD, not realpath/check/open.
// No writable shared ancestor, symlink component, ambiguous spelling or in-repo output.
const dirFlags = F.O_RDONLY | F.O_DIRECTORY | F.O_NOFOLLOW
const fdPath = fd => `/proc/self/fd/${fd}`
function destination(file) {
    requireTrue(path.isAbsolute(file) && path.resolve(file) === file && !/[\x00-\x1f\x7f]/.test(file))
    requireTrue(file !== repo && !file.startsWith(repo + '/') && !/\/\.hermes\/(?:profiles\/[^/]+\/)?workspace(?:\/|$)/.test(file))
    const dirs = path.dirname(file).split('/').filter(Boolean)
    requireTrue(dirs.length > 0 && path.basename(file).endsWith('.json'))
    const uid = process.geteuid()
    let fd = openSync('/', dirFlags)
    try {
        for (const dir of dirs) {
            const next = openSync(`${fdPath(fd)}/${dir}`, dirFlags)
            closeSync(fd); fd = next
            const s = fstatSync(fd)
            requireTrue((s.uid === uid || s.uid === 0) && (s.mode & 0o022) === 0)
        }
        const s = fstatSync(fd)
        requireTrue(s.uid === uid && (s.mode & 0o777) === 0o700)
        const target = `${fdPath(fd)}/${path.basename(file)}`
        requireTrue(lstatSync(target, { throwIfNoEntry: false }) === undefined)
        return { fd, target }
    } catch (error) { closeSync(fd); throw error }
}
function publish({ fd, target }, snapshot) {
    const bytes = JSON.stringify(snapshot) + '\n'
    const stage = `${fdPath(fd)}/.ghost-snapshot-${randomUUID()}.partial`
    const out = openSync(stage, F.O_WRONLY | F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW, 0o600)
    try {
        try {
            const stat = fstatSync(out)
            requireTrue(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600)
            writeFileSync(out, bytes); fsyncSync(out)
            requireTrue(fstatSync(out).size === Buffer.byteLength(bytes))
        } finally { closeSync(out) }
        linkSync(stage, target) // atomic publication; EEXIST even for a dangling symlink
    } finally { unlinkSync(stage) }
    fsyncSync(fd)
}

function main() {
let state = 'invalid_arguments'
try {
    const [campaign, file] = process.argv.slice(2)
    requireTrue(process.argv.length === 4 && isDigest(campaign))
    state = 'unsafe_destination'
    const dest = destination(file)
    try {
        state = 'ghost_read_failed'
        const snapshot = decode(readGhost(campaign), campaign)
        state = 'snapshot_publication_failed'
        publish(dest, snapshot)
        console.log(JSON.stringify({ state: 'snapshot_written', totals: snapshot.totals, ghostStateSha256: ghostStateSha256(snapshot, snapshot) }))
    } finally { closeSync(dest.fd) }
} catch (error) {
    // Never print subprocess output, paths, identifiers, recipient hashes or driver errors.
    console.error(JSON.stringify(failureReceipt(state, error))); process.exitCode = 1
}
}
if (import.meta.main) main()
