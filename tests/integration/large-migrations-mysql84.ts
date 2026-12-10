/** Hosted fixture hook, not a CLI. Requires two EMPTY schemas with schema-scoped DDL/DML
 * on the harness's non-networked server, locked Prisma CLI + matching native schema-engine,
 * and a supported Node executable baked into the image (not npx). No migration history edits. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertFixture, type Fixture, type Target } from './large-mysql84-fixture.js'

const source = fileURLToPath(new URL('../../prisma/', import.meta.url))
const cli = fileURLToPath(new URL('../../node_modules/prisma/build/index.js', import.meta.url))
const journal = '20261209120000_add_newsletter_retention_large_journal'
type Input = Fixture & { clean: Target; preapplied: Target; password: string; nodeBinary: string; schemaEngine: string }
const sqlFile = (name: string) => join(source, 'migrations', name, 'migration.sql')
const checksum = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

// DBA promotion contract: a fresh Oracle mysql process for each operation. Private socket,
// no inherited options/environment, no password in argv, and fixed SHOW CREATE output bytes.
function promotionClient(f: Input, project: string) {
    const cnf = join(project, 'mysql-client.cnf')
    assert(/^[a-f0-9]+$/.test(f.password), 'unsupported fixture credential format')
    writeFileSync(cnf, `[client]\npassword="${f.password}"\n`, { flag: 'wx', mode: 0o600 })
    const mysql = (t: Target, input: Buffer, charset: 'utf8mb4' | 'latin1' = 'utf8mb4') => {
        // A mismatch makes the scalar subquery return two rows, aborting batch input BEFORE DDL.
        const guard = `SET @guard = (SELECT n FROM (SELECT 1 n UNION ALL SELECT 2) g WHERE n=1 OR NOT COALESCE((
            DATABASE()='${t.database}' AND @@server_uuid='${f.uuid}' AND CURRENT_USER()='${f.user}@localhost'
            AND @@character_set_client='${charset}' AND @@character_set_connection='${charset}'
            AND @@character_set_results='${charset}' AND @@sql_quote_show_create=1),0));\nSET SESSION lock_wait_timeout=3;\n`
        const charsetOption = charset === 'utf8mb4' ? '--default-character-set=utf8mb4' : '--default-character-set=latin1'
        const p = spawnSync('/usr/bin/mysql', [`--defaults-file=${cnf}`, charsetOption,
            '--protocol=SOCKET', `--socket=${f.socketPath}`, `--user=${f.user}`, `--database=${t.database}`,
            '--batch', '--raw', '--skip-column-names', '--skip-reconnect'], {
            input: Buffer.concat([Buffer.from(guard), input]), timeout: 30_000, killSignal: 'SIGKILL',
            env: { HOME: project, TMPDIR: project, LC_ALL: 'C', NODE_ENV: 'test' }, cwd: project,
        })
        assert.equal(p.status, 0, 'fixture mysql promotion client failed')
        return p.stdout
    }
    const ddl = readFileSync(sqlFile(journal))
    const show = (t: Target) => mysql(t, Buffer.from('SHOW CREATE TABLE NewsletterRetentionLargeJournal;\n'))
    const apply = (t: Target, charset: 'utf8mb4' | 'latin1' = 'utf8mb4') => mysql(t, ddl, charset)
    return { show, apply }
}
async function assertLedger({ db }: Target, names: string[], fileFor = sqlFile) {
    const rows = await db.$queryRaw<{ id: string; name: string; checksum: string; finished: number | bigint; rolled: number | bigint }[]>`
        SELECT id, migration_name AS name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled
        FROM _prisma_migrations ORDER BY migration_name, id`
    assert.deepEqual(rows.map(r => [r.name, r.checksum, Number(r.finished), Number(r.rolled)]),
        names.map(n => [n, checksum(fileFor(n)), 1, 0]), 'migration ledger mismatch')
    return rows.map(r => r.id)
}
export async function exerciseLargeMigrations(f: Input) {
    assert.notEqual(f.clean.database, f.preapplied.database)
    assert(isAbsolute(f.nodeBinary) && isAbsolute(f.schemaEngine))
    for (const t of [f.clean, f.preapplied]) {
        await assertFixture(f, t)
        const [row] = await t.db.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()`
        assert.equal(Number(row.n), 0, 'fresh, exclusively owned fixture schemas required')
    }
    const project = mkdtempSync(join(f.dir, 'migration-project-'))
    try {
        const config = join(project, 'prisma.config.ts'), migrations = join(project, 'migrations')
        mkdirSync(migrations)
        copyFileSync(join(source, 'schema.prisma'), join(project, 'schema.prisma'))
        copyFileSync(join(source, 'migrations/migration_lock.toml'), join(migrations, 'migration_lock.toml'))
        // Plain isolated config: no dotenv, application imports or ambient overrides.
        writeFileSync(config, `export default { schema: './schema.prisma', migrations: { path: './migrations' }, datasource: { url: process.env.DATABASE_URL } }\n`)
        const names = readdirSync(join(source, 'migrations'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
        assert(names.includes(journal))
        const prefix = names.filter(n => n < journal)
        const stage = (n: string) => {
            mkdirSync(join(migrations, n))
            copyFileSync(sqlFile(n), join(migrations, n, 'migration.sql'))
        }
        const prisma = (t: Target, ...args: string[]) => {
            const url = new URL('mysql://localhost:1/') // --skip-networking; only the private socket can work
            url.pathname = t.database; url.username = f.user; url.password = f.password
            url.searchParams.set('socket', f.socketPath)
            const p = spawnSync(f.nodeBinary, [cli, ...args, '--config', config], {
                cwd: project, timeout: 120_000, killSignal: 'SIGKILL', stdio: 'ignore', env: {
                    DATABASE_URL: url.href, PRISMA_SCHEMA_ENGINE_BINARY: f.schemaEngine, CHECKPOINT_DISABLE: '1',
                    HOME: project, TMPDIR: project, NODE_ENV: 'test', TZ: 'UTC', PATH: `${dirname(f.nodeBinary)}:/usr/bin:/bin`,
                },
            })
            assert.equal(p.status, 0, `fixture Prisma ${args.slice(0, 2).join(' ')} failed`)
        }
        const migrate = (t: Target, ...args: string[]) => prisma(t, 'migrate', ...args)
        prefix.forEach(stage)
        migrate(f.preapplied, 'deploy')
        await assertLedger(f.preapplied, prefix)
        for (const n of names.filter(n => n >= journal)) stage(n)
        const client = promotionClient(f, project)
        const dropEmptyFixture = async (t: Target) => {
            // Exclusively owned throwaway schema only. Never repair production drift by rebuilding.
            await assertFixture(f, t)
            const [{ n }] = await t.db.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM NewsletterRetentionLargeJournal`
            assert.equal(Number(n), 0)
            await t.db.$executeRaw`DROP TABLE NewsletterRetentionLargeJournal`
        }
        // Independent DBA reference, before exercising clean Prisma deploy in this schema.
        client.apply(f.clean)
        const reference = client.show(f.clean)
        assert.match(reference.toString(), /CONSTRAINT `ck_retention_large_shape` CHECK/i)
        assert.match(reference.toString(), /_utf8mb4\s*'(?:open|suspended|small_done|closed|pending|committed)'/i)
        const assertDdl = (t: Target) => assert(client.show(t).equals(reference), 'journal DDL drift')
        await dropEmptyFixture(f.clean)
        migrate(f.clean, 'deploy')
        assertDdl(f.clean)
        const deployedIds = await assertLedger(f.clean, names)
        migrate(f.clean, 'deploy')
        assert.deepEqual(await assertLedger(f.clean, names), deployedIds)

        // Same migration bytes, WRONG input charset: prove the literal introducer survives an
        // independent utf8mb4 read and is rejected before recording anything in Prisma.
        client.apply(f.preapplied, 'latin1')
        assert.match(client.show(f.preapplied).toString(), /_latin1\s*'(?:open|suspended|small_done|closed|pending|committed)'/i)
        assert.throws(() => assertDdl(f.preapplied), { message: 'journal DDL drift' })
        await assertLedger(f.preapplied, prefix)
        await dropEmptyFixture(f.preapplied)
        client.apply(f.preapplied)
        assertDdl(f.preapplied)
        await assert.rejects(f.preapplied.db.$executeRaw`INSERT INTO NewsletterRetentionLargeJournal
            (planSha256, ordinal, siteId, batchId, entrySha256, bodyJson, rowCount, status, createdAtUtc, stateVersion)
            VALUES (REPEAT('a',64), 0, 'fixture', 'fixture', REPEAT('a',64), '{}', 0, 'suspended', UTC_TIMESTAMP(3), 0)`,
        /ck_retention_large_shape/i)
        const addDrift = () => f.preapplied.db.$executeRaw`ALTER TABLE NewsletterRetentionLargeJournal ALTER CHECK ck_retention_large_shape NOT ENFORCED`
        const restoreEmptyFixture = async () => {
            // ALTER CHECK can reserialize literal introducers; toggling ENFORCED back is not a restoration.
            await dropEmptyFixture(f.preapplied)
            client.apply(f.preapplied)
            assertDdl(f.preapplied)
        }
        await addDrift()
        assert.throws(() => assertDdl(f.preapplied), { message: 'journal DDL drift' })
        await assertLedger(f.preapplied, prefix) // no journal recorded on mismatch
        await restoreEmptyFixture()
        await assertLedger(f.preapplied, prefix)
        migrate(f.preapplied, 'resolve', '--applied', journal)
        const resolvedIds = await assertLedger(f.preapplied, [...prefix, journal])
        migrate(f.preapplied, 'deploy')
        migrate(f.preapplied, 'status')
        const finalIds = await assertLedger(f.preapplied, names)
        assert.deepEqual(finalIds.slice(0, resolvedIds.length), resolvedIds)
        assertDdl(f.preapplied)

        // A byte-only artifact change has identical SQL semantics but must fail the checksum gate.
        // Do not touch the live ledger, the checked-in source, or the CLI's actual migration tree.
        const altered = join(project, 'divergent-artifact.sql')
        writeFileSync(altered, Buffer.concat([readFileSync(sqlFile(journal)), Buffer.from('\n-- unrelated bytes\n')]))
        await assert.rejects(assertLedger(f.preapplied, names, n => n === journal ? altered : sqlFile(n)),
            { code: 'ERR_ASSERTION', message: /migration ledger mismatch/ })

        await addDrift()
        migrate(f.preapplied, 'deploy') // no pending history; does not detect this drift
        assert.deepEqual(await assertLedger(f.preapplied, names), finalIds)
        assert.throws(() => assertDdl(f.preapplied), { message: 'journal DDL drift' })
        await restoreEmptyFixture()
        assert.deepEqual(await assertLedger(f.preapplied, names), finalIds)
    } finally { rmSync(project, { recursive: true, force: true }) }
}
