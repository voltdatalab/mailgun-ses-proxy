import { expect, test, vi } from 'vitest'
import { isCampaignRecord, raceBarrier } from './single-campaign-ci-race'

test('matches complete campaign-key fields, including MySQL hex rendering', () => {
    const matches = (data: string | null) => isCampaignRecord(data, 'site', 'batch')
    for (const data of ["'site', 'batch', 'pk', 0", 'site, batch', '0x73697465, 0x6261746368']) expect(matches(data)).toBe(true)
    for (const data of [null, 'supremum pseudo-record', 'other-site, batch', 'site, batch-extra', 'batch, site', 'other, site, batch']) {
        expect(matches(data)).toBe(false)
    }
})

test.each(['observed', 'missing'] as const)('holder can proceed only on a positive observation: %s', async mode => {
    const { interleave, hold, inserting } = raceBarrier(30_000)
    const holderEnded = Promise.withResolvers<void>(), steps: string[] = []
    const actors = interleave(async () => {
        steps.push('header held')
        try { await hold(); steps.push('part attempted') } finally { holderEnded.resolve() }
    }, async () => {
        await Promise.resolve(); steps.push('issuing competing insert'); inserting.resolve()
        await holderEnded.promise; steps.push('contender settled')
    }, false, async () => {
        expect(steps).toEqual(['header held', 'issuing competing insert'])
        steps.push('checked wait')
        if (mode === 'missing') throw new Error('no matching edge')
    })
    if (mode === 'missing') await expect(actors).rejects.toThrow('no matching edge')
    else expect((await actors).map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(steps).toEqual(['header held', 'issuing competing insert', 'checked wait', ...(mode === 'observed' ? ['part attempted'] : []), 'contender settled'])
})

test('contender failure during setup aborts the held transaction without starting the observer', async () => {
    const { interleave, hold } = raceBarrier(30_000)
    const steps: string[] = []
    await expect(interleave(async () => {
        try { await hold(); steps.push('part attempted') } finally { steps.push('holder settled') }
    }, async () => { throw new Error('setup failed') }, false, async () => { steps.push('checked wait') })).rejects.toThrow('setup failed')
    expect(steps).toEqual(['holder settled'])
})

test.each(['actor ended', 'stalled observer', 'stale edge'] as const)('never release a holder on a lost observation race: %s', async mode => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const { interleave, hold, inserting } = raceBarrier(30_000)
    const issued = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), edge = Promise.withResolvers<void>()
    let writes = 0
    try {
        const run = interleave(async () => { try { await hold(); writes++ } finally { finish.resolve() } },
            async () => { inserting.resolve(); await finish.promise }, false, async deadline => {
                issued.resolve()
                if (mode === 'stale edge') vi.spyOn(performance, 'now').mockReturnValue(deadline)
                await edge.promise
            })
        const stopped = expect(run).rejects.toThrow(mode === 'actor ended' ? /contender completed/ : /observation expired/)
        await issued.promise
        if (mode === 'actor ended') finish.resolve()
        else if (mode === 'stale edge') edge.resolve() // timer has not run yet
        else await vi.advanceTimersByTimeAsync(20_000)
        await stopped
        expect(writes).toBe(0)
    } finally { edge.resolve(); vi.restoreAllMocks(); vi.useRealTimers() }
})
