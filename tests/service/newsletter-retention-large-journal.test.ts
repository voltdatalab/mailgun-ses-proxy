import { readFileSync } from 'node:fs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { claimSmallCampaign } from '../../service/newsletter-retention-campaign-claim.js'
import { proveLargeCampaignAbsent } from '../../service/newsletter-retention-large-absence.js'
import { describe, expect, it, vi } from 'vitest'
import { ColumnTypeEnum, DriverAdapterError, mockAdapter, mockAdapterFactory } from '@prisma/driver-adapter-utils'
import { PrismaClient } from '../../lib/generated/index.js'
import { sealPlan } from '../../service/newsletter-retention-large-plan.js'
import { applyLargeJournalPart, JournalCommitUnknown, JournalHeaderDeadlock, persistLargePlan, readLargeJournal, closeLargeJournal, resumeLargeJournal, suspendLargeJournal,
    type JournalDatabase, type JournalTx } from '../../service/newsletter-retention-large-journal.js'

// Compile-time compatibility. The runtime Prisma test below uses only a mock adapter.
type Compatible<T extends JournalDatabase> = T
export type PrismaInteractiveJournal = Compatible<PrismaClient>

import { hash, created, siteId, batchId, fixture, Model, mark, unrelated, identityQuery, identity, privateDriverError, type FakeTx } from './newsletter-retention-large-journal-model.js'

