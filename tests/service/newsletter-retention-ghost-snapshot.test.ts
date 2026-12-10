import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readGhostSnapshotFile } from '../../service/newsletter-retention-ghost-snapshot'
import { decode, failureReceipt, mysqlCommand, sshOutput } from '../../scripts/newsletter-retention-ghost-snapshot.mjs'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'

const now = new Date('2026-01-01T12:00:00.000Z')
const event = '2025-12-01T00:00:00.123Z'
const expected = { recipients: 2, delivered: 1, failed: 1, opened: 1 }
const pins = { campaignSha256: 'a'.repeat(64), databaseName: 'ghost_ci', serverUuid: 'ee7bbf17-ce1b-4654-b430-58837f793b70', expected }
function fixture() {
    return {
        version: 1, campaignSha256: pins.campaignSha256, databaseName: pins.databaseName, serverUuid: pins.serverUuid,
        readAtUtc: now.toISOString(), totals: { ...expected }, recipients: [
            { digest: 'b'.repeat(64), deliveredAt: event, failedAt: null, openedAt: event },
            { digest: 'c'.repeat(64), deliveredAt: null, failedAt: event, openedAt: null },
        ],
    }
}

describe('offline Ghost snapshot', () => {
    let dir: string, file: string
    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'ghost-snapshot-'))
        file = join(dir, 'private.json')
    })
    afterEach(async () => { await rm(dir, { recursive: true, force: true }) })
    const save = (data: string | Buffer) => writeFile(file, data, { mode: 0o600 })
    const read = (config = pins) => readGhostSnapshotFile(file, config, now)
    const refused = (result: Promise<unknown>) => expect(result).rejects.toThrow(/^Ghost snapshot rejected$/)

    it('expands a single socket argument inside the container shell, using the Bitnami default for unset or empty', async () => {
        // Only a fixture executable is reachable via PATH; no SSH, container or database.
        await writeFile(join(dir, 'mysql'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', {mode: 0o700})
        for (const socket of [undefined, '', '/run/custom socket/mysql.sock']) {
            const env: NodeJS.ProcessEnv = { NODE_ENV:'test', PATH:dir, MYSQL_USER:'fixture', MYSQL_PASSWORD:'fixture', MYSQL_DATABASE:'fixture', MYSQL_SOCKET:socket }
            const args = execFileSync('/bin/sh', ['-c', mysqlCommand], {env, encoding:'utf8'}).trimEnd().split('\n')
            expect(args[0]).toBe('--no-defaults')
            expect(args.filter(arg => arg.startsWith('--socket='))).toEqual([`--socket=${socket || '/opt/bitnami/mysql/tmp/mysql.sock'}`])
        }
    })

    it('emits only the MySQL code on failure, never free text, SQL, or SSH diagnostics', () => {
        for (const [stderr, expectedCode] of [
            ["ERROR 2002 (HY000): sensitive diagnostic", 'ERROR 2002'],
            ["warning\nERROR 1064 (42000) at line 3: sensitive SQL", 'ERROR 1064'],
            ["ssh: connect failed; ERROR 2002 elsewhere", null], ['ERROR 123456: invalid code', null], ['', null],
        ]) {
            let failure: unknown
            try { sshOutput({status:1, stdout:'sensitive row', stderr}) } catch (error) { failure = error }
            expect(failure).toBeInstanceOf(Error)
            expect(failureReceipt('ghost_read_failed', failure)).toEqual(expectedCode ? {state:'ghost_read_failed',mysqlErrorCode:expectedCode} : {state:'ghost_read_failed'})
        }
        expect(sshOutput({status:0, stdout:'valid', stderr:'warning'})).toBe('valid')
    })

    it('accepts generator output and distinguishes the file identity from the stable state', async () => {
        const f = fixture(), [a,b] = f.recipients
        const wire = `I\t${pins.databaseName}\t${pins.serverUuid}\t${now.toISOString()}\nT\t2\t1\t1\t1\nR\t${b.digest}\tNULL\t${event}\tNULL\nR\t${a.digest}\t${event}\tNULL\t${event}\nE\t2\nEND\n`
        const data = decode(wire, pins.campaignSha256)
        await save(JSON.stringify(data) + '\n')
        const first = await read(), state = ghostStateSha256(data, data)
        expect(state).toBe(ghostStateSha256(pins, first.snapshot))
        const other = { ...data, readAtUtc: '2026-01-01T11:59:59.000Z', recipients: [...data.recipients].reverse() }
        await save(JSON.stringify(other) + '\n')
        const second = await read()
        expect(second.sha256).not.toBe(first.sha256)
        expect(ghostStateSha256(pins, second.snapshot)).toBe(state)
        expect(ghostStateSha256(pins, { ...first.snapshot, recipients: [b] })).not.toBe(state)
    })

    it('returns checked rows and the hash of the original bytes, including whitespace', async () => {
        const f = fixture()
        const expectedSnapshot = { recipients: f.recipients, totals: expected }
        for (const bytes of [JSON.stringify(f), JSON.stringify(f, null, 2) + '\r\n']) {
            await save(bytes)
            expect(await read()).toEqual({ snapshot: expectedSnapshot, readAtUtc: f.readAtUtc, sha256: createHash('sha256').update(bytes).digest('hex') })
        }
    })

    it.each([
        ['2026-01-01T11:00:00.000Z', true], ['2026-01-01T10:59:59.999Z', false],
        ['2026-01-01T12:00:00.001Z', false], ['2026-01-01T12:00:00Z', false], ['2026-01-01T12:00:00.000+00:00', false],
    ] as const)('checks readAtUtc %s', async (readAtUtc, valid) => {
        await save(JSON.stringify({ ...fixture(), readAtUtc }))
        if (valid) expect((await read()).snapshot.totals).toEqual(expected)
        else await refused(read())
    })
    it.each(['campaignSha256', 'databaseName', 'serverUuid'] as const)('requires the independent %s pin', async key => {
        await save(JSON.stringify(fixture()))
        await refused(read({ ...pins, [key]: 'd'.repeat(64) }))
    })
    it.each(['recipients', 'delivered', 'failed', 'opened'] as const)('checks %s against rows, document and operator', async key => {
        const f = fixture(), drift = { ...expected, [key]: expected[key] - 1 }
        await save(JSON.stringify(f))
        await refused(read({ ...pins, expected: drift }))
        await save(JSON.stringify({ ...f, totals: drift }))
        await refused(read())
        await refused(read({ ...pins, expected: drift }))
    })
    it.each([0o400, 0o640, 0o606, 0o700, 0o1600])('requires mode exactly 0600 (refuse %i)', async mode => {
        await save(JSON.stringify(fixture()))
        await chmod(file, mode)
        await refused(read())
    })
    it('refuses a symlink even to a valid private snapshot', async () => {
        await save(JSON.stringify(fixture()))
        const link = join(dir, 'alias')
        await symlink(file, link)
        await refused(readGhostSnapshotFile(link, pins, now))
    })
    it('refuses a FIFO without needing a writer', async () => {
        execFileSync('mkfifo', ['-m', '600', file])
        await refused(read())
    })
    it('refuses oversized files and too many otherwise valid recipient rows', async () => {
        const f = fixture()
        const recipients = Array.from({ length: 20_001 }, (_, i) => ({ ...f.recipients[0], digest: i.toString(16).padStart(64, '0') }))
        const totals = { recipients: recipients.length, delivered: recipients.length, failed: 0, opened: recipients.length }
        await save(JSON.stringify({ ...f, recipients, totals }))
        await refused(read({ ...pins, expected: totals }))
        const json = JSON.stringify(f)
        await save(json.padEnd(8 * 1024 * 1024 + 1, ' '))
        await refused(read())
        await truncate(file, 0)
        await refused(read())
    })
    it('refuses duplicate recipients, invalid digests, and invalid recipient times', async () => {
        const f = fixture()
        for (const patch of [
            { digest: f.recipients[1].digest }, { digest: 'X'.repeat(64) }, { deliveredAt: '2025-12-01' },
            { deliveredAt: '2025-02-30T00:00:00.000Z' }, { openedAt: '2026-01-01T12:00:00.001Z' },
        ]) {
            await save(JSON.stringify({ ...f, recipients: [{ ...f.recipients[0], ...patch }, f.recipients[1]] }))
            await refused(read())
        }
    })
    it('refuses unrecognized fields, versions, missing fields and duplicate JSON keys', async () => {
        const f = fixture()
        for (const bytes of [
            JSON.stringify({ ...f, version: '1' }), JSON.stringify({ ...f, cleartext: 'private' }),
            JSON.stringify({ ...f, recipients: f.recipients.map(row => ({ ...row, openedAt: undefined })) }),
            JSON.stringify({ ...f, totals: { ...expected, secret: 1 } }),
            JSON.stringify(f).replace('"version":1', '"versi\\u006fn":0,"version":1'),
        ]) {
            await save(bytes)
            await refused(read())
        }
    })
    it('does not disclose the path, bad JSON or filesystem error details', async () => {
        await refused(read())
        await save('sensitive cleartext value')
        await refused(read())
    })
})
