import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ getSessionFromCookies: vi.fn(), getWorkerStatuses: vi.fn() }))
vi.mock('@/lib/dashboard/auth', () => ({ getSessionFromCookies: mocks.getSessionFromCookies }))
vi.mock('@/lib/core/worker-registry', () => ({ getWorkerStatuses: mocks.getWorkerStatuses }))

import { GET } from '@/app/dashboard/api/workers/route'

describe('GET /dashboard/api/workers', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.getWorkerStatuses.mockReturnValue([{ name: 'newsletter', alive: true }])
    })

    it('rejects requests without a verified session', async () => {
        mocks.getSessionFromCookies.mockResolvedValue(null)
        const response = await GET()
        expect(response.status).toBe(401)
        expect(mocks.getWorkerStatuses).not.toHaveBeenCalled()
    })

    it('returns worker statuses for a verified session', async () => {
        mocks.getSessionFromCookies.mockResolvedValue({ sub: 'user' })
        const response = await GET()
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ allAlive: true })
    })
})
