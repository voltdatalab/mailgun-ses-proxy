import { DriverAdapterError, mockAdapter, mockAdapterFactory } from '@prisma/driver-adapter-utils'
import { expect, test, vi } from 'vitest'
import { PrismaClient } from '../../lib/generated/index.js'
import { claimSmallCampaign, reservationFailure } from '../../service/newsletter-retention-campaign-claim.js'

test('unrecognized origin cannot enter the tombstone or issue SQL', async () => {
    const $executeRaw = vi.fn()
    for (const invalid of [undefined, 'large', { origin: 'small' }]) {
        await expect(claimSmallCampaign({ $executeRaw }, 'site', 'batch', invalid as 'small')).rejects.toThrow(/^invalid campaign claim origin$/)
    }
    expect($executeRaw).not.toHaveBeenCalled()
})

// Exercise the installed Prisma raw-error wrapper without a socket or database.
// The only driver port is a synthetic adapter; it has no connection configuration.
test('Prisma interactive raw INSERT wraps the MariaDB errno; only the header error survives', async () => {
    const base = mockAdapter('mysql'), factory = mockAdapterFactory('mysql')
    const driver = new DriverAdapterError({kind:'UniqueConstraintViolation', originalCode:'1062', originalMessage:'private SQL and key', constraint:{index:'PRIMARY'}})
    const executeRaw = vi.fn(async () => { throw driver }), rollback = vi.fn(async () => {})
    factory.connect = async () => ({...base, dispose:async () => {}, startTransaction:async () => ({...base, executeRaw, options:{usePhantomQuery:true}, commit:async () => {}, rollback})})
    const client = new PrismaClient({adapter:factory})
    try {
        await expect(claimSmallCampaign(client, 'site', 'batch', 'small')).rejects.toThrow(/^reservation_write_failed$/)
        expect(executeRaw).not.toHaveBeenCalled()
        const attempt = client.$transaction(tx => claimSmallCampaign(tx, 'site', 'batch', 'small'))
        const error = await attempt.catch((e: unknown) => e)
        expect(reservationFailure(error)).toBe('campaign_reserved'); expect(error).toMatchObject({message:'campaign_reserved'})
        expect(error).not.toHaveProperty('meta'); expect(error).not.toHaveProperty('cause'); expect(JSON.stringify(error)).not.toContain('private')
        expect(executeRaw).toHaveBeenCalledOnce(); expect(rollback).toHaveBeenCalledOnce()
    } finally { await client.$disconnect() }
})
