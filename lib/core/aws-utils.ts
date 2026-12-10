import { MailgunEvents, MailgunRecipientVariables } from "@/types/default"
import { SendEmailRequest } from "@aws-sdk/client-sesv2"
import { Prisma } from "../generated"
import { replaceAll } from "./common"

function doSubstitution(inputText: string, substitutions: MailgunRecipientVariables[0]) {
    for (const key of Object.keys(substitutions)) {
        inputText = replaceAll(
            inputText,
            `%recipient.${key}%`,
            substitutions[key as keyof MailgunRecipientVariables[0]]
        )
    }
    return inputText
}

export interface PreparedEmail {
    request: SendEmailRequest
    recipientVariables: MailgunRecipientVariables[0]
}

export function preparePayload(input: any, siteId: string): PreparedEmail[] {
    const recepientVariables = JSON.parse(input["recipient-variables"]) as MailgunRecipientVariables
    const receivers = Array.isArray(input.to) ? input.to : [input.to]
    const result = receivers.map((receiverEmail: string | number) => ({
        request: {
            ConfigurationSetName: process.env.NEWSLETTER_CONFIGURATION_SET_NAME,
            FromEmailAddress: input.from,
            Destination: { ToAddresses: [receiverEmail] },
            ReplyToAddresses: [input["h:Reply-To"]],
            Content: {
                Simple: {
                    Subject: {
                        Data: input.subject,
                    },
                    Body: {
                        Text: {
                            Data: doSubstitution(input.text, recepientVariables[receiverEmail]),
                        },
                        Html: {
                            Data: doSubstitution(input.html, recepientVariables[receiverEmail]),
                        },
                    },
                    Headers: [
                        {
                            Name: "List-Unsubscribe-Post",
                            Value: "List-Unsubscribe=One-Click",
                        },
                        {
                            Name: "List-Unsubscribe",
                            Value: `<${recepientVariables[receiverEmail].unsubscribe_url}>`,
                        },
                    ],
                },
            },
            EmailTags: [
                {
                    Name: "siteId",
                    Value: siteId,
                },
                {
                    Name: "batchId",
                    Value: input["v:email-id"],
                },
                {
                    Name: "ghost-email",
                    Value: "true",
                },
            ],
        },
        recipientVariables: recepientVariables[receiverEmail],
    }))
    return result
}

const awsToMailgunType = {
    Reject: "Rejected",
    Bounce: "Failed",
    // None: "Stored", <- not aws type
    Complaint: "Complained",
    Subscription: "Unsubscribed",
    Click: "Clicked",
    Open: "Opened",
    RenderingFailure: "Rejected",
    Delivery: "Delivered",
    Send: "Accepted",
}

export interface NotificationEvent {
    notificationId: string
    type: string
    isNewsletterEmailEvent: boolean
    isTransactionalEmailEvent: boolean
    messageId: string
    timestamp: Date
    compactNewsletterRaw: string
    raw: string
}

function normalizeEventTimestamp(value: string | Date | undefined, fallback = new Date()) {
    if (!value) return fallback
    if (value instanceof Date) return value

    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? fallback : parsed
}

function parseSESBody(raw: string) {
    const body = JSON.parse(raw)
    const sns = body.Type === "Notification"
    return { sns, event: sns ? JSON.parse(body.Message) : body }
}

// Keep SES category tokens, not arbitrary diagnostics. Omit malformed values
// individually rather than truncating a value into a different category.
function bounceCategory(value: unknown) {
    return typeof value === "string" && value.length > 0 && value.length <= 64 &&
        !/[^A-Za-z0-9_-]/.test(value) ? value : undefined
}

function compactNewsletterBody({ sns, event }: ReturnType<typeof parseSESBody>) {
    if (event.eventType !== "Bounce") return "{}"
    const bounceType = bounceCategory(event.bounce?.bounceType)
    const bounceSubType = bounceCategory(event.bounce?.bounceSubType)
    const bounce = bounceType || bounceSubType ? { bounceType, bounceSubType } : undefined
    const message = JSON.stringify({ eventType: "Bounce", bounce })
    // Preserve the wire shape: even the pre-compaction reader can distinguish
    // a direct Bounce from an SNS envelope by inspecting the top level alone.
    return sns ? JSON.stringify({ Type: "Notification", Message: message }) : message
}

export function compactNewsletterOrphanRaw(raw: string) {
    const body = parseSESBody(raw)
    // Older compact non-bounces are {}. Don't turn an unrecognizable ledger
    // payload into a non-bounce and mark the only evidence reconciled.
    if (!body.event || typeof body.event !== "object" || Array.isArray(body.event) ||
        (typeof body.event.eventType !== "string" && (body.sns || Object.keys(body.event).length !== 0))) {
        throw new Error("Unrecognized newsletter orphan event")
    }
    return compactNewsletterBody(body)
}

export function parseNotificationEvent(messageId: string, inputEvent: string): NotificationEvent {
    const body = parseSESBody(inputEvent)
    const event = body.event as {
        eventType: keyof typeof awsToMailgunType
        mail: {
            messageId: string,
            timestamp?: string | Date,
            tags: {
                batchId: string[],
                "ghost-email": string[],
                "transactional-email": string[]
            }
        },
        open?: { timestamp?: string | Date }
    }

    const mailgunType = awsToMailgunType[event.eventType] || "unknown"

    return {
        notificationId: messageId,
        type: String(mailgunType).toLocaleLowerCase(),
        messageId: event.mail.messageId,
        isNewsletterEmailEvent: event.mail.tags?.["ghost-email"]?.length > 0,
        isTransactionalEmailEvent: event.mail.tags?.["transactional-email"]?.length > 0,
        timestamp: normalizeEventTimestamp(event.open?.timestamp || event.mail.timestamp, new Date()),
        compactNewsletterRaw: compactNewsletterBody(body),
        raw: inputEvent,
    }
}

type MailgunEventPayload = Prisma.NewsletterNotificationsGetPayload<{
    select: { id: true, created: true, timestamp: true, type: true, messageId: true, rawEvent: true, newsletter: { select: { toEmail: true, newsletterBatch: { select: { batchId: true } } } } }
}>

export function formatAsMailgunEvent(event: MailgunEventPayload[], url: string) {
    const format = (event: MailgunEventPayload) => {
        const eventTimestamp = (event.timestamp || event.created).getTime()
        const { sns, event: ses } = parseSESBody(event.rawEvent)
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

        // Preserve the base API for Transient: direct used the same permanent
        // fields as every direct bounce; SNS had neither field. Other SNS
        // bounces now intentionally receive the direct bounce classification.
        if (ses.eventType === "Bounce" && !(sns && ses.bounce?.bounceType === "Transient")) {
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
