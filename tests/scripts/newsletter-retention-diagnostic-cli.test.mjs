import { expect, test, vi } from 'vitest'
import { diagnosticError } from '../../service/newsletter-retention-diagnostic.mjs'

const mocks = vi.hoisted(() => ({run:vi.fn(), adapter:vi.fn(), disconnect:vi.fn()}))
vi.mock('mariadb', () => ({default:{}}))
vi.mock('@prisma/adapter-mariadb', () => ({PrismaMariaDb:class {constructor(opts) { mocks.adapter(opts) }}}))
vi.mock('../../lib/generated/index.js', () => ({PrismaClient:class {$disconnect = mocks.disconnect}}))
vi.mock('../../service/newsletter-retention-single-campaign.js', () => ({runSingleCampaign:mocks.run}))

const diag = (phase,code = 'UNKNOWN') => ({phase,parent:0,elapsedMs:1,code})
const cases = [
    ['apply','delete_failed','requireAbsent',true,'delete_failed','ER_SOCKET_TIMEOUT'],
    ['simulate','reservation_read_failed','preflight',true,'reservation_read_failed','1205'],
    ['apply','campaign_reserved','reservation',false,'campaign_reserved'],
    ['simulate','campaign_reserved','preflight',false,'campaign_reserved'],
    ['apply','campaign_reserved','reservation',true,'execution_failed'],
    ['apply','preflight_failed: Ghost parity','preflight',true,'execution_failed'],
    ['simulate','campaign_reserved','reservation',false,'execution_failed'],
    ['apply','campaign_reserved','preflight',false,'execution_failed'],
    ['simulate','campaign_reserved',null,false,'execution_failed'],
    ['apply','campaign_reserved',null,false,'execution_failed'],
]
test.each(cases)('CLI %s %s phase=%s teardown failure=%s emits %s only on stderr',async (mode,state,phase,failedClose,reason,code) => {
    vi.resetModules(); vi.clearAllMocks()
    const originalExitCode = process.exitCode, argv = process.argv
    const err = phase ? diagnosticError(state,phase,0,1,{code}) : Error(state)
    if (state === 'delete_failed') err.query = 'private SQL'
    mocks.run.mockRejectedValue(err)
    if (failedClose) mocks.disconnect.mockRejectedValue(Error('private teardown')); else mocks.disconnect.mockResolvedValue(undefined)
    const stderr = vi.spyOn(console,'error').mockImplementation(() => {}), stdout = vi.spyOn(console,'log').mockImplementation(() => {})
    try {
        process.argv = [argv[0],'single-campaign','a'.repeat(64),'1,1,0,1','1,1,0,0','--ghost-snapshot','unused',...(mode === 'apply' ? ['--apply'] : [])]
        for (const [k,v] of Object.entries({NUCLEO_PROXY_DATABASE_URL:'mysql://fixture:fixture@127.0.0.1/proxy',NUCLEO_PROXY_DATABASE_NAME:'proxy',
            NUCLEO_SITE_ID:'fixture',NUCLEO_GHOST_DATABASE_NAME:'ghost',NUCLEO_GHOST_SERVER_UUID:'fixture-ghost',NUCLEO_PROXY_SERVER_UUID:'fixture-proxy'})) vi.stubEnv(k,v)
        await import('../../scripts/newsletter-retention-single-campaign.ts')
        await vi.waitFor(() => expect(stderr).toHaveBeenCalledTimes(1))
        expect(stderr.mock.calls).toEqual([[JSON.stringify(reason === 'execution_failed' ? {state:reason} : {state,diagnostic:diag(phase,code)})]])
        expect(stdout).not.toHaveBeenCalled(); expect(mocks.run).toHaveBeenCalledOnce(); expect(mocks.disconnect).toHaveBeenCalledTimes(2)
        expect(mocks.adapter.mock.calls.map(([opts]) => opts.socketTimeout)).toEqual([45_000,45_000]); expect(process.exitCode).toBe(1)
    } finally { process.exitCode = originalExitCode; process.argv = argv; vi.unstubAllEnvs(); vi.restoreAllMocks() }
})
