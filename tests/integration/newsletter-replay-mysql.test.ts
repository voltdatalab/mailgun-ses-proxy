import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { parseNotificationEvent } from '@/lib/core/aws-utils'
import { wire } from '../fixtures/newsletter-event-wire'

const hostedFixture = process.env.GITHUB_ACTIONS === 'true' && process.env.runPrismaTests === 'true'

it.skipIf(!hostedFixture)('MySQL newsletter replay preserves the full row, inserts a compact row, and keeps the existing reconciliation target', async () => {
    // Check the workflow's disposable service *before* importing the application client (which loads dotenv).
    if (!/^mysql:\/\/ci:[\w-]+@127\.0\.0\.1:3306\/mailgun_ci$/.test(process.env.DATABASE_URL ?? '')) {
        throw new Error('Expected the loopback mailgun_ci fixture')
    }
    const { prisma, saveNewsletterNotification, saveNewsletterNotificationOrphan, reconcileNewsletterNotificationOrphan } = await import('@/service/database/db')
    const messageId = randomUUID()
    const batchId = randomUUID()
    const notificationId = randomUUID()
    const sample = wire('Bounce', 'SNS')
    const full = sample.body.replaceAll(sample.messageId, messageId)
    const replay = parseNotificationEvent(notificationId, full)
    const fields = { notificationId, messageId, type: 'failed', timestamp: sample.timestamp }
    const where = { notificationId }

    try {
        await prisma.newsletterBatch.create({ data: {
            id: batchId, batchId, siteId: 'replay.example.test', fromEmail: 'sender@example.test', contents: '{}',
            NewslettersMessages: { create: { messageId, toEmail: sample.recipient, formatedContents: '' } },
        } })
        const historical = await prisma.newsletterNotifications.create({ data: { ...fields, rawEvent: full } })
        await saveNewsletterNotification(replay)
        expect(await prisma.newsletterNotifications.findUniqueOrThrow({ where })).toEqual(historical)

        const freshId = randomUUID()
        await saveNewsletterNotification({ ...replay, notificationId: freshId })
        expect(await prisma.newsletterNotifications.findUniqueOrThrow({ where: { notificationId: freshId } }))
            .toMatchObject({ ...fields, notificationId: freshId, rawEvent: JSON.stringify({
                Type: 'Notification', Message: JSON.stringify({ eventType: 'Bounce', bounce: { bounceType: 'Permanent', bounceSubType: 'General' } }),
            }) })

        // The orphan holds the full direct SES body; reconciliation must not replace the target's SNS envelope.
        const direct = wire('Bounce', 'direct')
        const orphanBody = direct.body.replaceAll(direct.messageId, messageId)
        await saveNewsletterNotificationOrphan(parseNotificationEvent(notificationId, orphanBody))
        const orphan = await prisma.newsletterNotificationOrphan.findUniqueOrThrow({ where })
        expect(orphan).toMatchObject({ ...fields, rawEvent: orphanBody, reconciledAt: null })
        expect(await reconcileNewsletterNotificationOrphan(notificationId)).toBe('reconciled')
        expect(await prisma.newsletterNotifications.findUniqueOrThrow({ where })).toEqual(historical)
        expect(await prisma.newsletterNotificationOrphan.findUniqueOrThrow({ where }))
            .toEqual({ ...orphan, reconciledAt: expect.any(Date) })
    } finally {
        try {
            await prisma.$transaction([
                prisma.newsletterNotificationOrphan.deleteMany({ where: { messageId } }),
                prisma.newsletterNotifications.deleteMany({ where: { messageId } }),
                prisma.newsletterMessages.deleteMany({ where: { messageId } }),
                prisma.newsletterBatch.deleteMany({ where: { id: batchId } }),
            ])
        } finally {
            await prisma.$disconnect()
        }
    }
}, 15_000)
