import { expect, test } from 'vitest'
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
