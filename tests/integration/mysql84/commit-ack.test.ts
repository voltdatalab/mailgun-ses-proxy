import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { dropCommitAck } from './commit-ack.js'

const frame = (seq: number, body: Buffer) => {
    const header = Buffer.alloc(4); header.writeUIntLE(body.length, 0, 3); header[3] = seq
    return Buffer.concat([header, body])
}
const query = (sql: string) => frame(0, Buffer.from('\x03' + sql))
const ok = frame(1, Buffer.from([0, 0, 0, 2, 0, 0, 0]))

// Private Unix sockets and synthetic frames only: no driver, credentials, Docker
// or database. In particular a bound string containing COMMIT is not a trigger.
it('relays ordinary frames, then withholds the real reply to the armed COMMIT', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'j-wire-'))
    const peer = createServer(), connected = once(peer, 'connection')
    try {
        const ready = once(peer, 'listening'); peer.listen(join(dir, 'mysql.sock')); await ready
        const relay = await dropCommitAck(dir), client = createConnection(relay.path)
        try {
            const [server] = await connected
            relay.arm()
            const select = query("SELECT 'COMMIT'"), incoming = once(server, 'data')
            // Deliberately split the header from the request body.
            client.write(select.subarray(0, 2)); client.write(select.subarray(2))
            assert.deepEqual((await incoming)[0], select)
            const ordinaryReply = once(client, 'data'); server.write(ok)
            assert.deepEqual((await ordinaryReply)[0], ok)
            const commit = query('COMMIT'), committing = once(server, 'data')
            client.write(commit); assert.deepEqual((await committing)[0], commit)
            const received: Buffer[] = []; client.on('data', data => received.push(data))
            const closed = once(client, 'close'); server.write(ok); await closed
            expect(received).toHaveLength(0); relay.assertDropped()
        } finally { client.destroy(); await relay.close() }
    } finally { peer.close(); await rm(dir, { recursive: true, force: true }) }
})
