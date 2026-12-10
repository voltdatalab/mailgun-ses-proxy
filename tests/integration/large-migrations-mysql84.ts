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

// A successful deploy is NOT a schema equivalence check. Compare the server's canonical DDL
// with that from the same migration on the clean schema, including the enforced CHECK.
async function journalDdl({ db }: Target) {
    const [row] = await db.$queryRaw<{ 'Create Table': string }[]>`SHOW CREATE TABLE NewsletterRetentionLargeJournal`
    assert.equal(typeof row['Create Table'], 'string')
    return row['Create Table']
}
async function assertDdl(target: Target, reference: string, context?: string) {
    const actual = await journalDdl(target)
    if (context && actual !== reference) {
        // Fixed, empty fixture DDL only. Never print SQL, generated schema names or inputs.
        let i = 0
        while (i < Math.min(reference.length, actual.length) && reference[i] === actual[i]) i++
        const detail = (s: string) => {
            const begin = s.slice(0, i).search(/[\w]+$/), start = begin < 0 ? i : begin
            const token = s.slice(start).match(/^[\w]+/)?.[0]
            return token && /^_?(?:utf8mb[34]|utf8|ascii|latin1)(?:_[a-z0-9_]+)?$/i.test(token) ? token :
                `${s.charCodeAt(i)} at byte ${i}, line ${s.slice(0, i).split('\n').length}`
        }
        console.error(`DDL comparison (${context}): deployed ${detail(reference)}, fixture ${detail(actual)}; lengths ${reference.length}/${actual.length}`)
    }
    assert(actual === reference, 'journal DDL drift')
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
        migrate(f.clean, 'deploy')
        const reference = await journalDdl(f.clean)
        assert.match(reference, /CONSTRAINT `ck_retention_large_shape` CHECK/i)
        const deployedIds = await assertLedger(f.clean, names)
        migrate(f.clean, 'deploy')
        assert.deepEqual(await assertLedger(f.clean, names), deployedIds)

        // Apply only the checked-in DDL. Later, only Prisma resolve writes the journal's ledger entry.
        // Use the same DDL client/character set in all three runtime-collation cases.
        // db execute runs the file verbatim and (unlike migrate deploy) never records it.
        const preapply = () => prisma(f.preapplied, 'db', 'execute', '--file', sqlFile(journal))
        preapply()
        await assertDdl(f.preapplied, reference, 'immediate preapply')
        const addDrift = () => f.preapplied.db.$executeRaw`ALTER TABLE NewsletterRetentionLargeJournal ALTER CHECK ck_retention_large_shape NOT ENFORCED`
        const restoreEmptyFixture = async () => {
            // MySQL 8.4.7 reserializes the CHECK with _ascii (not _utf8mb4)
            // literal introducers on ALTER CHECK. Merely toggling ENFORCED back
            // is NOT a byte-exact restoration. Rebuild only this empty throwaway
            // fixture; never use this as a repair for a deployed journal.
            await assertFixture(f, f.preapplied)
            const [{ n }] = await f.preapplied.db.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM NewsletterRetentionLargeJournal`
            assert.equal(Number(n), 0)
            await f.preapplied.db.$executeRaw`DROP TABLE NewsletterRetentionLargeJournal`
            preapply()
            await assertDdl(f.preapplied, reference, 'reconstructed empty fixture')
        }
        await addDrift()
        await assert.rejects(assertDdl(f.preapplied, reference), { message: 'journal DDL drift' })
        await assertLedger(f.preapplied, prefix) // no journal recorded on mismatch
        await restoreEmptyFixture()
        await assertLedger(f.preapplied, prefix)
        migrate(f.preapplied, 'resolve', '--applied', journal)
        const resolvedIds = await assertLedger(f.preapplied, [...prefix, journal])
        migrate(f.preapplied, 'deploy')
        migrate(f.preapplied, 'status')
        const finalIds = await assertLedger(f.preapplied, names)
        assert.deepEqual(finalIds.slice(0, resolvedIds.length), resolvedIds)
        await assertDdl(f.preapplied, reference)

        // A byte-only artifact change has identical SQL semantics but must fail the checksum gate.
        // Do not touch the live ledger, the checked-in source, or the CLI's actual migration tree.
        const altered = join(project, 'divergent-artifact.sql')
        writeFileSync(altered, Buffer.concat([readFileSync(sqlFile(journal)), Buffer.from('\n-- unrelated bytes\n')]))
        await assert.rejects(assertLedger(f.preapplied, names, n => n === journal ? altered : sqlFile(n)),
            { code: 'ERR_ASSERTION', message: /migration ledger mismatch/ })

        await addDrift()
        migrate(f.preapplied, 'deploy') // no pending history; does not detect this drift
        assert.deepEqual(await assertLedger(f.preapplied, names), finalIds)
        await assert.rejects(assertDdl(f.preapplied, reference), { message: 'journal DDL drift' })
        await restoreEmptyFixture()
        assert.deepEqual(await assertLedger(f.preapplied, names), finalIds)
    } finally { rmSync(project, { recursive: true, force: true }) }
}
