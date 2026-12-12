/** Standalone, opt-in. Dedicated native Linux runner; see mysql84/README.md
 * and .github/workflows/retention-mysql84.yaml for the exact isolated launch.
 * No image entrypoint, Docker socket in container, external DB or app singleton.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import mariadb from 'mariadb'
import { Prisma, PrismaClient } from '../../lib/generated/index.js'
import { applyLargeJournalPart, persistLargePlan, readLargeJournal, suspendLargeJournal, resumeLargeJournal, JournalCommitUnknown, JournalHeaderDeadlock, type JournalDatabase, type ScopedPartMutation } from '../../service/newsletter-retention-large-journal.js'
import { sealPlan, type SealedPlan, type LargePlanRows } from '../../service/newsletter-retention-large-plan.js'
import { exerciseLargeExecutor } from './large-executor-mysql84.js'
import { exerciseLargePilot } from './large-pilot-mysql84.js'
import { exerciseNativePilotGate } from './large-pilot-native-gate-mysql84.js'
import { exerciseManualResume } from './large-resume-mysql84.js'
import { exerciseLargeMigrations } from './large-migrations-mysql84.js'
import { exerciseReservations, isLargeReservationConflict } from './large-reservations-mysql84.js'
import { exerciseLargeSnapshot } from './large-snapshot-mysql84.js'
import { dropCommitAck } from './mysql84/commit-ack.js'

const collations = ['utf8mb4_0900_ai_ci', 'utf8mb4_unicode_ci', 'latin1_swedish_ci'] as const
const hex = (n: number) => randomBytes(n).toString('hex')
const hash = (s: string) => createHash('sha256').update(s).digest('hex')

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

// Only these two transactions touch the journal during this race. Poll from
// the uncommitted winner; the existing data_locks grant is sufficient. Match
// the competing physical thread and unique index, not just any waiting lock.
async function waitForHeaderInsert(tx: Prisma.TransactionClient, contender: bigint) {
    const deadline = performance.now() + 10_000
    while (performance.now() < deadline) {
        const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT /*+ MAX_EXECUTION_TIME(1000) */ COUNT(*) AS n
            FROM performance_schema.data_locks WHERE ENGINE = 'INNODB' AND THREAD_ID = ${contender}
              AND OBJECT_SCHEMA = DATABASE() AND OBJECT_NAME = 'NewsletterRetentionLargeJournal'
              AND INDEX_NAME = 'uq_retention_large_campaign' AND LOCK_TYPE = 'RECORD' AND LOCK_STATUS = 'WAITING'`
        if (Number(n) > 0) return
        await sleep(25)
    }
    assert.fail('competing header INSERT did not wait on the unique campaign key')
}

async function sealRace(clients: [PrismaClient, PrismaClient], siteId: string, batchId: string, plans: [SealedPlan, SealedPlan], lockGap: boolean) {
    const gate = Promise.withResolvers<void>(), partsWritten = Promise.withResolvers<boolean>()
    const sessions = new Map<number, bigint>(), ownProbeAtError: number[] = []
    const attempts = await Promise.allSettled(clients.map((client, index) => {
        const db: JournalDatabase = { $transaction: (work, options) => client.$transaction(async tx => {
            const [{ id }] = await tx.$queryRaw<{ id: bigint }[]>`SELECT PS_CURRENT_THREAD_ID() AS id`
            const attempt = plans[index].planSha256
            assert.equal(await tx.$executeRaw`INSERT INTO FixtureSealProbe (id) VALUES (${attempt})`, 1)
            if (lockGap) assert.deepEqual(await tx.$queryRaw`SELECT ordinal FROM NewsletterRetentionLargeJournal FORCE INDEX (uq_retention_large_campaign)
                WHERE siteId = ${siteId} AND batchId = ${batchId} FOR UPDATE`, [])
            sessions.set(index, id)
            if (sessions.size === 2) gate.resolve()
            await gate.promise
            assert.equal(sessions.size, 2, 'both transactions must reach the barrier')
            const contender = sessions.get(1)!
            assert.notEqual(sessions.get(0), contender, 'separate physical connections required')
            // Gap races: neither real header INSERT can pass the other RR
            // transaction's missing-key lock until InnoDB chooses a victim.
            // Full race: withhold the contender until ALL winner writes and
            // seal readback finish, so no winner part INSERT can form a cycle.
            if (!lockGap && index === 1) assert(await partsWritten.promise, 'winner did not finish its seal')
            try {
                const result = await work(tx)
                if (!lockGap && index === 0) {
                    partsWritten.resolve(true)
                    await waitForHeaderInsert(tx, contender) // before returning to Prisma for COMMIT
                }
                return result
            } catch (error) {
                // Before Prisma gets the rejection and issues its own ROLLBACK:
                // 1213 must have undone earlier DML; 1062 undoes only the INSERT.
                // Read-only observation, never resume work on the victim transaction.
                const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM FixtureSealProbe WHERE id = ${attempt}`
                ownProbeAtError[index] = rows.length
                throw error
            }
        }, options) }
        // If setup fails, unblock the peer and fail the oracle, not the CI timeout.
        return persistLargePlan(db, plans[index]).finally(() => { gate.resolve(); partsWritten.resolve(false) })
    }))
    assert.deepEqual(attempts.map(x => x.status).sort(), ['fulfilled', 'rejected'])
    const winner = attempts.findIndex(x => x.status === 'fulfilled'), plan = plans[winner]
    const loser = attempts[1 - winner]; assert(loser.status === 'rejected')
    if (lockGap) assert(loser.reason instanceof JournalHeaderDeadlock, 'missing-key race requires a header 1213')
    else {
        assert.equal(winner, 0, 'full-size holder must win')
        assert(isLargeReservationConflict(loser.reason), 'waiting header requires a 1062')
    }
    assert.equal(ownProbeAtError[1 - winner], lockGap ? 0 : 1,
        'the reported loser outcome must match actual server rollback scope')
    const reader = clients[1 - winner] // independent of the winner's physical connection
    assert.deepEqual(await reader.$queryRaw`SELECT id FROM FixtureSealProbe WHERE id IN (${plans[0].planSha256}, ${plans[1].planSha256})`,
        [{ id: plan.planSha256 }])
    assert.deepEqual(await reader.$queryRaw`SELECT planSha256, ordinal FROM NewsletterRetentionLargeJournal
        WHERE siteId = ${siteId} AND batchId = ${batchId}`, [{ planSha256: plan.planSha256, ordinal: 0 }])
    assert.deepEqual(await readLargeJournal(reader, plan.planSha256), { plan, receipts: [], nextOrdinal: 1,
        state: 'open', stateVersion: 0, finalEvidence: null })
    assert.equal(await readLargeJournal(reader, plans[1 - winner].planSha256), null)
    return plan
}

