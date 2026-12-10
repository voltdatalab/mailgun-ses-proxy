import { expect, test, vi } from 'vitest'
import { diagnosticError } from '../../service/newsletter-retention-diagnostic.mjs'

const mocks = vi.hoisted(() => ({run:vi.fn(), adapter:vi.fn(), disconnect:vi.fn()}))
vi.mock('mariadb', () => ({default:{}}))
vi.mock('@prisma/adapter-mariadb', () => ({PrismaMariaDb:class {constructor(opts) { mocks.adapter(opts) }}}))
vi.mock('../../lib/generated/index.js', () => ({PrismaClient:class {$disconnect = mocks.disconnect}}))
vi.mock('../../service/newsletter-retention-single-campaign.js', () => ({runSingleCampaign:mocks.run}))

test.each(['delete_failed','campaign_reserved'])('CLI keeps a halt, but never a clean skip on failed teardown: %s',async state => {
    vi.resetModules(); vi.clearAllMocks()
    const originalExitCode = process.exitCode, argv = process.argv
    const diagnostic = {phase:'requireAbsent',parent:0,elapsedMs:44891,code:'ER_SOCKET_TIMEOUT'}
    const err = state === 'campaign_reserved' ? diagnosticError(state,'reservation',0,1,{}) : diagnosticError(state,'requireAbsent',0,44891,{errno:45026,sql:'private SQL'})
    if (state === 'delete_failed') err.query = 'private SQL'
    mocks.run.mockRejectedValue(err); mocks.disconnect.mockRejectedValue(Error('private teardown'))
    const stderr = vi.spyOn(console,'error').mockImplementation(() => {}), stdout = vi.spyOn(console,'log').mockImplementation(() => {})
    try {
        process.argv = [argv[0],'single-campaign','a'.repeat(64),'1,1,0,1','1,1,0,0','--ghost-snapshot','unused','--apply']
        for (const [k,v] of Object.entries({NUCLEO_PROXY_DATABASE_URL:'mysql://fixture:fixture@127.0.0.1/proxy',NUCLEO_PROXY_DATABASE_NAME:'proxy',
            NUCLEO_SITE_ID:'fixture',NUCLEO_GHOST_DATABASE_NAME:'ghost',NUCLEO_GHOST_SERVER_UUID:'fixture-ghost',NUCLEO_PROXY_SERVER_UUID:'fixture-proxy'})) vi.stubEnv(k,v)
        await import('../../scripts/newsletter-retention-single-campaign.ts')
        await vi.waitFor(() => expect(stderr).toHaveBeenCalledTimes(1))
        expect(stderr.mock.calls).toEqual([[JSON.stringify(state === 'campaign_reserved' ? {state:'execution_failed'} : {state,diagnostic})]])
        expect(stdout).not.toHaveBeenCalled(); expect(mocks.run).toHaveBeenCalledOnce(); expect(mocks.disconnect).toHaveBeenCalledTimes(2)
        expect(mocks.adapter.mock.calls.map(([opts]) => opts.socketTimeout)).toEqual([45_000,45_000]); expect(process.exitCode).toBe(1)
    } finally { process.exitCode = originalExitCode; process.argv = argv; vi.unstubAllEnvs(); vi.restoreAllMocks() }
})
