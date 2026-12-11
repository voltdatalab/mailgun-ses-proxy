import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Prisma, type PrismaClient } from '../../lib/generated/index.js'

// A missing-child probe locks the physical gap ending at the *next* record
// (possibly supremum), not a pseudo-record named after the missing SES id.
// Match the exact waiting INSERT and the executor's explicit granted gap lock.
async function waitForChildInsert(monitor: PrismaClient, inserting: bigint, deleting: bigint) {
    const deadline = performance.now() + 2000
    do {
        const rows = await monitor.$queryRaw`SELECT /*+ MAX_EXECUTION_TIME(500) */ 1 AS edge
            FROM performance_schema.data_lock_waits w
            JOIN performance_schema.data_locks i ON i.ENGINE=w.ENGINE AND i.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
            JOIN performance_schema.data_locks d ON d.ENGINE=w.ENGINE AND d.ENGINE_LOCK_ID=w.BLOCKING_ENGINE_LOCK_ID
            WHERE w.ENGINE='INNODB' AND w.REQUESTING_THREAD_ID=${inserting} AND d.THREAD_ID=${deleting}
              AND i.OBJECT_SCHEMA=DATABASE() AND i.OBJECT_NAME='NewsletterNotifications'
              AND i.INDEX_NAME='NewsletterNotifications_messageId_fkey' AND i.LOCK_TYPE='RECORD'
              AND i.LOCK_STATUS='WAITING' AND i.LOCK_MODE LIKE '%INSERT_INTENTION%'
              AND d.LOCK_TYPE='RECORD' AND d.LOCK_STATUS='GRANTED' LIMIT 1`
        if (Array.isArray(rows) && rows.length === 1) return
        await sleep(10)
    } while (performance.now() < deadline)
    assert.fail('notification INSERT did not wait for executor on child FK index')
}

type Tx = Prisma.TransactionClient
type Event = { id: string; type: string; messageId: string; notificationId: string; timestamp: Date; created: Date; rawEvent: string }
const thread = async (tx: Tx) => (await tx.$queryRaw<{ id: bigint }[]>`SELECT PS_CURRENT_THREAD_ID() AS id`)[0].id

/** Called immediately before the unchanged application DELETE. No trigger, fake
 * driver return, session priority, retry, or change to the part transaction budget. */
export async function deadlockMessageDelete(executor: Tx, issue: () => Promise<unknown>, ingest: PrismaClient,
    monitor: PrismaClient, event: Event, marker: string) {
    const deleting = await thread(executor)
    const probe = () => executor.$queryRaw<{id: string}[]>`SELECT id FROM FixtureSealProbe WHERE id=${marker}`
    assert.equal(await executor.$executeRaw`INSERT INTO FixtureSealProbe (id) VALUES (${marker})`,1)
    assert.deepEqual(await probe(), [{id:marker}])
    const weight = Array.from({ length:256 }, (_,i) => createHash('sha256').update(`${marker}/${i}`).digest('hex'))
    return ingest.$transaction(async tx => {
        await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout=4, SESSION lock_wait_timeout=2`
        const inserting = await thread(tx); assert.notEqual(inserting,deleting)
        // Make the winner unambiguous: many more undo records than the two-row
        // M part and its lock structures. Remove just these markers before COMMIT.
        assert.equal(await tx.$executeRaw`INSERT INTO FixtureSealProbe (id) VALUES ${Prisma.join(weight.map(id => Prisma.sql`(${id})`))}`, weight.length)
        // A covering shared read holds the referenced secondary key, not the PK
        // which the executor has already X-locked. DELETE needs both indexes.
        assert.deepEqual(await tx.$queryRaw`SELECT messageId FROM NewsletterMessages FORCE INDEX (NewsletterMessages_messageId_key)
            WHERE messageId=${event.messageId} FOR SHARE`, [{messageId:event.messageId}])
        const [insert, deletion] = await Promise.allSettled([
            tx.newsletterNotifications.create({ data:event }),
            (async () => {
                await waitForChildInsert(monitor,inserting,deleting)
                // Issue the *real* DELETE only after the opposing edge exists.
                try { await issue() } catch (reason) {
                    const e = reason as { errno?: number; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } }
                    const errno = e.errno ?? e.meta?.driverAdapterError?.cause?.originalCode ?? e.meta?.code
                    // Still inside the raw-statement observer: Prisma hasn't been
                    // handed the original rejection, and cannot have rolled us back.
                    assert.equal(await thread(executor),deleting)
                    return { reason, errno:String(errno), ownProbeAtError:await probe() }
                }
                assert.fail('message DELETE unexpectedly succeeded')
            })(),
        ])
        if (deletion.status === 'rejected') throw deletion.reason
        if (insert.status === 'rejected') throw insert.reason
        assert.deepEqual(insert.value,event)
        assert.equal(await tx.$executeRaw`DELETE FROM FixtureSealProbe WHERE id IN (${Prisma.join(weight)})`, weight.length)
        return deletion.value
    }, { isolationLevel:'RepeatableRead', maxWait:1000, timeout:6000 })
}
