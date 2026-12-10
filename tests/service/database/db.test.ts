import { describe, expect, it, vi, beforeEach } from 'vitest'

const notificationUpsert = vi.hoisted(() => vi.fn())
const orphanUpsert = vi.hoisted(() => vi.fn())
const systemUpsert = vi.hoisted(() => vi.fn())

vi.mock('@/lib/database', () => ({
    prisma: {
        newsletterNotifications: { upsert: notificationUpsert },
        newsletterNotificationOrphan: { upsert: orphanUpsert },
        systemMailNotifications: { upsert: systemUpsert },
    },
}))

import { parseNotificationEvent } from '@/lib/core/aws-utils'

import { isNewsletterNotificationForeignKeyError, saveNewsletterNotification, saveNewsletterNotificationOrphan, saveSystemEmailEvent } from '@/service/database/db'

beforeEach(() => {
    vi.clearAllMocks()
})

describe('service/database/db newsletter notification persistence', () => {
    const timestamp = new Date('2026-01-01T00:00:00.000Z')
    const fields = { notificationId: 'notif-1', messageId: 'message-1', timestamp }

    function body(eventType: string, sns: boolean, tag = 'ghost-email') {
        const direct = JSON.stringify({ eventType, mail: {
            messageId: fields.messageId, timestamp, tags: { [tag]: ['true'] },
            headers: [{ name: 'Subject', value: 'Not for the compact row' }],
        } })
        return sns ? JSON.stringify({ Type: 'Notification', Message: direct }) : direct
    }

    it.each([
        ['Delivery', false, 'delivered', '{}'],
        ['Bounce', true, 'failed', JSON.stringify({ Type: 'Notification', Message: '{"eventType":"Bounce"}' })],
        ['unrecognized'.repeat(1000), false, 'unknown', '{}'],
    ] as const)('compacts the linked event but retains the full diagnostic orphan (case %#)', async (eventType, sns, type, rawEvent) => {
        const event = parseNotificationEvent(fields.notificationId, body(eventType, sns))
        await saveNewsletterNotification(event)
        await saveNewsletterNotificationOrphan(event)

        const where = { notificationId: fields.notificationId }
        const create = { ...fields, type, rawEvent }
        expect(notificationUpsert).toHaveBeenCalledExactlyOnceWith({ where, create, update: {} })
        expect(orphanUpsert).toHaveBeenCalledExactlyOnceWith({
            where, create: { ...create, rawEvent: event.raw, reason: 'missing_parent' }, update: {},
        })
    })

    it.each([
        [saveNewsletterNotification, notificationUpsert],
        [saveNewsletterNotificationOrphan, orphanUpsert],
    ] as const)('leaves a full pre-compaction row intact on redelivery (writer %#)', async (save, upsert) => {
        const raw = body('Bounce', true)
        const stored = { ...fields, type: 'failed', rawEvent: raw }
        const before = { ...stored }
        upsert.mockImplementationOnce(({ where, update }) => {
            expect(where).toEqual({ notificationId: stored.notificationId })
            return Object.assign(stored, update)
        })
        await save(parseNotificationEvent(stored.notificationId, raw))
        expect(upsert).toHaveBeenCalledOnce()
        expect(stored).toEqual(before)
    })

    it.each([false, true])('keeps transactional create and update raw byte-for-byte (SNS: %s)', async (sns) => {
        const raw = body('Bounce', sns, 'transactional-email')
        await saveSystemEmailEvent(parseNotificationEvent(fields.notificationId, raw))
        const data = { ...fields, type: 'failed', rawEvent: raw }
        expect(systemUpsert).toHaveBeenCalledExactlyOnceWith({
            where: { notificationId: fields.notificationId }, create: data, update: data,
        })
    })

    it('only classifies Prisma P2003 known request errors as missing-parent FK races', () => {
        expect(isNewsletterNotificationForeignKeyError({ code: 'P2003', meta: { field_name: 'messageId' } })).toBe(true)
        expect(isNewsletterNotificationForeignKeyError({ code: 'P2025', meta: { field_name: 'messageId' } })).toBe(false)
        expect(isNewsletterNotificationForeignKeyError(new Error('boom'))).toBe(false)
        expect(isNewsletterNotificationForeignKeyError(null)).toBe(false)
    })
})
