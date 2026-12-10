/** Import-only helpers. The hosted harness owns the private datadir, socket and child process. */
import assert from 'node:assert/strict'
import { lstatSync, readFileSync, readdirSync, statfsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { PrismaClient } from '../../lib/generated/index.js'

export type Fixture = { dir: string; socketPath: string; uuid: string; user: string }
export type Target = { db: PrismaClient; database: string }

export async function assertFixture(f: Fixture, target: Target) {
    assert.equal(process.platform, 'linux')
    assert.notEqual(process.getuid!(), 0)
    assert.deepEqual(readdirSync('/sys/class/net'), ['lo'])
    assert.equal(statfsSync('/tmp').type, 0x01021994, 'private tmpfs required')
    assert.equal(resolve(f.dir), f.dir)
    assert.equal(dirname(f.dir), '/tmp')
    assert(lstatSync(f.dir).isDirectory())
    assert.equal(f.socketPath, join(f.dir, 'mysql.sock'))
    assert(lstatSync(f.socketPath).isSocket())
    assert.match(target.database, /^[a-z][a-z0-9_]{1,63}$/)
    assert.match(f.user, /^[a-z][a-z0-9_]{1,31}$/)
    const uuid = /^server-uuid=([0-9a-f-]{36})$/m.exec(readFileSync(join(f.dir, 'data', 'auto.cnf'), 'utf8'))?.[1]
    assert(uuid && uuid === f.uuid)
    const [id] = await target.db.$queryRaw<{ db: string; uuid: string; sock: string; acct: string; v: string; closed: number | bigint }[]>`
        SELECT DATABASE() AS db, @@server_uuid AS uuid, @@socket AS sock, CURRENT_USER() AS acct,
               VERSION() AS v, @@skip_networking AS closed`
    assert.match(id.v, /^8\.4\.\d+\b/)
    assert.deepEqual([id.db, id.uuid, id.sock, id.acct, Number(id.closed)],
        [target.database, f.uuid, f.socketPath, `${f.user}@localhost`, 1])
}
