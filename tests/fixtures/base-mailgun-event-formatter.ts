// Frozen read-side oracle, copied from lib/core/aws-utils.ts at adf9b78.
// Independent of the live parser/formatter; also emulates a binary rollback.
import type { MailgunEvents } from '@/types/default'
import type { Prisma } from '@/lib/generated'

type MailgunEventPayload = Prisma.NewsletterNotificationsGetPayload<{
    select: { id: true, created: true, timestamp: true, type: true, messageId: true, rawEvent: true, newsletter: { select: { toEmail: true, newsletterBatch: { select: { batchId: true } } } } }
}>

export function baseFormatAsMailgunEvent(event: MailgunEventPayload[], url: string) {
    const format = (event: MailgunEventPayload) => {
        const eventTimestamp = (event.timestamp || event.created).getTime()
        const originalSESEvent = JSON.parse(event.rawEvent)
        const out = {
            event: event.type,
            id: `${event.id}-${event.messageId}`,
            timestamp: Math.floor(eventTimestamp / 1000),
            recipient: event.newsletter.toEmail,
            message: {
                headers: {
                    "message-id": event.newsletter.newsletterBatch.batchId,
                    "to": event.newsletter.toEmail
                },
            },
        } as MailgunEvents

        if (originalSESEvent.eventType == "Bounce") {
            out["severity"] = "permanent"
            out["reason"] = "suppress-bounce"
        }

        return out
    }

    return {
        items: event.map(format),
        paging: { next: url },
    }
}