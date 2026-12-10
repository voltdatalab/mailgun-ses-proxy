import assert from 'node:assert/strict'
import { test } from 'vitest'
import { campaignErrorFrom, campaignFailure, diagnosticError } from '../../service/newsletter-retention-diagnostic.mjs'

const privateText = 'SELECT private@example.invalid FROM secret_table'
const diag = (caught, phase = 'delete', parent = 2) => diagnosticError('delete_failed', phase, parent, 12.75, caught)
const shape = code => ({phase:'delete', parent:2, elapsedMs:12, code})

test('Prisma/MariaDB codes survive only as exact constants (direct or wrapped)', () => {
    for (const [caught, code] of [
        [{code:'P2028'}, 'P2028'], [{errno:1205}, '1205'], [{errno:1213}, '1213'],
        [{code:'P2010', meta:{driverAdapterError:{cause:{originalCode:'45026'}}}}, 'ER_SOCKET_TIMEOUT'],
        [{cause:{errno:45026}}, 'ER_SOCKET_TIMEOUT'], [{meta:{code:'1205'}}, '1205'],
        [{cause:{originalCode:'1213'}}, '1213'], [{code:'ER_SOCKET_TIMEOUT'}, 'ER_SOCKET_TIMEOUT'],
        [{code:'ETIMEDOUT', message:'ER_SOCKET_TIMEOUT'}, 'UNKNOWN'], [{errno:45012}, 'UNKNOWN'],
        [{message:'P2028 1213 1205'}, 'UNKNOWN'], [{code:`P2028 ${privateText}`}, 'UNKNOWN'],
        [{code:{toString:() => 'P2028'}}, 'UNKNOWN'],
    ]) {
        const err = diag(Object.assign(new Error(privateText), {sql:privateText}, caught))
        assert.deepEqual(err.diagnostic, shape(code)); assert.equal(err.cause, undefined)
        const record = campaignFailure(err); assert.deepEqual(record, {state:'delete_failed', diagnostic:shape(code)})
        assert.deepEqual(campaignFailure(campaignErrorFrom(JSON.parse(JSON.stringify(record)), 2), 2), record)
        assert.doesNotMatch(JSON.stringify(record), /secret_table/)
    }
})

test('installed MariaDB idle timeout callback produces a classified fatal error, without a socket',async () => {
    const {default:Connection} = await import(new URL('lib/connection.js', import.meta.resolve('mariadb')))
    let error
    Connection.prototype.socketTimeoutReached.call({opts:{logger:{}}, info:{threadId:98765432}, fatalError:e => { error = e }})
    assert.equal(error.fatal,true); assert.equal(error.errno,45026); assert.equal(error.code,'ER_SOCKET_TIMEOUT')
    assert.deepEqual(campaignFailure(diag(error)).diagnostic,shape('ER_SOCKET_TIMEOUT'))
})

test('classification neither follows arbitrary data nor invokes getters; cyclic/hostile wrappers fail closed', () => {
    let accessed = false
    const bad = {get code() { accessed = true; throw Error(privateText) }, context:{code:'P2028'}}
    bad.cause = bad
    const revoked = Proxy.revocable({}, {}); revoked.revoke()
    for (const value of [bad, revoked.proxy, null, privateText, Object.create({code:'P2028'}), {errno:' 1213'}]) {
        assert.deepEqual(diag(value).diagnostic,shape('UNKNOWN'))
    }
    assert.equal(accessed,false)
})

test('state and diagnostic are validated together at both boundaries; state-only halts survive but state-only skips do not', () => {
    for (const [state, phase, parent] of [['delete_failed','postcondition',1], ['delete_failed','requireAbsent',0],
        ['commit_unknown','commit',0], ['committed_readback_failed','readback',0], ['preflight_failed','preflight',0],
        ['campaign_budget_exceeded','preflight',0]]) {
        const record = {state, diagnostic:{phase, parent, elapsedMs:0, code:'UNKNOWN'}}
        assert.deepEqual(campaignFailure(campaignErrorFrom(record), 2, true),record)
        if (phase === 'preflight') assert.equal(campaignErrorFrom({state}),null)
        else assert.deepEqual(campaignFailure(campaignErrorFrom({state})),{state})
    }
    for (const diagnostic of [null, {}, {...shape('UNKNOWN'),parent:20_001}, {...shape('UNKNOWN'),parent:-1},
        {...shape('UNKNOWN'),parent:1.5}, {...shape('UNKNOWN'),elapsedMs:3_000_001}, {...shape('UNKNOWN'),elapsedMs:NaN},
        {...shape('UNKNOWN'),elapsedMs:'10'}, {...shape('UNKNOWN'),phase:privateText}, shape(privateText),
        {...shape('UNKNOWN'),sql:privateText}, {...shape('UNKNOWN'),[Symbol('extra')]:privateText},
        {...shape('UNKNOWN'),get code() { throw Error(privateText) }}]) {
        assert.equal(campaignErrorFrom({state:'delete_failed',diagnostic}),null)
        assert.equal(campaignFailure(Object.assign(Error('delete_failed'),{diagnostic})),null)
    }
    assert.equal(campaignFailure(diag({code:'P2028'}),1),null)
    assert.equal(campaignFailure(diagnosticError(privateText,'delete',1,12,{})),null)
    assert.equal(campaignErrorFrom({state:'preflight_failed',diagnostic:shape('P2028')}),null)
    assert.equal(campaignErrorFrom({state:'preflight_failed',extra:privateText}),null)
})
