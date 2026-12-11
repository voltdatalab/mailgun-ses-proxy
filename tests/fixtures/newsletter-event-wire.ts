// Synthetic one-recipient SES event publishing bodies; no captured messages or padding.
// Both transports carry the same SES bytes. SNS includes a size-accurate, non-verifying
// stand-in for a base64-encoded 2048-bit RSA signature; no key or certificate is needed.
export const eventNames = {
    Delivery: 'delivered', Bounce: 'failed', Complaint: 'complained', Open: 'opened', Click: 'clicked',
} as const
export type Kind = keyof typeof eventNames
export type Transport = 'direct' | 'SNS'
export const kinds = Object.keys(eventNames) as Kind[]
export const transports: Transport[] = ['direct', 'SNS']
const mailTime = '2026-03-12T12:05:16.129Z'
const actionTime = '2026-03-12T12:10:33.815Z'
export const batch = '67d06c1db63e610001d5a840'
export const site = 'weekly.example.test'

export function wire(kind: Kind, transport: Transport, stream: 'newsletter' | 'transactional' = 'newsletter',
    categories: { bounceType?: unknown; bounceSubType?: unknown } = { bounceType: 'Permanent', bounceSubType: 'General' }) {
    const index = kinds.indexOf(kind) + 1
    const recipient = `reader-${index}@example.test`
    const source = 'dispatch@weekly.example.test'
    const messageId = `01000196764c2012-49e582a0-3baa-4e27-a565-2db1aa5d2f0${index}-000000`
    const subject = 'Edição semanal: ciência e saúde'
    const subjectHeaders = { from: [`Boletim <${source}>`], to: [recipient], subject, messageId }
    const action = { timestamp: actionTime }
    const browser = { ...action, ipAddress: '192.0.2.18', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15' }
    const detail = {
        Delivery: { ...action, processingTimeMillis: Date.parse(actionTime) - Date.parse(mailTime), recipients: [recipient], smtpResponse: '250 2.0.0 OK queued', remoteMtaIp: '192.0.2.42' },
        Bounce: { ...action, ...categories, feedbackId: `bounce-${messageId}`, bouncedRecipients: [{ emailAddress: recipient, action: 'failed', status: '5.1.1', diagnosticCode: 'smtp; 550 5.1.1 User unknown' }] },
        Complaint: { ...action, feedbackId: `complaint-${messageId}`, complaintFeedbackType: 'abuse', complainedRecipients: [{ emailAddress: recipient }] },
        Open: browser,
        Click: { ...browser, link: 'https://weekly.example.test/articles/ciencia?utm_source=newsletter' },
    }
    const ses = JSON.stringify({
        eventType: kind,
        mail: {
            timestamp: mailTime, source, sourceArn: `arn:aws:ses:us-east-1:123456789012:identity/${site}`,
            sendingAccountId: '123456789012', messageId, destination: [recipient], headersTruncated: false,
            headers: [
                { name: 'From', value: subjectHeaders.from[0] }, { name: 'To', value: recipient },
                { name: 'Subject', value: subject },
                { name: 'List-Unsubscribe', value: `<https://${site}/unsubscribe/member-${index}>` },
                { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
            ],
            commonHeaders: subjectHeaders,
            tags: stream === 'newsletter'
                ? { siteId: [site], batchId: [batch], 'ghost-email': ['true'], 'ses:configuration-set': ['newsletter-events'] }
                : { 'transactional-email': ['true'], 'ses:configuration-set': ['system-events'] },
        },
        [kind.toLowerCase()]: detail[kind],
    })
    const topic = 'arn:aws:sns:us-east-1:123456789012:mail-events'
    const snsId = `25014e05-ef86-478f-8445-12ea0c849c0${index}`
    const body = transport === 'direct' ? ses : JSON.stringify({
        Type: 'Notification', MessageId: snsId, TopicArn: topic, Message: ses, Timestamp: actionTime,
        SignatureVersion: '1', Signature: Buffer.from(Uint8Array.from({ length: 256 }, (_, i) => i)).toString('base64'),
        SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0123456789abcdef0123456789abcdef.pem',
        UnsubscribeURL: `https://sns.us-east-1.amazonaws.com/?Action=Unsubscribe&SubscriptionArn=${topic}:${snsId}`,
    })
    // Historical parser gives Open its own timestamp; other kinds use mail.timestamp.
    return { body, recipient, messageId, timestamp: new Date(kind === 'Open' ? actionTime : mailTime) }
}
