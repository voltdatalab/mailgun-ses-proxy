import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import type { GhostSnapshot } from './newsletter-retention-single-campaign.js'

type Totals = GhostSnapshot['totals']
type Pins = { campaignSha256: string; databaseName: string; serverUuid: string; expected: Totals }
const maxBytes = 8 * 1024 * 1024
const maxRecipients = 20_000
const maxAgeMs = 60 * 60 * 1000
const fields = ['recipients', 'delivered', 'failed', 'opened'] as const
const envelope = ['version', 'campaignSha256', 'readAtUtc', 'databaseName', 'serverUuid', 'recipients', 'totals']
const rowFields = ['digest', 'deliveredAt', 'failedAt', 'openedAt']
const refusal = 'Ghost snapshot rejected'

function check(ok: unknown): asserts ok {
    if (!ok) throw new Error(refusal)
}
function exactObject(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
    check(value !== null && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)))
}
function digest(value: unknown): asserts value is string {
    check(typeof value === 'string' && value.length === 64 && !/[^a-f0-9]/.test(value))
}
function utc(value: unknown): number {
    check(typeof value === 'string' && value.length === 24)
    const time = Date.parse(value)
    check(Number.isFinite(time) && new Date(time).toISOString() === value)
    return time
}
function eventTime(value: unknown, readAt: number): string | null {
    if (value === null) return null
    check(typeof value === 'string' && utc(value) <= readAt)
    return value
}

// On already-valid JSON, each colon outside a string introduces one object
// member. An exact schema gives us the expected number; any extra member was
// silently overwritten by JSON.parse (including escaped spellings of a key).
function memberCount(json: string): number {
    let count = 0, inString = false
    for (let i = 0; i < json.length; i++) {
        if (inString && json[i] === '\\') i++
        else if (json[i] === '"') inString = !inString
        else if (!inString && json[i] === ':') count++
    }
    return count
}

function parse(bytes: Buffer, pins: Pins, now: Date): { snapshot: GhostSnapshot; readAtUtc: string } {
    const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const value: unknown = JSON.parse(json)
    exactObject(value, envelope)
    check(value.version === 1)
    digest(value.campaignSha256)
    check(value.campaignSha256 === pins.campaignSha256)
    for (const key of ['databaseName', 'serverUuid'] as const) {
        const id = pins[key]
        check(typeof id === 'string' && id.length > 0 && id.length <= 255 && /^[\x21-\x7e]+$/.test(id) && value[key] === id)
    }
    const readAt = utc(value.readAtUtc)
    const age = now.getTime() - readAt
    check(age >= 0 && age <= maxAgeMs)
    exactObject(value.totals, fields)
    exactObject(pins.expected, fields)
    check(Array.isArray(value.recipients) && value.recipients.length > 0 && value.recipients.length <= maxRecipients)
    check(memberCount(json) === envelope.length + fields.length + rowFields.length * value.recipients.length)
    const seen = new Set<string>()
    const totals: Totals = { recipients: 0, delivered: 0, failed: 0, opened: 0 }
    const recipients = value.recipients.map((row: unknown) => {
        exactObject(row, rowFields)
        digest(row.digest)
        check(!seen.has(row.digest))
        seen.add(row.digest)
        const deliveredAt = eventTime(row.deliveredAt, readAt)
        const failedAt = eventTime(row.failedAt, readAt)
        const openedAt = eventTime(row.openedAt, readAt)
        totals.recipients++
        if (deliveredAt !== null) totals.delivered++
        if (failedAt !== null) totals.failed++
        if (openedAt !== null) totals.opened++
        return { digest: row.digest, deliveredAt, failedAt, openedAt }
    })
    for (const k of fields) check(totals[k] === value.totals[k])
    return { snapshot: { recipients, totals }, readAtUtc: new Date(readAt).toISOString() }
}

async function capture(path: string): Promise<Buffer> {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants
    check(O_NOFOLLOW && O_NONBLOCK)
    const fd = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    try {
        const before = await fd.stat({ bigint: true })
        check(before.isFile() && (Number(before.mode) & 0o7777) === 0o600 && before.size > 0 && before.size <= maxBytes)
        const size = Number(before.size)
        // A concurrently growing file must not turn this into an unbounded read.
        const buf = Buffer.alloc(size + 1)
        let used = 0
        while (used < buf.length) {
            const { bytesRead } = await fd.read(buf, used, buf.length - used, null)
            if (!bytesRead) break
            used += bytesRead
        }
        const after = await fd.stat({ bigint: true })
        check(used === size && after.size === before.size && after.ctimeNs === before.ctimeNs && after.mode === before.mode)
        return buf.subarray(0, size)
    } finally {
        await fd.close()
    }
}

export async function readGhostSnapshotFile(path: string, pins: Pins, now?: Date,
    proof?: { after: Date; onTotalsMismatch?: () => void }): Promise<{snapshot: GhostSnapshot; readAtUtc: string; sha256: string}> {
    try {
        const bytes = await capture(path)
        const file = parse(bytes, pins, now ?? new Date())
        if (!fields.every(k => file.snapshot.totals[k] === pins.expected[k])) {
            // A stale, unpinned, malformed or internally inconsistent file is not proof of changed data.
            if (proof && Date.parse(file.readAtUtc) > proof.after.getTime()) proof.onTotalsMismatch?.()
            throw new Error(refusal)
        }
        return { ...file, sha256: createHash('sha256').update(bytes).digest('hex') }
    } catch {
        // Neither filesystem errors (path) nor JSON errors (source snippets) are safe to forward.
        throw new Error(refusal)
    }
}
