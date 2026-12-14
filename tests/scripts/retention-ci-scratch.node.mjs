import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, lstat, rm, mkdir, writeFile, chmod, readFile, realpath } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { runPrivateCiScratch, runPrivateCiSafeRunner, assertMappedScratchAncestry } from '../../scripts/retention-ci-scratch.mjs'
import { runDatabaseCoverage } from '../../scripts/test-ci-db.mjs'
import { legacyFixtureLibraries, legacyInterpreter, resolveLegacyLibraries } from '../../scripts/retention-legacy-fixture-libraries.mjs'

const needed = ' 0x0000000000000001 (NEEDED)             Shared library: [libc.so.6]'
const metadata = interp => `      [Requesting program interpreter: ${interp}]\n${needed}\n`
test('preserves the interpreter spelling for lib64, multiarch and direct /lib layouts', () => {
    for (const path of ['/lib64/ld-linux-x86-64.so.2', '/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2', '/lib/ld-linux-aarch64.so.1']) {
        assert.equal(legacyInterpreter(metadata(path)), path)
    }
})
test('rejects unknown, missing, ambiguous or non-system ELF dependencies', () => {
    const valid = metadata('/lib64/ld-linux-x86-64.so.2')
    for (const invalid of ['', needed, valid.replace(needed, ''), valid + valid, valid + needed, valid.replace('libc.so.6', 'libz.so.1'),
        valid + ' 0x000000000000001d (RUNPATH) Library runpath: [/tmp]', metadata('/lib/../tmp/ld-linux-x86-64.so.2'), metadata('ld-linux-x86-64.so.2'), metadata('/tmp/ld-linux-x86-64.so.2')]) {
        assert.throws(() => legacyInterpreter(invalid), /unexpected legacy fixture/)
    }
})
test('resolves usr-merged multiarch, flat lib64 and older versioned target layouts', async () => {
    const interp = '/lib64/ld-linux-x86-64.so.2'
    for (const [loader, libc] of [
        ['/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2', '/usr/lib/x86_64-linux-gnu/libc.so.6'],
        [interp, '/lib64/libc.so.6'], ['/lib64/ld-2.31.so', '/lib64/libc-2.31.so'],
    ]) {
        const libcName = join(dirname(loader), 'libc.so.6')
        const file = { isFile: () => true, mode: 0o100755, uid: 0 }
        const fs = { realpath: async path => ({ [interp]: loader, [libcName]: libc })[path],
            lstat: async path => [loader, libc].includes(path) ? file : directory() }
        assert.deepEqual(await resolveLegacyLibraries(metadata(interp), fs), [[loader, interp], [libc, libcName]])
        for (const bad of [{ ...file, uid: 1001 }, { ...file, mode: 0o100775 }, { ...file, isFile: () => false }]) {
            await assert.rejects(resolveLegacyLibraries(metadata(interp), { ...fs, lstat: path => path === libc ? bad : fs.lstat(path) }), /untrusted legacy fixture library/)
        }
        await assert.rejects(resolveLegacyLibraries(metadata(interp), { ...fs, realpath: path => path === interp ? loader : '/tmp/libc.so.6' }), /unexpected system libc target/)
    }
})
test('discovers the real compiled publisher dependencies without executing it', async () => {
    assert.notEqual(process.getuid(), 0)
    const scratch = await mkdtemp(join(process.env.TMPDIR, 'legacy-library-test-'))
    try {
        const helper = join(scratch, 'publisher')
        const build = spawnSync('/usr/bin/cc', ['-std=c11', '-O2', 'scripts/newsletter-retention-linkat.c', '-o', helper], { encoding: 'utf8' })
        assert.equal(build.status, 0, build.stderr)
        await chmod(helper, 0o400)
        const [[loader, interpreter], [libc, library]] = await legacyFixtureLibraries(helper)
        assert.equal(await realpath(interpreter), loader)
        assert.equal(await realpath(library), libc)
        // Compare to glibc's trace for a trusted distro executable, NOT the fixture.
        const trace = spawnSync('/usr/bin/ldd', ['/usr/bin/true'], { encoding: 'utf8', env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' } })
        assert.equal(trace.status, 0, trace.stderr)
        const libcPath = trace.stdout.match(/libc\.so\.6 => (\/\S+)/)?.[1]
        assert.equal(libc, await realpath(libcPath))
        await writeFile(join(scratch, 'not-elf'), 'ordinary text')
        await assert.rejects(legacyFixtureLibraries(join(scratch, 'not-elf')), /ELF inspection failed/)
    } finally { await rm(scratch, { recursive: true, force: true }) }
})

test('actual allocator safe caller uses only curated system PATH and explicit environment', async () => {
    const args = ['--ci-multi-uid', '--report-file', 'artifacts/vitest-safe-report.json', 'tests/service/newsletter-retention-ci-reports.test.ts']
    assert.equal(runPrivateCiSafeRunner('/var/lib/ses-retention-ci-own', args, (command, forwarded, env) => {
        assert.equal(command, process.execPath)
        assert.deepEqual(forwarded, ['scripts/test-newsletter-retention-safe-filesystem.mjs', ...args])
        assert.deepEqual(env, { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', TMPDIR: '/var/lib/ses-retention-ci-own', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' })
        return 17
    }), 17)
    const allocator = await readFile('scripts/retention-ci-scratch.mjs', 'utf8')
    assert.match(allocator, /runPrivateCiScratch\(scratch => runPrivateCiSafeRunner\(scratch, process.argv.slice\(2\)\)\)/)
})
test('real shell resolves exec chroot under actual safe caller environment without root', () => {
    assert.notEqual(process.getuid(), 0, 'version diagnostic must be unprivileged')
    runPrivateCiSafeRunner('/var/lib/ses-retention-ci-own', ['--ci-multi-uid'], (_command, _args, env) => {
        // Same bare exec lookup as the live namespace shell; --version performs
        // no chroot, namespace operation or filesystem mutation.
        const result = spawnSync('/bin/sh', ['-c', 'exec chroot --version'], { env, encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' })
        assert.equal(result.error, undefined)
        assert.equal(result.signal, null)
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /^chroot \(GNU coreutils\)/)
        return 0
    })
})
const directory = (uid = 0, gid = 0, mode = 0o40755) => ({ uid, gid, mode, isDirectory: () => true })
test('bounded maps reject runner-owned restrictive ancestry before launch', async () => {
    await assert.rejects(assertMappedScratchAncestry('/runner/private', async path => path === '/runner' ? directory(1001, 1001, 0o40700) : directory()), /mapped scratch ancestry/)
})
test('mapped ancestry rejects links, unmapped IDs and non-searchable directories', async () => {
    for (const bad of [directory(1001), directory(0, 1001), directory(0, 0, 0o40600), directory(0, 0, 0o40777), directory(0, 0, 0o40775), { ...directory(), isDirectory: () => false }]) {
        await assert.rejects(assertMappedScratchAncestry('/run/private', async () => bad), /mapped scratch ancestry/)
    }
})
test('mapped root-owned private scratch and root ancestry are accepted read-only', async () => {
    const paths = []
    await assertMappedScratchAncestry('/run/private', async path => { paths.push(path); return directory(0, 0, path === '/run/private' ? 0o40700 : 0o40755) })
    assert.deepEqual(paths, ['/run/private', '/run', '/'])
})
for (const outcome of [0, 1, new Error('launch failed')]) {
    test(`private allocator cleans only its new directory: ${outcome}`, async () => {
        const events = []
        const operations = {
            mkdtemp: async prefix => { assert.equal(prefix, '/var/lib/ses-retention-ci-'); events.push('allocate'); return '/var/lib/ses-retention-ci-own' },
            lstat: async () => directory(0, 0, 0o40700),
            rm: async (path, options) => { assert.equal(path, '/var/lib/ses-retention-ci-own'); assert.deepEqual(options, { recursive: true, force: true }); events.push('cleanup') },
        }
        const promise = runPrivateCiScratch(async scratch => { assert.equal(scratch, '/var/lib/ses-retention-ci-own'); events.push('launch'); if (outcome instanceof Error) throw outcome; return outcome }, operations)
        if (outcome instanceof Error) await assert.rejects(promise, /launch failed/)
        else assert.equal(await promise, outcome)
        assert.deepEqual(events, ['allocate', 'launch', 'cleanup'])
    })
}
test('ancestry failure cleans allocation and refuses connected child', async () => {
    let launched = false, cleaned = false
    await assert.rejects(runPrivateCiScratch(async () => { launched = true }, {
        mkdtemp: async () => '/var/lib/ses-retention-ci-own',
        lstat: async path => directory(path === '/var/lib/ses-retention-ci-own' ? 1001 : 0),
        rm: async () => { cleaned = true },
    }), /mapped scratch ancestry/)
    assert.equal(launched, false); assert.equal(cleaned, true)
})
test('real unprivileged allocation is private and cleaned; no root capability claim', async () => {
    let allocated
    await runPrivateCiScratch(async path => {
        allocated = path
        const info = await lstat(path)
        assert.equal(info.mode & 0o777, 0o700)
        assert.equal(info.uid, process.getuid())
    }, {
        mkdtemp: async prefix => { assert.equal(prefix, '/var/lib/ses-retention-ci-'); return mkdtemp(join(process.env.TMPDIR, 'scratch-regression-')) },
        // Host ancestry is not hosted mapped-root ancestry: schema seam only.
        lstat: async path => { const info = await lstat(path); return { ...directory(), isDirectory: () => info.isDirectory() } },
        rm,
    })
    await assert.rejects(lstat(allocated), { code: 'ENOENT' })
})
test('Node masks genuine ancestor EACCES as missing module; file remains present', async () => {
    assert.notEqual(process.getuid(), 0, 'run this diagnostic without host root')
    const scratch = await mkdtemp(join(process.env.TMPDIR, 'node-dac-regression-'))
    const parent = join(scratch, 'private'), leaf = join(parent, 'leaf.mjs')
    try {
        await mkdir(parent, { mode: 0o700 })
        await writeFile(leaf, 'console.log("leaf reached")\n')
        await chmod(parent, 0o600) // Only our own new fixture; never host ancestry.
        await assert.rejects(lstat(leaf), { code: 'EACCES' })
        const result = spawnSync(process.execPath, [leaf], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', env: {} })
        assert.equal(result.status, 1)
        assert.match(result.stderr, /Cannot find module/)
        assert.equal(result.error, undefined)
        await chmod(parent, 0o700)
        assert.equal(await readFile(leaf, 'utf8'), 'console.log("leaf reached")\n')
    } finally { await chmod(parent, 0o700); await rm(scratch, { recursive: true, force: true }) }
})
test('workflow and real safe runner retain connected preflight and mandatory scratch suite', async () => {
    const runner = await readFile('scripts/test-newsletter-retention-safe-filesystem.mjs', 'utf8')
    assert.match(runner, /if \(multiUid\) await assertMappedScratchAncestry\(resolve\(process.env.TMPDIR\)\)/)
    assert.ok(runner.indexOf('await assertMappedScratchAncestry') < runner.indexOf('const fixture = await mkdtemp'))
    assert.match(runner, /TMPDIR required; no system-temp fallback/)
    const workflow = await readFile('.github/workflows/ci.yaml', 'utf8')
    assert.match(workflow, /run: node --test[^\n]*tests\/scripts\/retention-ci-scratch.node.mjs/)
    assert.equal(workflow.match(/run: npm run test:ci:db/g).length, 2)
    assert.equal(workflow.match(/RUN_EVENTS_MYSQL: 'true'/g)?.length ?? 0, 2)
    assert.equal(workflow.match(/steps\.restricted\.outputs\.password/g)?.length, 2)
    for (const engine of ['mysql', 'mariadb']) {
        const job = workflow.split(/^  (?=\S)/m).find(block => block.startsWith(`${engine}:\n`))
        assert.ok(job, `missing ${engine} job`)
        const steps = job.split(/^      - /m)
        const producer = steps.findIndex(step => /^        id: restricted$/m.test(step))
        const consumer = steps.findIndex(step => step.startsWith('run: npm run test:ci:db\n'))
        assert.ok(producer >= 0 && consumer > producer, `${engine}: restricted account must precede DB coverage`)
        const producerCommands = steps[producer].split('\n        run: |\n')[1]
        assert.deepEqual(producerCommands?.trimEnd().split('\n').map(line => line.trim()), [
            'set -euo pipefail',
            'RETENTION_CI_PASSWORD=$(openssl rand -hex 32)',
            'echo "::add-mask::$RETENTION_CI_PASSWORD"',
            `printf 'password=%s\\n' "$RETENTION_CI_PASSWORD" >> "$GITHUB_OUTPUT"`,
            'export RETENTION_CI_PASSWORD',
            'CI_DB_ROOT_PASSWORD=ci-root-password node --experimental-strip-types tests/integration/provision-single-campaign-ci.mjs',
            'node node_modules/vitest/vitest.mjs run --config vitest.single-campaign-db.config.ts',
        ], `${engine}: provision and test without leaking the masked password`)
        // Check the whole consuming step. YAML env keys are unordered, but no
        // credential from another step, literal password or extra env is allowed.
        const [run, env, ...bindings] = steps[consumer].trimEnd().split('\n')
        assert.equal(run, 'run: npm run test:ci:db')
        assert.equal(env, '        env:')
        assert.deepEqual(bindings.sort(), [
            "          RUN_EVENTS_MYSQL: 'true'",
            "          RETENTION_HISTORICAL_DB_CI: '1'",
            `          RETENTION_HISTORICAL_DB_ENGINE: ${engine}`,
            '          RETENTION_CI_PASSWORD: ${{ steps.restricted.outputs.password }}',
        ].sort(), engine)
    }
    const manifest = JSON.parse(await readFile('package.json', 'utf8'))
    assert.equal(manifest.scripts['test:ci:db'], 'node scripts/test-ci-db.mjs')
})
test('actual six-phase DB entry selects private allocator, never RUNNER_TEMP', () => {
    const phases = []
    assert.equal(runDatabaseCoverage((command, args) => { phases.push([command, args]); return 0 }), 0)
    assert.equal(phases.length, 6)
    assert.equal(phases[1][0], 'sudo')
    assert.ok(phases[1][1].includes('scripts/retention-ci-scratch.mjs'))
    assert.ok(!phases[1][1].some(arg => arg.startsWith('TMPDIR=')))
    assert.ok(phases[1][1].includes('--ci-multi-uid'))
})