describe('large journal (offline)', () => {
    it('declares one additive InnoDB table with the uniqueness constraints modeled below', () => {
        const ddl = readFileSync('prisma/migrations/20261209120000_add_newsletter_retention_large_journal/migration.sql', 'utf8')
            .replace(/--[^\n]*/g, '').trim()
        expect(ddl.split(';').filter(s => s.trim())).toHaveLength(1)
        expect(ddl).toMatch(/^CREATE TABLE `NewsletterRetentionLargeJournal`/)
        expect(ddl).toMatch(/ENGINE=InnoDB\b/)
        for (const status of ['open','suspended','closed','small_done','pending','committed']) expect(ddl).toContain(`'${status}'`)
        expect(ddl).toContain('`finalEvidenceJson` IS NOT NULL')
        expect(ddl).toContain('PRIMARY KEY (`planSha256`, `ordinal`)')
        expect(ddl).toContain('UNIQUE INDEX `uq_retention_large_campaign` (`siteId`, `batchId`)')
        expect(ddl).toMatch(/`ordinal` > 0 AND [^\n]*`rowCount` BETWEEN 1 AND 500 AND/)
    })
    it.each([
        { problem: 'wrong database', rows: [{ ...identity, databaseName: 'Proxy' }] },
        { problem: 'wrong server', rows: [{ ...identity, serverUuid: 'other' }] },
        { problem: 'null database', rows: [{ ...identity, databaseName: null }] },
        { problem: 'missing UUID', rows: [{ databaseName: 'proxy' }] },
        { problem: 'missing identity', rows: [] },
        { problem: 'ambiguous identity', rows: [identity, identity] }
    ])('refuses writes and nonempty independent readback: $problem', async ({ rows }) => {
        const db = new Model(), plan = fixture(), mutate = vi.fn(mark)
        db.identityRows = rows
        await expect(persistLargePlan(db, plan)).rejects.toThrow('instance binding mismatch')
        expect(db.transactions.at(-1)?.sql).toEqual([identityQuery]); expect(db.state.journal).toEqual([])
        db.identityRows = [identity]; await persistLargePlan(db, plan)
        db.identityRows = rows; const before = structuredClone(db.state)
        await expect(applyLargeJournalPart(db, plan, 1, mutate)).rejects.toThrow('instance binding mismatch')
        expect(db.transactions.at(-1)?.sql).toEqual([identityQuery]); expect(mutate).not.toHaveBeenCalled()
        const observer = new Model(); observer.state = before; observer.identityRows = rows
        await expect(readLargeJournal(observer, plan.planSha256)).rejects.toThrow('instance binding mismatch')
        // Without a header there is no authoritative identity or rollback proof.
        expect(await readLargeJournal(observer, hash('absent'))).toBeNull()
        expect(db.state).toEqual(before)
    })
    it('sets explicit acquisition and run budgets around all checks and mutations', async () => {
        const db = new Model(), plan = fixture()
        await persistLargePlan(db, plan); await applyLargeJournalPart(db, plan, 1, mark); await readLargeJournal(db, plan.planSha256)
        expect(db.transactions).toHaveLength(3)
        for (const [i, { options, sql }] of db.transactions.entries()) {
            expect(options.maxWait).toBeGreaterThan(0); expect(options.timeout).toBeGreaterThan(0)
            expect(options.maxWait + options.timeout).toBeLessThanOrEqual(i === 1 ? 8_000 : 120_000)
            expect(sql).toContain(identityQuery)
        }
    })
    it('rejects a transaction provider that returns without running its callback', async () => {
        const db: JournalDatabase<FakeTx> = { $transaction: async <T>() => undefined as T }
        const plan = fixture(), fn = vi.fn(mark)
        await expect(persistLargePlan(db, plan)).rejects.toThrow('write callback did not finish')
        await expect(applyLargeJournalPart(db, plan, 1, fn)).rejects.toThrow('write callback did not finish')
        await expect(readLargeJournal(db, plan.planSha256)).rejects.toThrow('read callback did not finish')
        expect(fn).not.toHaveBeenCalled()
    })
    it('does not expose driver or adapter errors, including forged journal messages', async () => {
        const db = new Model(), plan = fixture(), fn = vi.fn(mark); await persistLargePlan(db, plan)
        const checkError = async (result: Promise<unknown>, message: string) => {
            await expect(result).rejects.toThrow(`retention journal: ${message}`)
            await expect(result).rejects.not.toHaveProperty('cause'); await expect(result).rejects.not.toHaveProperty('meta')
            await expect(result).rejects.not.toThrow('private')
        }
        await checkError(applyLargeJournalPart(db, plan, 1, async () => { throw privateDriverError() }), 'write failed')
        db.fault = 'identityRead'
        await checkError(applyLargeJournalPart(db, plan, 1, fn), 'write failed'); expect(fn).not.toHaveBeenCalled()
        await checkError(readLargeJournal(db, plan.planSha256), 'read failed')
    })
    it('persists exact sealed bytes and rejects competing manifests and duplicate inserts', async () => {
        const db = new Model(), plan = fixture(), other = fixture('competing')
        expect(await readLargeJournal(db, plan.planSha256)).toBeNull()
        const race = await Promise.allSettled([persistLargePlan(db, plan), persistLargePlan(db, other)])
        expect(race.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
        await expect(persistLargePlan(db, plan)).rejects.toMatchObject({code:'campaign_reserved',message:'campaign_reserved'})
        expect(await readLargeJournal(db, plan.planSha256)).toEqual({ plan, receipts: [], nextOrdinal: 1, state:'open', stateVersion:0, finalEvidence:null })
        expect(await readLargeJournal(db, other.planSha256)).toBeNull()
    })
    it('reservations conflict only on the same tenant and campaign pair', async () => {
        const db = new Model(), otherTenant = {siteId:'other-site', batchId}, otherCampaign = {siteId, batchId:'other-campaign'}
        await persistLargePlan(db, fixture())
        await persistLargePlan(db, fixture('tenant', undefined, otherTenant))
        const small = (s: typeof otherTenant) => db.$transaction(tx => claimSmallCampaign(tx, s.siteId, s.batchId, 'small'), {isolationLevel:'RepeatableRead',maxWait:1000,timeout:7000})
        await small(otherCampaign)
        await expect(small(otherTenant)).rejects.toThrow(/^campaign_reserved$/)
        await expect(persistLargePlan(db, fixture('later', undefined, otherCampaign))).rejects.toMatchObject({code:'campaign_reserved'})
        expect(db.state.journal.filter(row => row.ordinal === 0).map(({siteId,batchId,status}) => ({siteId,batchId,status}))).toEqual([
            {siteId,batchId,status:'open'}, {...otherTenant,status:'open'}, {...otherCampaign,status:'small_done'}])
    })
    it.each([
        ['header', {errno:1213}, true],
        ['header', {code:'P2010',meta:{code:'1213'}}, true],
        ['header', {code:'P2010',meta:{driverAdapterError:{cause:{kind:'TransactionWriteConflict',originalCode:'1213'}}}}, true],
        ['header', {errno:1205}, false], ['header', {code:'1213'}, false],
        ['header', {code:'P2034'}, false], ['header', {code:'P2002'}, false],
        ['header', {code:'P2010',meta:{code:'1062',driverAdapterError:{cause:{originalCode:'1213'}}}}, false],
        ['header', {errno:1213,code:'P2010',meta:{code:'1205'}}, false],
        ['header', {code:'P2010',meta:{code:'40001'}}, false], ['header', {cause:{errno:1213}}, false],
        ['part', {errno:1213}, false], ['part', {code:'P2010',meta:{driverAdapterError:{cause:{originalCode:'1062'}}}}, false],
        ['identity', {errno:1213}, false],
    ] as const)('reports only a positive server 1213 from the header INSERT as a deadlock: %#', async (where, driver, victim) => {
        const db = new Model(), plan = fixture(), error = Object.assign(Error('private SQL/1062/1213'), driver)
        const faulty: JournalDatabase = {$transaction: (fn, options) => db.$transaction(tx => fn({
            $queryRaw:(sql,...v) => { if (where === 'identity') throw error; return tx.$queryRaw(sql,...v) },
            $executeRaw:(sql,...v) => {
                if (where === (sql.join('?').includes('siteId, batchId') ? 'header' : 'part')) throw error
                return tx.$executeRaw(sql,...v)
            },
        }), options)}
        const result = await persistLargePlan(faulty, plan).catch((e: unknown) => e)
        if (victim) expect(result).toBeInstanceOf(JournalHeaderDeadlock)
        else expect(result).toMatchObject({message:'retention journal: write failed'})
        for (const key of ['code','meta','cause']) expect(result).not.toHaveProperty(key)
        expect(db.transactions).toHaveLength(1); expect(db.state.journal).toEqual([])
    })
    it('propagates the installed Prisma raw 1213 wrapper as a distinct failure and rolls back exactly once', async () => {
        const base = mockAdapter('mysql'), factory = mockAdapterFactory('mysql')
        const executeRaw = vi.fn(async () => { throw new DriverAdapterError({kind:'TransactionWriteConflict', originalCode:'1213', originalMessage:'private SQL'}) })
        const queryRaw = vi.fn(async () => ({ columnNames:['databaseName','serverUuid'], columnTypes:[ColumnTypeEnum.Text, ColumnTypeEnum.Text], rows:[['proxy','server']] }))
        const rollback = vi.fn(async () => {}), commit = vi.fn(async () => {})
        const startTransaction = vi.fn(async () => ({...base, executeRaw, queryRaw, rollback, commit, options:{usePhantomQuery:true}}))
        factory.connect = async () => ({...base, dispose:async () => {}, startTransaction})
        const client = new PrismaClient({adapter:factory})
        try {
            await expect(persistLargePlan(client, fixture())).rejects.toBeInstanceOf(JournalHeaderDeadlock)
            for (const fn of [startTransaction, queryRaw, executeRaw, rollback]) expect(fn).toHaveBeenCalledOnce()
            expect(commit).not.toHaveBeenCalled()
        } finally { await client.$disconnect() }
    })
    it('never sends the observed header INSERT through a root client', async () => {
        const db = new Model(), executeRaw = vi.fn(async () => 1)
        const faulty: JournalDatabase = {$transaction: (fn, options) => db.$transaction(tx => {
            const root = { ...tx, $connect:async () => {}, $executeRaw:executeRaw }
            return fn(root)
        }, options)}
        await expect(persistLargePlan(faulty, fixture())).rejects.toThrow(/^retention journal: write failed$/)
        expect(executeRaw).not.toHaveBeenCalled()
    })
    it('does not reclassify a previously public reservation error from a different statement', async () => {
        const db = new Model(), plan = fixture(); await persistLargePlan(db, plan)
        const reserved = await persistLargePlan(db, plan).catch((e: unknown) => e)
        expect(reserved).toMatchObject({code:'campaign_reserved'})
        const faulty: JournalDatabase = {$transaction: (fn, options) => db.$transaction(tx => fn({
            $queryRaw:() => { throw reserved }, $executeRaw: tx.$executeRaw,
        }), options)}
        await expect(persistLargePlan(faulty, plan)).rejects.toThrow(/^retention journal: write failed$/)
    })
    it('never classifies or replays 1213 from the transaction provider after the seal callback finishes', async () => {
        const db = new Model(), plan = fixture()
        const ambiguous: JournalDatabase = {$transaction: async (fn, options) => {
            await db.$transaction(fn, options)
            throw Object.assign(Error('private commit failure'), {errno:1213})
        }}
        const error = await persistLargePlan(ambiguous, plan).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(JournalCommitUnknown); expect(error).toMatchObject({planSha256:plan.planSha256, ordinal:0})
        expect(db.transactions).toHaveLength(1); expect(db.state.journal).toHaveLength(1 + plan.parts.length)
    })
    it.each(['small_done','open'])('serializes competing small and precomputed large claims: %s wins', async first => {
        const db = new Model(), plan = fixture(), loser = first === 'open' ? 'small_done' : 'open'
        let holding!: () => void, release!: () => void, waiting!: () => void
        const locked = new Promise<void>(r => { holding = r }), gate = new Promise<void>(r => { release = r })
        const queued = new Promise<void>(r => { waiting = r })
        db.attempted = kind => { if (kind === loser) waiting() }
        db.holdingClaim = async kind => { if (kind === first) { holding(); await gate } }
        const claim = (kind: string) => kind === 'open' ? persistLargePlan(db, plan) : db.$transaction(
            async tx => { await claimSmallCampaign(tx, siteId, batchId, 'small'); for (const p of plan.parts) await mark(tx, { ...p, ...plan }) },
            { isolationLevel:'RepeatableRead', maxWait:1_000, timeout:7_000 })
        const winner = claim(first); await locked
        const competing = claim(loser); await queued
        expect(db.state.journal).toEqual([]); release(); await winner; await expect(competing).rejects.toThrow(/^campaign_reserved$/)
        expect(db.state.journal[0]).toMatchObject({ status:first, siteId, batchId })
        if (first === 'small_done') {
            expect(db.state.journal).toHaveLength(1); expect(db.state.present).toEqual(new Set([unrelated]))
            await expect(persistLargePlan(db, fixture('late seal'))).rejects.toThrow('campaign_reserved')
        } else expect(db.state.present.size).toBe(4)
    })
    it('rolls back a failed small-path claim and its row changes before admitting a waiting large seal', async () => {
        const db = new Model(), plan = fixture(); let claimed!: () => void, waiting!: () => void, release!: () => void
        const locked = new Promise<void>(r => { claimed = r }), queued = new Promise<void>(r => { waiting = r })
        const gate = new Promise<void>(r => { release = r })
        db.attempted = kind => { if (kind === 'open') waiting() }
        const small = db.$transaction(async tx => {
            await claimSmallCampaign(tx, siteId, batchId, 'small'); await mark(tx, { ...plan.parts[0], ...plan })
            claimed(); await gate; throw Error('after child DML')
        }, { isolationLevel:'RepeatableRead',maxWait:1000,timeout:7000 })
        await locked; const large = persistLargePlan(db, plan); await queued; release()
        await expect(small).rejects.toThrow('after child DML'); await large
        expect(db.state.present.size).toBe(4); expect(db.state.journal[0].status).toBe('open')
    })
    it('suspension holds the reservation and stops both new and receipted parts; only an explicit current-version resume reopens it', async () => {
        const db = new Model(), plan = fixture(), mutate = vi.fn(mark); await persistLargePlan(db, plan)
        await applyLargeJournalPart(db, plan, 1, mutate); await suspendLargeJournal(db, plan, 0)
        await expect(db.$transaction(tx => claimSmallCampaign(tx,siteId,batchId, 'small'), {isolationLevel:'RepeatableRead',maxWait:1000,timeout:7000})).rejects.toThrow()
        expect(await readLargeJournal(db, plan.planSha256)).toMatchObject({state:'suspended', stateVersion:1, nextOrdinal:null, finalEvidence:null})
        for (const ordinal of [1,2]) await expect(applyLargeJournalPart(db, plan, ordinal, mutate)).rejects.toThrow('not open')
        await expect(persistLargePlan(db, fixture('stale'))).rejects.toThrow()
        await expect(resumeLargeJournal(db, plan, 0)).rejects.toThrow('transition refused')
        await resumeLargeJournal(db, plan, 1)
        expect(await readLargeJournal(db, plan.planSha256)).toMatchObject({state:'open', stateVersion:2, nextOrdinal:2})
        await suspendLargeJournal(db, plan, 2)
        await expect(resumeLargeJournal(db, plan, 1)).rejects.toThrow('transition refused'); expect(mutate).toHaveBeenCalledTimes(1)
    })
    it('derives every independent absence probe from the retained seal, not a caller key list', async () => {
        const plan = sealPlan({ siteId, batchId, campaignSha256:hash(batchId), manifestSha256:hash('m'), ghostStateSha256:hash('g'),
            databaseName:'proxy', serverUuid:'server', cutoffUtc:'2025-01-01T00:00:00.000Z',expected:{B:1,M:1,E:1,N:1}}, {
            B:[{id:'p', siteId, batchId, created}],M:[{id:'m', messageId:'mid', newsletterBatchId:'p', created}],
            E:[{id:'e', messageId:'eid', newsletterBatchId:'p', created}],N:[{id:'n', messageId:'mid', notificationId:'nid', timestamp:created, created}] })
        const db = new Model()
        await db.$transaction(tx => proveLargeCampaignAbsent(tx, plan), { isolationLevel:'RepeatableRead',maxWait:1000,timeout:7000 })
        expect(db.probes).toEqual([
            ['NewsletterBatch','siteId,batchId',[siteId,batchId]], ['NewsletterBatch','id',['p']],
            ['NewsletterMessages','newsletterBatchId',['p']], ['NewsletterErrors','newsletterBatchId',['p']],
            ['NewsletterMessages','id',['m']], ['NewsletterErrors','id',['e']], ['NewsletterNotifications','id',['n']],
            ['NewsletterNotifications','notificationId',['nid']], ['NewsletterNotificationOrphan','notificationId',['nid']],
            ...['NewsletterMessages','NewsletterErrors','NewsletterNotifications','NewsletterNotificationOrphan','SystemMails']
                .map(t => [t,'messageId',['eid','mid']]),
        ])
    })
    it('closes only after independent primary absence and fresh scoped Ghost parity; closed rejects all replay', async () => {
        const pins = { campaignSha256: hash(batchId), databaseName:'ghost', serverUuid:'ghost-id', expected:{recipients:1, delivered:1, failed:0, opened:0} }
        const recipients = [{digest:hash('reader'), deliveredAt:created.toISOString(), failedAt:null, openedAt:null}]
        const ghost = {totals:pins.expected, recipients}, state = ghostStateSha256(pins, ghost)
        const plan = fixture('close', state), writer = new Model(), observer = new Model()
        const now = new Date(Date.now() - 1000), proxyTime = new Date(now.getTime() - 1000)
        writer.now = now; observer.now = proxyTime; observer.sessionId = BigInt(2)
        let residual = false
        observer.absentResidual = t => residual && t === 'NewsletterNotificationOrphan'
        const reader: JournalDatabase<JournalTx> = { $transaction(fn, options) {
            observer.state = structuredClone(writer.state)
            return observer.$transaction(fn, options)
        } }
        const dir = await mkdtemp(join(tmpdir(), 'close-proof-')), file = join(dir,'private.json')
        let at = now, drift = false, changeGeneration = false
        const collect = vi.fn(async () => {
            if (changeGeneration) { await suspendLargeJournal(writer,plan,0); await resumeLargeJournal(writer,plan,1) }
            await writeFile(file, JSON.stringify({version:1, campaignSha256:pins.campaignSha256, databaseName:pins.databaseName, serverUuid:pins.serverUuid,
                readAtUtc:at.toISOString(), ...ghost, recipients:drift ? [{...recipients[0],digest:hash('another')}] : recipients}), {mode:0o600})
            return file
        })
        const close = () => closeLargeJournal(writer, reader, plan, {pins, collect})
        try {
            await persistLargePlan(writer, plan); await applyLargeJournalPart(writer,plan,1,mark)
            await expect(close()).rejects.toThrow('incomplete'); expect(collect).not.toHaveBeenCalled()
            await applyLargeJournalPart(writer,plan,2,mark)
            expect(await readLargeJournal(writer,plan.planSha256)).toMatchObject({state:'open',nextOrdinal:null,finalEvidence:null})
            residual = true; await expect(close()).rejects.toThrow('final observation failed'); expect(collect).not.toHaveBeenCalled()
            expect(observer.probes).toContainEqual(['NewsletterNotificationOrphan','messageId',['ses:m1','ses:m2']])
            residual = false; observer.identityRows = [{...identity,serverUuid:'other'}]
            await expect(close()).rejects.toThrow('instance binding mismatch'); observer.identityRows = [identity]
            at = proxyTime; await expect(close()).rejects.toThrow('stale or divergent'); at = now
            drift = true; await expect(close()).rejects.toThrow('stale or divergent'); drift = false
            observer.sessionId = writer.sessionId; await expect(close()).rejects.toThrow('invalid final observation'); observer.sessionId = BigInt(2)
            writer.now = new Date(proxyTime.getTime() + 3_600_001)
            await expect(close()).rejects.toThrow('invalid final observation'); writer.now = now
            changeGeneration = true; await expect(close()).rejects.toThrow('state changed before close'); changeGeneration = false
            expect(await readLargeJournal(writer,plan.planSha256)).toMatchObject({state:'open',stateVersion:2,finalEvidence:null})
            writer.fault = 'lostAck'
            await expect(close()).rejects.toBeInstanceOf(JournalCommitUnknown)
            writer.fault = ''
            const snapshot = await readLargeJournal(writer, plan.planSha256)
            expect(snapshot).toMatchObject({state:'closed',stateVersion:3, nextOrdinal:null, finalEvidence:{proxyReadAtUtc:proxyTime.toISOString(),
                ghostStateSha256:state,ghostReadAtUtc:now.toISOString(),ghostFileSha256:hash(readFileSync(file,'utf8')), receiptSha256:hash(JSON.stringify(snapshot?.receipts))}})
            collect.mockClear(); await expect(close()).rejects.toThrow('inactive'); expect(collect).not.toHaveBeenCalled()
            const mutate = vi.fn(mark); await expect(applyLargeJournalPart(writer,plan,1,mutate)).rejects.toThrow('not open'); expect(mutate).not.toHaveBeenCalled()
            await expect(suspendLargeJournal(writer,plan,3)).rejects.toThrow('transition refused'); await expect(resumeLargeJournal(writer,plan,3)).rejects.toThrow('transition refused')
            writer.state.journal[1].committedAtUtc = new Date(0)
            await expect(readLargeJournal(writer,plan.planSha256)).rejects.toThrow('invalid closure evidence')
        } finally { await rm(dir,{recursive:true,force:true}) }
    })
    it.each(['lateInsert', 'sealReadback'] as const)('rolls back the entire seal on %s', async fault => {
        const db = new Model(); db.fault = fault
        await expect(persistLargePlan(db, fixture())).rejects.toThrow()
        expect(db.state.journal).toEqual([])
    })
    it('locks the exact scope, processes in order, and returns identical receipts without double-running', async () => {
        const db = new Model(), plan = fixture(), fn = vi.fn(mark)
        await persistLargePlan(db, plan)
        await expect(applyLargeJournalPart(db, plan, 2, fn)).rejects.toThrow('previous part')
        expect(fn).not.toHaveBeenCalled()
        const [first, duplicate] = await Promise.all([applyLargeJournalPart(db, plan, 1, fn), applyLargeJournalPart(db, plan, 1, fn)])
        expect(first.outcome).toBe('committed'); expect(duplicate).toEqual({ outcome: 'alreadyCommitted', receipt: first.receipt })
        expect(fn).toHaveBeenCalledTimes(1); expect(first.receipt).toMatchObject({ ordinal: 1, affectedRows: 2, partSha256: plan.parts[0].partSha256 })
        expect(db.state.present).toEqual(new Set(['B:b:b', unrelated]))
        const final = await applyLargeJournalPart(db, plan, 2, fn)
        expect(await readLargeJournal(db, plan.planSha256)).toEqual({ plan, nextOrdinal: null, receipts: [first.receipt, final.receipt], state:'open', stateVersion:0, finalEvidence:null })
        expect(db.state.present).toEqual(new Set([unrelated]))
        await expect(persistLargePlan(db, fixture('after-completion'))).rejects.toThrow('campaign_reserved')
    })
    it.each(['badCount', 'receiptWrite', 'receiptReadback', 'exception'] as const)('rolls back scoped mutations and receipt on %s', async fault => {
        const db = new Model(), plan = fixture(); await persistLargePlan(db, plan)
        const before = structuredClone(db.state)
        if (fault === 'receiptWrite' || fault === 'receiptReadback') db.fault = fault
        await expect(applyLargeJournalPart(db, plan, 1, async (tx, part) => {
            const actual = tx.mark(part)
            if (fault === 'exception') throw Error('adapter failed')
            return fault === 'badCount' ? actual - 1 : actual
        })).rejects.toThrow()
        expect(db.state).toEqual(before)
    })
    it.each(['bodyJson', 'entrySha256', 'rowCount', 'binding', 'missing', 'invalidPlan'] as const)('refuses %s drift before mutation', async field => {
        const db = new Model(), plan = fixture(), fn = vi.fn(mark); await persistLargePlan(db, plan)
        if (field === 'binding') db.state.journal[0].batchId += 'other'
        else if (field === 'missing') db.state.journal.splice(1, 1)
        else if (field === 'invalidPlan') plan.parts[0].rowCount++
        else if (field === 'rowCount') db.state.journal[1].rowCount++
        else db.state.journal[1][field] += '!'
        await expect(applyLargeJournalPart(db, plan, 1, fn)).rejects.toThrow(); expect(fn).not.toHaveBeenCalled()
    })
    it('does not retry lost commit acknowledgement; independent read reconciles the exact receipt', async () => {
        const db = new Model(), plan = fixture(), fn = vi.fn(mark); await persistLargePlan(db, plan)
        db.fault = 'lostAck'
        const result = applyLargeJournalPart(db, plan, 1, fn)
        await expect(result).rejects.toBeInstanceOf(JournalCommitUnknown)
        await expect(result).rejects.toMatchObject({ planSha256: plan.planSha256, ordinal: 1 })
        await expect(result).rejects.not.toHaveProperty('cause'); await expect(result).rejects.not.toHaveProperty('meta')
        db.fault = ''; expect(fn).toHaveBeenCalledTimes(1)
        expect(await readLargeJournal(db, plan.planSha256)).toMatchObject({ nextOrdinal: 2, receipts: [{ ordinal: 1, affectedRows: 2 }] })
        expect(db.state.present).toEqual(new Set(['B:b:b', unrelated]))
    })
    it('refuses a provider replay after the first callback rolled back', async () => {
        const model = new Model(), plan = fixture(); await persistLargePlan(model, plan)
        const before = structuredClone(model.state)
        const retrying: JournalDatabase<FakeTx> = {
            async $transaction(fn, options) {
                try { return await model.$transaction(fn, options) } catch { return model.$transaction(fn, options) }
            }
        }
        const mutate = vi.fn(async () => { throw privateDriverError() })
        await expect(applyLargeJournalPart(retrying, plan, 1, mutate)).rejects.toThrow('transaction replay refused')
        expect(mutate).toHaveBeenCalledTimes(1); expect(model.state).toEqual(before)
        expect(model.transactions.at(-1)?.sql).toEqual([])
    })
    it('rejects inconsistent receipt history during readback', async () => {
        const db = new Model(), plan = fixture(); await persistLargePlan(db, plan)
        Object.assign(db.state.journal[2], { status: 'committed', affectedRows: 1, committedAtUtc: created })
        await expect(readLargeJournal(db, plan.planSha256)).rejects.toThrow('non-prefix receipt')
        const fn = vi.fn(mark)
        await expect(applyLargeJournalPart(db, plan, 1, fn)).rejects.toThrow('invalid receipt prefix')
        expect(fn).not.toHaveBeenCalled()
    })
})