/** Standalone, opt-in. NOT a default Vitest suite. Dedicated Linux CI runner only.
 * Prerequisite: preload a trusted image derived from mysql:8.4 with Bun at
 * /usr/local/bin/bun, this checkout's test, service sources, migration, locked
 * dependencies and generated Prisma client at /fixture. Do not copy .env files.
 * Set IMAGE_ID to that local image's immutable sha256 ID (not a service name).
 * Example launch; no pulls, bind mounts, inherited Docker context or TCP ports:
 *   env -i HOME=/nonexistent /usr/bin/docker --config /nonexistent --host unix:///var/run/docker.sock \
 *     run --pull=never --rm --init --network none --read-only --cap-drop ALL \
 *     --security-opt no-new-privileges --user mysql --tmpfs /tmp:rw,nosuid,nodev,mode=1777,size=1g \
 *     --tmpfs /var/lib/mysql:rw,nosuid,nodev,size=1m -w /fixture --entrypoint /usr/local/bin/bun \
 *     "$IMAGE_ID" --no-env-file tests/integration/retention-large-journal-mysql84.integration.ts --disposable-mysql84
 * The tiny second tmpfs masks the base image's VOLUME; it is never used.
 * No image entrypoint, Docker socket in the container, migration CLI or app singleton.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import { PrismaClient } from '../../lib/generated/index.js'
import { applyLargeJournalPart, persistLargePlan, readLargeJournal, type ScopedPartMutation, type JournalTx } from '../../service/newsletter-retention-large-journal.js'
import { sealPlan, type LargePlanRows } from '../../service/newsletter-retention-large-plan.js'

const hex = (n: number) => randomBytes(n).toString('hex')
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const migration = new URL('../../prisma/migrations/20261209120000_add_newsletter_retention_large_journal/migration.sql', import.meta.url)

function largeFixture(databaseName: string, serverUuid: string) {
    const siteId = hex(12), batchId = hex(12), created = new Date(0)
    const rows: { [K in keyof LargePlanRows]: LargePlanRows[K][number][] } = { B: [], M: [], E: [], N: [] }
    for (let i = 0; i < 12; i++) {
        const parent = `p${i}`
        rows.B.push({ id: parent, siteId, batchId, created })
        for (let j = 0; j < 1000; j++) rows.M.push({ id: `${parent}/row${j}`, messageId: `${parent}/m${j}`, newsletterBatchId: parent, created })
        for (let j = 0; j < 1500; j++) rows.N.push({ id: `${parent}/n${j}`, notificationId: `${parent}/event${j}`,
            messageId: `${parent}/m${j % 1000}`, created, timestamp: created })
        rows.E.push({ id: `${parent}/e`, messageId: `${parent}/failed`, newsletterBatchId: parent, created })
    }

    const scope = { partSize: 500 as const, databaseName, serverUuid, siteId, batchId, campaignSha256: hash(batchId), manifestSha256: hash(hex(16)),
        ghostStateSha256: hash(hex(16)), cutoffUtc: new Date(1).toISOString(), expected: { B: 12, M: 12000, E: 12, N: 18000 } }
    return { rows, scope, plan: sealPlan(scope, rows) }
}

async function exercise(writer: PrismaClient, observer: PrismaClient, databaseName: string, uuid: string) {
    // Use the checked-in DDL, not ORM db push or a duplicated CREATE TABLE.
    await writer.$executeRawUnsafe(readFileSync(migration, 'utf8'))
    const { rows, scope, plan } = largeFixture(databaseName, uuid)
    const read = () => readLargeJournal(observer, plan.planSha256)
    assert.equal(await read(), null)
    await persistLargePlan(writer, plan)
    const initial = { plan, receipts: [], nextOrdinal: 1 }
    assert.deepEqual(await read(), initial)
    const other = sealPlan({ ...scope, manifestSha256: hash('other fixture manifest') }, rows)
    await assert.rejects(persistLargePlan(writer, other)) // same campaign, different PK
    assert.equal(await readLargeJournal(observer, other.planSha256), null)
    await assert.rejects(writer.$executeRaw`UPDATE NewsletterRetentionLargeJournal SET affectedRows = 1
        WHERE planSha256 = ${plan.planSha256} AND ordinal = 1`, /ck_retention_large_shape/i)

    // Only the callback's effects are synthetic. Seed from source rows, not journal
    // output, so a misplaced/missing part cannot manufacture its own targets.
    await writer.$executeRaw`CREATE TABLE FixtureKey (parentId VARCHAR(64) NOT NULL, kind CHAR(1) NOT NULL,
        id VARCHAR(64) NOT NULL, PRIMARY KEY (parentId, kind, id)) ENGINE=InnoDB`
    const owner = new Map(rows.M.map(m => [m.messageId, m.newsletterBatchId]))
    const seeds: [string, string, string][] = []
    for (const b of rows.B) seeds.push([b.id, 'B', b.id])
    for (const kind of ['M', 'E'] as const) for (const c of rows[kind]) seeds.push([c.newsletterBatchId, kind, c.id])
    for (const n of rows.N) seeds.push([owner.get(n.messageId)!, 'N', n.id])
    const sentinel = { parentId: 'unrelated', kind: 'N', id: rows.N[0].id }
    seeds.push([sentinel.parentId, sentinel.kind, sentinel.id])
    for (let i = 0; i < seeds.length; i += 1000) {
        const slice = seeds.slice(i, i + 1000)
        assert.equal(await writer.$executeRaw`INSERT INTO FixtureKey (parentId, kind, id)
            SELECT j.p, j.k, j.id FROM JSON_TABLE(${JSON.stringify(slice)}, '$[*]' COLUMNS
            (p VARCHAR(64) PATH '$[0]', k CHAR(1) PATH '$[1]', id VARCHAR(64) PATH '$[2]')) AS j`, slice.length)
    }
    const count = async () => Number((await observer.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM FixtureKey`)[0].n)
    let calls = 0
    const mutate = (partial = false): ScopedPartMutation<JournalTx> => async (tx, part) => {
        calls++
        const { parentId, table, rows: tuples } = JSON.parse(part.bodyJson)
        const affected = await tx.$executeRaw`DELETE k FROM FixtureKey AS k JOIN JSON_TABLE(${part.bodyJson}, '$.rows[*]'
            COLUMNS (id VARCHAR(64) PATH '$[0]')) AS j ON j.id = k.id
            WHERE k.parentId = ${parentId} AND k.kind = ${table} AND k.id <> ${partial ? tuples[0][0] : ''}`
        if (partial) { assert(affected > 0); assert.equal(affected, part.rowCount - 1) }
        return affected
    }
    await assert.rejects(applyLargeJournalPart(writer, plan, 2, mutate()), /previous part not committed/)
    assert.equal(calls, 0)
    // Real DELETE, not an injected exception or a fabricated driver count.
    await assert.rejects(applyLargeJournalPart(writer, plan, 1, mutate(true)), /affected count mismatch/)
    assert.equal(calls, 1)
    assert.equal(await count(), seeds.length)
    assert.deepEqual(await read(), initial)

    const race = await Promise.all([writer, observer].map(db => applyLargeJournalPart(db, plan, 1, mutate())))
    assert.deepEqual(race.map(r => r.outcome).sort(), ['alreadyCommitted', 'committed'])
    assert.deepEqual(race[0].receipt, race[1].receipt)
    assert.equal(calls, 2)
    assert.equal(await count(), seeds.length - plan.parts[0].rowCount)
    const receipts = [race[0].receipt]
    for (const part of plan.parts.slice(1)) {
        const result = await applyLargeJournalPart(writer, plan, part.ordinal, mutate())
        assert.equal(result.outcome, 'committed')
        receipts.push(result.receipt)
    }
    for (const [i, receipt] of receipts.entries()) {
        assert.equal(receipt.ordinal, i + 1)
        assert.equal(receipt.affectedRows, plan.parts[i].rowCount)
        assert.equal(receipt.partSha256, plan.parts[i].partSha256)
    }
    assert.equal(calls, plan.parts.length + 1)
    assert.deepEqual(await read(), { plan, receipts, nextOrdinal: null })
    assert.deepEqual(await observer.$queryRaw`SELECT parentId, kind, id FROM FixtureKey`, [sentinel])
}

async function run() {
    assert.deepEqual(process.argv.slice(2), ['--disposable-mysql84'], 'explicit disposable fixture opt-in required')
    assert.equal(process.platform, 'linux')
    assert.notEqual(process.getuid!(), 0)
    assert.deepEqual(readdirSync('/sys/class/net'), ['lo'], '--network none required')
    assert.equal(statfsSync('/tmp').type, 0x01021994, 'private /tmp tmpfs required')
    for (const key of ['DB_URL', 'DATABASE_URL', 'DIRECT_URL', 'MYSQL_HOST', 'MYSQL_UNIX_PORT', 'DOCKER_HOST']) {
        assert(process.env[key] === undefined, `refusing ambient ${key}`)
    }
    const mysqld = '/usr/sbin/mysqld', dir = mkdtempSync('/tmp/j84-')
    const data = join(dir, 'data'), socketPath = join(dir, 'mysql.sock'), pid = join(dir, 'pid')
    const init = join(dir, 'bootstrap.sql'), log = join(dir, 'server.log')
    const database = `j${hex(12)}`, user = `u${hex(10)}`, password = hex(32)
    const args = ['--no-defaults', `--datadir=${data}`, `--socket=${socketPath}`, `--pid-file=${pid}`, `--tmpdir=${dir}`,
        '--skip-networking', '--mysqlx=OFF', '--skip-log-bin', '--secure-file-priv=NULL', '--persisted-globals-load=OFF']
    const opts = { cwd: dir, env: { HOME: dir, TMPDIR: dir, TZ: 'UTC', PATH: '/usr/bin:/bin', NODE_ENV: 'test' as const } }
    try {
        assert.match(execFileSync(mysqld, ['--no-defaults', '--version'], { ...opts, encoding: 'utf8' }), /\b8\.4\.\d+\b/)
        execFileSync(mysqld, [...args, '--initialize', `--log-error=${join(dir, 'init.log')}`],
            { ...opts, timeout: 120_000, killSignal: 'SIGKILL', stdio: 'ignore' })
        // Never log bootstrap SQL or use the generated, expired root credential.
        writeFileSync(init, `CREATE DATABASE ${database};\nCREATE USER '${user}'@'localhost' IDENTIFIED BY '${password}';\n` +
            `GRANT CREATE, SELECT, INSERT, UPDATE, DELETE ON ${database}.* TO '${user}'@'localhost';\n`, { flag: 'wx', mode: 0o600 })
        const child = spawn(mysqld, [...args, `--init-file=${init}`, `--log-error=${log}`], { ...opts, stdio: 'ignore' })
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
        let spawnError: Error | undefined
        child.once('error', e => { spawnError = e })
        try {
            const deadline = Date.now() + 120_000
            while (!(existsSync(log) && readFileSync(log, 'utf8').includes('ready for connections'))) {
                if (spawnError) throw spawnError
                assert(child.exitCode === null && !child.signalCode && Date.now() < deadline, 'fixture mysqld did not become ready')
                await sleep(100)
            }
            unlinkSync(init)
            assert.equal(readFileSync(pid, 'utf8').trim(), String(child.pid))
            assert(lstatSync(socketPath).isSocket())
            const uuid = /^server-uuid=([0-9a-f-]{36})$/m.exec(readFileSync(join(data, 'auto.cnf'), 'utf8'))?.[1]
            assert(uuid, 'missing private datadir UUID')
            const client = () => new PrismaClient({ adapter: new PrismaMariaDb({ socketPath, database, user, password,
                cachingRsaPublicKey: join(data, 'public_key.pem'), allowPublicKeyRetrieval: false, connectionLimit: 2,
                connectTimeout: 5000, acquireTimeout: 10000 }), transactionOptions: { timeout: 60_000, maxWait: 15_000 } })
            const writer = client(), observer = client()
            try {
                for (const db of [writer, observer]) {
                    const [id] = await db.$queryRaw<{ v: string; db: string; uuid: string; sock: string; acct: string }[]>`
                        SELECT VERSION() AS v, DATABASE() AS db, @@server_uuid AS uuid, @@socket AS sock, CURRENT_USER() AS acct`
                    assert.match(id.v, /^8\.4\.\d+/)
                    assert.deepEqual([id.db, id.uuid, id.sock, id.acct], [database, uuid, socketPath, `${user}@localhost`])
                }
                await exercise(writer, observer, database, uuid)
            } finally { await Promise.all([writer.$disconnect(), observer.$disconnect()]) }
        } finally {
            child.kill('SIGTERM')
            const kill = setTimeout(() => child.kill('SIGKILL'), 10_000)
            try { await closed } finally { clearTimeout(kill) }
        }
    } finally { rmSync(dir, { recursive: true, force: true }) }
}

void run().then(() => console.log('PASS: disposable MySQL 8.4 large journal')).catch(error => {
    // Print the failure location, not a driver/assertion message containing inputs.
    const location = error instanceof Error && error.stack?.match(/retention-large-journal-mysql84\.integration\.ts:\d+(?::\d+)?/)?.[0]
    console.error(`FAIL: disposable MySQL 8.4 large journal (${location || 'setup'}); SQL and credentials withheld`)
    process.exitCode = 1
})
