import { expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({execute:vi.fn(), disconnect:vi.fn()}))
vi.mock('../../lib/database.js', () => ({prisma:{$disconnect:mocks.disconnect}}))
vi.mock('../../service/newsletter-retention-runtime.js', () => ({getNewsletterRetentionApplyDatabase:() => ({}), createNewsletterRetentionMariaDbLockProvider:vi.fn()}))
vi.mock('../../service/newsletter-retention-cli.js', () => ({executeNewsletterRetentionCli:mocks.execute, NewsletterRetentionCliError:class extends Error {},
    openVerifiedNewsletterRetentionEscrowSource:vi.fn(), readNewsletterRetentionJsonFile:vi.fn(), writeNewsletterRetentionEscrowFileExclusive:vi.fn(), writeNewsletterRetentionJsonFileExclusive:vi.fn()}))

test.each([
    ['commit_unknown',true], ['campaign_reserved',true], ['reservation_write_failed',true], ['campaign_reserved',false], ['commit_unknown',false],
])('apply CLI preserves primary %s and reports only a real secondary lock failure (%s)',async (state,failed) => {
    vi.resetModules(); vi.clearAllMocks()
    const { NewsletterRetentionApplyError } = await import('../../service/newsletter-retention-applier.js')
    mocks.execute.mockRejectedValue(Object.assign(new NewsletterRetentionApplyError(state,1,1,failed),{cause:Error('private driver data')}))
    const exitCode = process.exitCode, stderr = vi.spyOn(process.stderr,'write').mockImplementation(() => true), stdout = vi.spyOn(process.stdout,'write').mockImplementation(() => true)
    try {
        await import('../../scripts/newsletter-retention.ts')
        await vi.waitFor(() => expect(mocks.disconnect).toHaveBeenCalledOnce())
        expect(stderr.mock.calls).toEqual([[state + (failed ? ' lockReleaseFailed=true' : '') + '\n']]); expect(stdout).not.toHaveBeenCalled(); expect(process.exitCode).toBe(1)
    } finally { process.exitCode = exitCode; vi.restoreAllMocks() }
})
