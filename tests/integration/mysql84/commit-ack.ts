/** Test-only Unix-socket relay for this private, uncompressed MySQL fixture.
 * Drop the real server's OK packet for COM_QUERY COMMIT. Do not log, persist
 * or modify SQL; never listen on TCP or connect to a caller-supplied host. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'

// A socket read may split one packet or coalesce several. Only the exact COMMIT
// command is interesting; never search for its spelling inside bound row data.
function packets(receive: (packet: Buffer) => void) {
    let pending: Buffer = Buffer.alloc(0)
    return (chunk: Buffer) => {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
        while (pending.length >= 4) {
            const length = pending.readUIntLE(0, 3) + 4
            if (pending.length < length) break
            receive(pending.subarray(0, length))
            pending = pending.subarray(length)
        }
    }
}
const command = Buffer.from('\x03COMMIT', 'ascii')
export async function dropCommitAck(dir: string) {
    const path = join(dir, 'lost-ack.sock'), sockets = new Set<Socket>()
    let armed = false, dropped = 0
    const server = createServer(front => {
        const back = createConnection(join(dir, 'mysql.sock'))
        let awaitReply = false
        for (const [s, peer] of [[front, back], [back, front]]) {
            sockets.add(s)
            s.on('error', () => s.destroy())
            s.once('close', () => { sockets.delete(s); peer.destroy() })
        }
        front.on('data', packets(packet => {
            if (armed && packet[3] === 0 && packet.subarray(4).equals(command)) {
                awaitReply = true; armed = false
            }
            back.write(packet)
        }))
        back.on('data', packets(packet => {
            if (awaitReply) {
                awaitReply = false
                if (packet[3] === 1 && packet[4] === 0x00) {
                    dropped++; front.destroy(); back.destroy(); return
                }
            }
            front.write(packet)
        }))
    })
    const ready = once(server, 'listening'); server.listen(path); await ready
    return {
        path,
        arm: () => { assert(!armed && dropped === 0); armed = true },
        assertDropped: () => assert.equal(dropped, 1, 'expected exactly one withheld server COMMIT OK'),
        close: async () => {
            const closed = once(server, 'close'); server.close()
            for (const socket of sockets) socket.destroy()
            await closed
        }
    }
}
