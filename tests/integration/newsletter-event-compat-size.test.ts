import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GET } from '@/app/v3/[siteId]/events/[[...slug]]/route'
import { parseNotificationEvent } from '@/lib/core/aws-utils'
import { saveNewsletterNotification, saveSystemEmailEvent } from '@/service/database/db'
import { batch, eventNames, kinds, site, transports, wire, type Kind, type Transport } from '../fixtures/newsletter-event-wire'

type Data = { messageId: string; type: string; notificationId: string; timestamp: Date; rawEvent: string }
type Upsert = { where: { notificationId: string }; create: Data; update: Partial<Data> }
const store = vi.hoisted(() => ({
    newsletterNotifications: { upsert: vi.fn<(q: Upsert) => void>(), findMany: vi.fn() },
    systemMailNotifications: { upsert: vi.fn<(q: Upsert) => void>() },
    $queryRaw: vi.fn(),
}))
vi.mock('@/lib/database', () => ({ prisma: store }))
beforeEach(() => vi.resetAllMocks())

const created = new Date('2026-03-13T23:59:33.456Z') // ingestion the following day
const matrix = kinds.flatMap(kind => transports.map(transport => ({ kind, transport })))
async function capture(kind: Kind, transport: Transport) {
    const sample = wire(kind, transport)
    const notificationId = `sqs-${kind}-${transport}`
    await saveNewsletterNotification(parseNotificationEvent(notificationId, sample.body))
    const [args] = store.newsletterNotifications.upsert.mock.lastCall!
    expect(args.where).toEqual({ notificationId })
    expect(args.create).toMatchObject({ messageId: sample.messageId, notificationId, type: eventNames[kind], timestamp: sample.timestamp })
    return { sample, args }
}

async function get(url: URL) {
    const res = await GET(new NextRequest(url), { params: Promise.resolve({ siteId: site }) })
    expect(res.status).toBe(200)
    return res.json()
}

describe('newsletter rawEvent write/read compatibility', () => {
    it.each(matrix)('$kind / $transport: full and newly stored rows return the Mailgun contract', async ({ kind, transport }) => {
        const { sample, args } = await capture(kind, transport)
        const newsletter = { toEmail: sample.recipient, newsletterBatch: { batchId: batch } }
        const legacy = { ...args.create, notificationId: `legacy-${args.create.notificationId}`, rawEvent: sample.body, id: 'row-01', created, newsletter }
        const fresh = { ...args.create, id: 'row-02', created, newsletter }
        const rows = [legacy, fresh]
        // DB boundary only: ID scan and payload fetch. Neither the route nor the formatter is stubbed.
        store.$queryRaw.mockResolvedValueOnce(rows.map(({ id, created }) => ({ id, created }))).mockResolvedValueOnce([])
        store.newsletterNotifications.findMany.mockResolvedValueOnce([fresh, legacy])
        const url = new URL(`https://proxy.example.test/v3/${site}/events`)
        url.search = new URLSearchParams({ event: eventNames[kind], begin: '0', end: '1900000000', limit: '2', start: '0', ascending: 'yes' }).toString()
        const page = await get(url)
        expect(page.items).toEqual(rows.map(({ id }) => ({
            id: `${id}-${sample.messageId}`, event: eventNames[kind], recipient: sample.recipient,
            timestamp: Math.floor(sample.timestamp.getTime() / 1000),
            message: { headers: { 'message-id': batch, to: sample.recipient } },
            ...(kind === 'Bounce' ? { severity: 'permanent', reason: 'suppress-bounce' } : {}),
        }))) // exact JSON: no delivery-status (including bounce), no raw or transport metadata
        expect(store.newsletterNotifications.findMany.mock.calls[0][0].where.id.in).toEqual(['row-01', 'row-02'])
        const next = new URL(page.paging.next)
        expect(next.origin + next.pathname).toBe(url.origin + url.pathname)
        const cursor = next.searchParams.get('cursor')!
        expect(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).toEqual({ v: 1, created: created.toISOString(), id: fresh.id, order: 'asc' })
        expect(next.searchParams.has('start')).toBe(false)
        for (const [k,v] of url.searchParams) if (k !== 'start') expect(next.searchParams.get(k)).toBe(v)
        expect(await get(next)).toEqual({ items: [], paging: { next: next.toString() } })
        expect(store.$queryRaw.mock.calls[1][0].values).toEqual(expect.arrayContaining([created, fresh.id]))
        expect(store.newsletterNotifications.upsert).toHaveBeenCalledTimes(1) // GET never backfills
    })

    it.each(transports)('%s: duplicate newsletter upserts do not replace a historical full body', async transport => {
        const { args } = await capture('Bounce', transport)
        expect(args.update).toEqual({})
    })

    it.each(matrix)('$kind / $transport: transactionals keep the exact incoming bytes', async ({ kind, transport }) => {
        const sample = wire(kind, transport, 'transactional')
        const parsed = parseNotificationEvent('sqs-system', sample.body)
        expect(parsed.isTransactionalEmailEvent).toBe(true)
        await saveSystemEmailEvent(parsed)
        const [args] = store.systemMailNotifications.upsert.mock.lastCall!
        expect(args.create.rawEvent).toBe(sample.body)
        expect(args.update.rawEvent).toBe(sample.body)
        expect(store.newsletterNotifications.upsert).not.toHaveBeenCalled()
    })

    it('measures paired UTF-8 bytes of the old body and the real newsletter create.rawEvent', async () => {
        const sizes = []
        for (const { kind, transport } of matrix) {
            const { sample, args } = await capture(kind, transport)
            const before = Buffer.byteLength(sample.body, 'utf8')
            const after = Buffer.byteLength(args.create.rawEvent, 'utf8')
            expect(after).toBeLessThan(before)
            sizes.push({ kind, transport, before, after })
        }
        // This is logical rawEvent size only, not a production-weighted sample, MySQL allocation or disk savings.
        for (const group of [...transports, 'all']) {
            const rows = sizes.filter(s => group === 'all' || s.transport === group)
            const mean = (key: 'before' | 'after') => rows.reduce((n, s) => n + s[key], 0) / rows.length
            console.info(`rawEvent UTF-8 bytes (${group}, n=${rows.length}): ${mean('before')} -> ${mean('after')}`)
        }
    })
})