async function exercise(writer: PrismaClient, observer: PrismaClient, databaseName: string, uuid: string,
    dir: string, makeClient: (path?: string) => PrismaClient) {
    const { rows, scope, plan: first } = largeFixture(databaseName, uuid)
    await writer.$executeRaw`CREATE TABLE FixtureSealProbe (id CHAR(64) PRIMARY KEY) ENGINE=InnoDB`
    // Each induced race must independently prove a header 1213 and rollback
    // before the full-size duplicate race can run. No retries or skips.
    for (let n = 1; n <= 8; n++) {
        const batchId = `seal-race-${n}`, parent = { ...rows.B[0], id: `${batchId}-p`, batchId }
        const child = { ...rows.M[0], id: `${batchId}-m`, messageId: `${batchId}-ses`, newsletterBatchId: parent.id }
        const small = { B: [parent], M: [child], E: [], N: [] }
        const raceScope = { ...scope, batchId, campaignSha256: hash(batchId), expected: { B: 1, M: 1, E: 0, N: 0 } }
        await sealRace([writer, observer], scope.siteId, batchId, [sealPlan(raceScope, small),
            sealPlan({ ...raceScope, manifestSha256: hash('other fixture manifest') }, small)], true)
    }
    console.log('PASS: 8/8 gap-lock seals: header 1213, victim probe rolled back, one complete winner each')
    const other = sealPlan({ ...scope, manifestSha256: hash('other fixture manifest') }, rows)
    const plan = await sealRace([writer, observer], scope.siteId, scope.batchId, [first, other], false)
    console.log(`PASS: full-size seal: ${plan.parts.length} parts before observed header wait, header 1062, loser probe intact before rollback, one complete winner`)
    const read = () => readLargeJournal(observer, plan.planSha256)
    const initial = await read(); assert(initial)
    await assert.rejects(writer.$executeRaw`UPDATE NewsletterRetentionLargeJournal SET affectedRows = 1
        WHERE planSha256 = ${plan.planSha256} AND ordinal = 1`, /ck_retention_large_shape/i)

    // Only the callback's effects are synthetic. Seed from source rows, not journal
    // output, so a misplaced/missing part cannot manufacture its own targets.
    await writer.$executeRaw`CREATE TABLE FixtureKey (parentId VARCHAR(64) NOT NULL, kind CHAR(1) NOT NULL,
        id VARCHAR(64) NOT NULL, PRIMARY KEY (parentId, kind, id)) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    const owner = new Map(rows.M.map(m => [m.messageId, m.newsletterBatchId]))
    const seeds: [string, string, string][] = []
    for (const b of rows.B) seeds.push([b.id, 'B', b.id])
    for (const kind of ['M', 'E'] as const) for (const c of rows[kind]) seeds.push([c.newsletterBatchId, kind, c.id])
    for (const n of rows.N) seeds.push([owner.get(n.messageId)!, 'N', n.id])
    const sentinel = { parentId: 'unrelated', kind: 'N', id: rows.N[0].id }
    seeds.push([sentinel.parentId, sentinel.kind, sentinel.id])
    for (let i = 0; i < seeds.length; i += 1000) {
        const slice = seeds.slice(i, i + 1000)
        const values = slice.map(([p, k, id]) => Prisma.sql`(${p}, ${k}, ${id})`)
        assert.equal(await writer.$executeRaw`INSERT INTO FixtureKey (parentId, kind, id) VALUES ${Prisma.join(values)}`, slice.length)
    }
    const count = async () => Number((await observer.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM FixtureKey`)[0].n)
    let calls = 0
    const mutate = (partial = false): ScopedPartMutation<Prisma.TransactionClient> => async (tx, part) => {
        calls++
        const { parentId, table, rows: tuples } = JSON.parse(part.bodyJson)
        // Bound values compare under the column's collation. No JSON_TABLE column
        // silently inherits a database/connection collation for an implicit join.
        const ids = (tuples as string[][]).map(t => t[0]).slice(partial ? 1 : 0)
        const affected = await tx.$executeRaw`DELETE FROM FixtureKey
            WHERE parentId = ${parentId} AND kind = ${table} AND id IN (${Prisma.join(ids)})`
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

    // Acquire the exact header mutex and keep it through a real >7 s wait.
    // Start the contender only after lock acquisition. Never shorten the server
    // lock wait timeout here: that could mask a missing journal timeout.
    const locked = Promise.withResolvers<void>()
    const holder = writer.$transaction(async tx => {
        const header = await tx.$queryRaw<{ ordinal: number }[]>`SELECT ordinal FROM NewsletterRetentionLargeJournal
            WHERE planSha256 = ${plan.planSha256} AND ordinal = 0 FOR UPDATE`
        assert.deepEqual(header, [{ ordinal: 0 }]); locked.resolve()
        const until = performance.now() + 10_000
        // The isolated server has no other traffic. Observe InnoDB's actual
        // waiter on this schema's journal, not just two overlapping JS promises.
        for (;;) {
            const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM performance_schema.data_locks
                WHERE OBJECT_SCHEMA = DATABASE() AND OBJECT_NAME = 'NewsletterRetentionLargeJournal' AND LOCK_STATUS = 'WAITING'`
            if (Number(n) > 0) break
            assert(performance.now() < until, 'did not observe InnoDB waiting on the header')
            await sleep(50)
        }
        await sleep(10_000) // Keep the mutex >7 seconds starting from the observed wait.
    }, { timeout: 30_000 })
    await Promise.race([locked.promise, holder.then(() => assert.fail('lock not held'))])
    const started = performance.now()
    await Promise.all([holder, assert.rejects(applyLargeJournalPart(observer, plan, 1, mutate()),
        (e: unknown) => e instanceof Error && !(e instanceof JournalCommitUnknown)).then(() => {
        // 7 s is the interactive transaction budget, NOT an end-to-end ceiling:
        // the adapter can await the blocked statement and rollback after expiry.
        // Allow the 10 s holder, plan verification and CI jitter, but not a full
        // default InnoDB lock timeout. Measure the API, not the holder's Promise.
        const elapsed = performance.now() - started
        assert(elapsed < 20_000, 'header contention exceeded 20 s fixture bound')
        console.log(`Header contention: API rejected after ${Math.round(elapsed)} ms (fixture bound 20 s; transaction budget 7 s)`)
    })])
    assert.equal(calls, 1); assert.equal(await count(), seeds.length); assert.deepEqual(await read(), initial)

    await suspendLargeJournal(writer, plan, 0)
    const suspended = await read(); assert(suspended)
    assert.deepEqual([suspended.state, suspended.stateVersion, suspended.nextOrdinal], ['suspended', 1, null])
    await assert.rejects(applyLargeJournalPart(observer, plan, 1, mutate()), /not open/)
    await assert.rejects(resumeLargeJournal(observer, plan, 0), /transition refused/)
    assert.equal(calls, 1); assert.equal(await count(), seeds.length)
    await resumeLargeJournal(writer, plan, 1)
    const resumed = await read(); assert(resumed)
    assert.deepEqual([resumed.state, resumed.stateVersion, resumed.nextOrdinal], ['open', 2, 1])

    const race = await Promise.all([writer, observer].map(db => applyLargeJournalPart(db, plan, 1, mutate())))
    assert.deepEqual(race.map(r => r.outcome).sort(), ['alreadyCommitted', 'committed'])
    assert.deepEqual(race[0].receipt, race[1].receipt)
    assert.equal(calls, 2)
    assert.equal(await count(), seeds.length - plan.parts[0].rowCount)
    const receipts = [race[0].receipt]
    // Actually lose the transport AFTER mysqld confirms COMMIT but BEFORE
    // Prisma sees the OK. Observe on the other direct socket; do not retry.
    const relay = await dropCommitAck(dir), uncertain = makeClient(relay.path)
    try {
        const part = plan.parts[1], before = calls
        await uncertain.$connect()
        relay.arm()
        await assert.rejects(applyLargeJournalPart(uncertain, plan, part.ordinal, mutate()),
            (e: unknown) => e instanceof JournalCommitUnknown && e.ordinal === part.ordinal && e.planSha256 === plan.planSha256)
        relay.assertDropped(); assert.equal(calls, before + 1)
        const stored = await read()
        assert(stored); assert.equal(stored.receipts.length, 2); assert.equal(stored.nextOrdinal, 3)
        assert.deepEqual(stored.receipts[0], receipts[0]); assert.equal(stored.receipts[1].partSha256, part.partSha256)
        assert.equal(await count(), seeds.length - plan.parts[0].rowCount - part.rowCount)
        receipts.push(stored.receipts[1])
        console.log('PASS: COMMIT accepted, real server OK withheld, receipt observed without replay')
    } finally { try { await uncertain.$disconnect() } finally { await relay.close() } }
    for (const part of plan.parts.slice(2)) {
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
    const final = await read(); assert(final)
    assert.equal(final.state, 'open', 'all receipts alone must not close a campaign'); assert.equal(final.finalEvidence, null)
    assert.deepEqual(final.plan, plan); assert.deepEqual(final.receipts, receipts); assert.equal(final.nextOrdinal, null)
    assert.deepEqual(await observer.$queryRaw`SELECT parentId, kind, id FROM FixtureKey`, [sentinel])
}

async function run() {
    const collation = process.argv[3] as typeof collations[number]
    assert.deepEqual(process.argv.slice(2), ['--disposable-mysql84', collation], 'explicit disposable fixture opt-in required')
    assert(collations.includes(collation), 'explicit supported connection collation required')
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
    const preapplied = `d${hex(12)}`
    const setup = { user:`g${hex(10)}`, password:hex(32) }, limited = { user:`e${hex(10)}`, password:hex(32) }
    const args = ['--no-defaults', `--datadir=${data}`, `--socket=${socketPath}`, `--pid-file=${pid}`, `--tmpdir=${dir}`,
        '--character-set-server=utf8mb4', '--collation-server=utf8mb4_0900_ai_ci',
        '--innodb-buffer-pool-size=768M', '--performance-schema-instrument=transaction=ON',
        '--performance-schema-consumer-events-transactions-current=ON', '--performance-schema-consumer-events-transactions-history-long=ON',
        '--skip-networking', '--mysqlx=OFF', '--skip-log-bin', '--secure-file-priv=NULL', '--persisted-globals-load=OFF']
    const opts = { cwd: dir, env: { HOME: dir, TMPDIR: dir, TZ: 'UTC', PATH: '/usr/bin:/bin', NODE_ENV: 'test' as const } }
    try {
        assert.match(execFileSync(mysqld, ['--no-defaults', '--version'], { ...opts, encoding: 'utf8' }), /\b8\.4\.7\b/)
        execFileSync(mysqld, [...args, '--initialize', `--log-error=${join(dir, 'init.log')}`],
            { ...opts, timeout: 120_000, killSignal: 'SIGKILL', stdio: 'ignore' })
        // Never log bootstrap SQL or use the generated, expired root credential.
        const bootstrap = [ `CREATE USER '${user}'@'localhost' IDENTIFIED BY '${password}';`, ...[database, preapplied].flatMap(name => [
            `CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;`,
            `GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, SELECT, INSERT, UPDATE, DELETE ON ${name}.* TO '${user}'@'localhost';`
        ]), `GRANT SELECT ON performance_schema.data_locks TO '${user}'@'localhost';`,
            `GRANT SELECT ON performance_schema.data_lock_waits TO '${user}'@'localhost';`,
            `GRANT SELECT ON performance_schema.events_transactions_history_long TO '${user}'@'localhost';`,
            `GRANT SELECT ON performance_schema.metadata_locks TO '${user}'@'localhost';`,
            `CREATE USER '${limited.user}'@'localhost' IDENTIFIED BY '${limited.password}';`,
            `CREATE USER '${setup.user}'@'localhost' IDENTIFIED BY '${setup.password}';`,
            // Disposable provisioner only. Column grants cannot be issued until the real tables exist.
            `GRANT SELECT, INSERT, UPDATE, DELETE ON ${database}.* TO '${setup.user}'@'localhost' WITH GRANT OPTION;` ]
        writeFileSync(init, bootstrap.join('\n') + '\n', { flag: 'wx', mode: 0o600 })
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
            const client = (path = socketPath, schema = database, login = { user, password }) => new PrismaClient({ adapter: new PrismaMariaDb({ socketPath: path, database: schema, ...login, collation,
                cachingRsaPublicKey: join(data, 'public_key.pem'), allowPublicKeyRetrieval: false, connectionLimit: 1,
                connectTimeout: 5000, acquireTimeout: 10000 }), transactionOptions: { timeout: 60_000, maxWait: 15_000 } })
            const writer = client(), observer = client(), migrated = client(socketPath, preapplied)
            try {
                for (const db of [writer, observer]) {
                    const [id] = await db.$queryRaw<{ v: string; db: string; uuid: string; sock: string; acct: string; serverColl: string; dbColl: string; connColl: string }[]>`
                        SELECT VERSION() AS v, DATABASE() AS db, @@server_uuid AS uuid, @@socket AS sock, CURRENT_USER() AS acct,
                            @@collation_server AS serverColl, @@collation_database AS dbColl, @@collation_connection AS connColl`
                    assert.match(id.v, /^8\.4\.7(?:-|$)/)
                    assert.deepEqual([id.serverColl, id.dbColl, id.connColl], [collations[0], collations[0], collation])
                    assert.deepEqual([id.db, id.uuid, id.sock, id.acct], [database, uuid, socketPath, `${user}@localhost`])
                }
                const fixture = { dir, socketPath, uuid, user }
                const target = { db: writer, database }
                await exerciseLargeMigrations({ ...fixture, clean: target, preapplied: { db: migrated, database: preapplied },
                    password, nodeBinary: '/usr/local/bin/node', schemaEngine: '/fixture/node_modules/@prisma/engines/schema-engine-rhel-openssl-3.0.x' })
                console.log('PASS: clean deploy / preapplied resolve / migration drift')
                await exerciseLargeSnapshot({ ...fixture, ...target, observer })
                console.log('PASS: large snapshot / live drift / source isolation')
                await exerciseReservations({ ...fixture, ...target, observer })
                await exercise(writer, observer, database, uuid, dir, client)
                const grantor = client(socketPath, database, setup), principal = `'${limited.user}'@'localhost'`
                try {
                    for (const table of ['NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications']) {
                        await grantor.$executeRawUnsafe(`GRANT SELECT, DELETE ON ${database}.${table} TO ${principal}`)
                    }
                    await grantor.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE ON ${database}.NewsletterRetentionLargeJournal TO ${principal}`)
                    await grantor.$executeRawUnsafe(`GRANT SELECT ON ${database}.NewsletterNotificationOrphan TO ${principal}`)
                    await grantor.$executeRawUnsafe(`GRANT SELECT (id, messageId) ON ${database}.SystemMails TO ${principal}`)
                } finally { await grantor.$disconnect() }
                const executorFixture = { ...fixture, ...target, observer, ghostTarget: { db: migrated, database: preapplied }, makeClient: client, collation,
                    restricted: { user:limited.user, client:() => client(socketPath, database, limited) } }
                await exerciseLargeExecutor(executorFixture)
                const openPilotPool = () => mariadb.createPool({ socketPath, database, collation, ...limited,
                    cachingRsaPublicKey:join(data,'public_key.pem'), allowPublicKeyRetrieval:false, connectionLimit:1,
                    minimumIdle:0, connectTimeout:5000, acquireTimeout:10000 })
                await exerciseNativePilotGate(executorFixture,openPilotPool)
                await exerciseLargePilot(executorFixture,openPilotPool)
                await exerciseManualResume(executorFixture)
                const tables = await observer.$queryRaw<{ name: string; coll: string }[]>`SELECT TABLE_NAME AS name, TABLE_COLLATION AS coll
                    FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND (TABLE_NAME LIKE 'Newsletter%' OR TABLE_NAME = 'FixtureKey')`
                assert(tables.some(t => t.name === 'FixtureKey') && ['NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications',
                    'NewsletterNotificationOrphan','NewsletterRetentionLargeJournal'].every(name => tables.some(t => t.name === name)))
                assert(tables.every(t => t.coll === 'utf8mb4_unicode_ci'))
            } finally { await Promise.all([writer.$disconnect(), observer.$disconnect(), migrated.$disconnect()]) }
        } finally {
            child.kill('SIGTERM')
            const kill = setTimeout(() => child.kill('SIGKILL'), 10_000)
            try { await closed } finally { clearTimeout(kill) }
        }
    } finally { rmSync(dir, { recursive: true, force: true }) }
}

void run().then(() => console.log(`PASS: MySQL 8.4.7 journal, connection ${process.argv[3]}`)).catch(error => {
    // Print the failure location, not a driver/assertion message containing inputs.
    const location = error instanceof Error && error.stack?.match(/(?:retention-large-journal-mysql84\.integration|large-(?:migrations|reservations|snapshot|executor|pilot-native-gate|pilot|resume|message-deadlock)-mysql84|large-pilot-small-lane|retention-pilot-resume(?:-lock)?|large-mysql84-fixture|commit-ack)\.ts:\d+(?::\d+)?/)?.[0]
    console.error(`FAIL: disposable MySQL 8.4 large journal (${location || 'setup'}); SQL and credentials withheld`)
    process.exitCode = 1
})
