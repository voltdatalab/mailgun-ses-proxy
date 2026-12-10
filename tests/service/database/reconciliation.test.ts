import { beforeEach, describe, expect, it, vi } from 'vitest'

const transaction = vi.hoisted(() => vi.fn())
const orphanFindUnique = vi.hoisted(() => vi.fn())
const messageFindUnique = vi.hoisted(() => vi.fn())
const notificationUpsert = vi.hoisted(() => vi.fn())
const orphanUpdate = vi.hoisted(() => vi.fn())

vi.mock('@/lib/database', () => ({
    prisma: {
        $transaction: transaction,
    },
}))

import { reconcileNewsletterNotificationOrphan } from '@/service/database/db'

const transactionClient = {
    newsletterNotificationOrphan: {
        findUnique: orphanFindUnique,
        update: orphanUpdate,
    },
    newsletterMessages: {
        findUnique: messageFindUnique,
    },
    newsletterNotifications: {
        upsert: notificationUpsert,
    },
}

beforeEach(() => {
    vi.clearAllMocks()
    transaction.mockImplementation(async (callback) => callback(transactionClient))
})

describe('reconcileNewsletterNotificationOrphan', () => {
    it('returns absent without writing when the exact orphan does not exist', async () => {
        orphanFindUnique.mockResolvedValue(null)

        await expect(reconcileNewsletterNotificationOrphan('orphan-notification-1')).resolves.toBe('absent')

        expect(messageFindUnique).not.toHaveBeenCalled()
        expect(notificationUpsert).not.toHaveBeenCalled()
        expect(orphanUpdate).not.toHaveBeenCalled()
    })

    it('keeps the orphan unchanged when its parent mapping is still absent', async () => {
        orphanFindUnique.mockResolvedValue({ messageId: 'fixture-message-1', reconciledAt: null })
        messageFindUnique.mockResolvedValue(null)

        await expect(reconcileNewsletterNotificationOrphan('orphan-notification-1')).resolves.toBe('parent_missing')

        expect(messageFindUnique).toHaveBeenCalledWith({ where: { messageId: 'fixture-message-1' }, select: { id: true } })
        expect(notificationUpsert).not.toHaveBeenCalled()
        expect(orphanUpdate).not.toHaveBeenCalled()
    })

    it('returns already_reconciled without writing when the audit row was previously reconciled', async () => {
        orphanFindUnique.mockResolvedValue({
            messageId: 'fixture-message-1',
            reconciledAt: new Date('2026-08-27T00:00:00.000Z'),
        })

        await expect(reconcileNewsletterNotificationOrphan('orphan-notification-1')).resolves.toBe('already_reconciled')

        expect(messageFindUnique).not.toHaveBeenCalled()
        expect(notificationUpsert).not.toHaveBeenCalled()
        expect(orphanUpdate).not.toHaveBeenCalled()
    })

    it.each(['invalid json', '{"unexpected":true}', '[]', '{"Type":"Notification","Message":"bad"}'])(
        'refuses an unrecognizable ledger payload without a write (case %#)', async rawEvent => {
            orphanFindUnique.mockResolvedValue({ messageId: 'fixture-message-1', rawEvent })
            messageFindUnique.mockResolvedValue({ id: 'message-row-1' })
            await expect(reconcileNewsletterNotificationOrphan('orphan-notification-1')).rejects.toThrow()
            expect(notificationUpsert).not.toHaveBeenCalled()
            expect(orphanUpdate).not.toHaveBeenCalled()
        },
    )

    const bounce = { eventType: 'Bounce', bounce: { bounceType: 'Transient', bounceSubType: 'MailboxFull' } }
    const fullBounce = JSON.stringify({ ...bounce, mail: { messageId: 'fixture-message-1' } })
    const sns = (message: string) => JSON.stringify({ Type: 'Notification', Message: message })
    it.each([
        ['full delivery', 'delivered', '{ "eventType": "Delivery", "mail": {"messageId":"fixture-message-1"} }', '{}'],
        ['full direct bounce', 'failed', fullBounce, JSON.stringify(bounce)],
        ['full SNS bounce', 'failed', sns(fullBounce), sns(JSON.stringify(bounce))],
        ['old compact non-bounce', 'delivered', '{}', '{}'],
        ['old compact bounce', 'failed', '{"eventType":"Bounce"}', '{"eventType":"Bounce"}'],
        ['new compact SNS bounce', 'failed', sns(JSON.stringify(bounce)), sns(JSON.stringify(bounce))],
    ])('compacts %s only on insert and leaves the diagnostic orphan in place', async (_format, type, rawEvent, compact) => {
        const timestamp = new Date('2026-08-26T00:00:00.000Z')
        orphanFindUnique.mockResolvedValue({
            id: 'orphan-row-1',
            notificationId: 'orphan-notification-1',
            messageId: 'fixture-message-1',
            type,
            timestamp,
            rawEvent,
            reconciledAt: null,
        })
        messageFindUnique.mockResolvedValue({ id: 'message-row-1' })
        notificationUpsert.mockResolvedValue({ id: 'notification-row-1' })
        orphanUpdate.mockResolvedValue({ id: 'orphan-row-1' })

        await expect(reconcileNewsletterNotificationOrphan('orphan-notification-1')).resolves.toBe('reconciled')

        expect(notificationUpsert).toHaveBeenCalledWith({
            where: { notificationId: 'orphan-notification-1' },
            create: {
                notificationId: 'orphan-notification-1',
                messageId: 'fixture-message-1',
                type,
                timestamp,
                rawEvent: compact,
            },
            update: {},
        })
        expect(orphanUpdate).toHaveBeenCalledWith({
            where: { id: 'orphan-row-1' },
            data: { reconciledAt: expect.any(Date) },
        })
    })
})
