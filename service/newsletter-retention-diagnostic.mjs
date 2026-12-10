// Only these campaign states can cross the child-process error boundary. In
// particular, a pre-DML skip may never carry a post-DML diagnostic.
const preflightStates = ['preflight_failed', 'preflight_failed: Ghost parity', 'preflight_failed: database identity or schema',
    'preflight_failed: scope, count, age or correlation', 'campaign_budget_exceeded']
const skipStates = new Set([...preflightStates, 'campaign_reserved'])
export const isCampaignRefusal = state => skipStates.has(state)
const statePhases = new Map([
    ...preflightStates.map(s => [s, ['preflight']]),
    ['campaign_reserved', ['preflight', 'reservation']], ['reservation_read_failed', ['preflight']], ['reservation_write_failed', ['reservation']],
    ['delete_failed', ['delete', 'postcondition', 'requireAbsent']], ['commit_unknown', ['commit']],
    ['committed_readback_failed', ['readback']],
])
const maxParents = 20_000, maxElapsedMs = 3_000_000 // executor's count cap; 50-minute worker horizon
const integer = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max
const object = value => value !== null && typeof value === 'object'
const own = (value, key) => Object.getOwnPropertyDescriptor(value, key)?.value
const exact = (value, keys) => object(value) && !Array.isArray(value) && Reflect.ownKeys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k))

// mariadb 3.5.4 socketTimeoutReached() produces ER_SOCKET_TIMEOUT (45026).
// @prisma/adapter-mariadb also exposes the errno as a string in originalCode.
const codes = new Map([
    ['P2028', 'P2028'], [1205, '1205'], ['1205', '1205'], [1213, '1213'], ['1213', '1213'],
    [45026, 'ER_SOCKET_TIMEOUT'], ['45026', 'ER_SOCKET_TIMEOUT'], ['ER_SOCKET_TIMEOUT', 'ER_SOCKET_TIMEOUT'],
])
const wireCodes = new Set([...codes.values(), 'UNKNOWN'])
// A pre-DML refusal can authorize continuing the batch. Do not project away a
// secondary failure (e.g. lockReleaseFailed, a cause, or partial-commit counts).
const refusalKeys = new Set([...Reflect.ownKeys(new Error('')), 'diagnostic'])
export function campaignDriverCode(caught) {
    // Never stringify the exception, invoke getters, or search text/SQL. Follow
    // only known Prisma/adapter wrapper slots, with a work bound for bad input.
    try {
        const todo = [caught], seen = new Set()
        for (let i = 0; i < todo.length && i < 16; ++i) {
            const err = todo[i]
            if (!object(err) || seen.has(err)) continue
            seen.add(err)
            for (const key of ['code', 'errno', 'originalCode']) {
                const code = codes.get(own(err, key))
                if (code) return code
            }
            for (const key of ['meta', 'driverAdapterError', 'cause']) {
                const nested = own(err, key)
                if (object(nested)) todo.push(nested)
            }
        }
    } catch { /* malformed or revoked proxy */ }
    return 'UNKNOWN'
}
function projectDiagnostic(state, value, parentLimit) {
    if (!exact(value, ['phase', 'parent', 'elapsedMs', 'code'])) return null
    const phase = own(value, 'phase'), parent = own(value, 'parent'), elapsedMs = own(value, 'elapsedMs'), code = own(value, 'code')
    if (!statePhases.get(state)?.includes(phase) || !integer(parentLimit, maxParents) || !integer(parent, parentLimit) ||
        (parent > 0) !== (phase === 'delete' || phase === 'postcondition') || !integer(elapsedMs, maxElapsedMs) || !wireCodes.has(code)) return null
    // A verified duplicate/read of an existing claim carries no timeout/deadlock code.
    if (state === 'campaign_reserved' && code !== 'UNKNOWN') return null
    return {phase, parent, elapsedMs, code}
}

// Fresh errors only: no cause, raw driver fields, message text, IDs or SQL.
export function diagnosticError(state, phase, parent, elapsedMs, caught) {
    const ms = Number.isFinite(elapsedMs) ? Math.floor(elapsedMs) : NaN
    const diagnostic = projectDiagnostic(state, {phase, parent, elapsedMs: ms, code: campaignDriverCode(caught)}, maxParents)
    return diagnostic ? Object.assign(new Error(state), {diagnostic}) : new Error('execution_failed')
}

// A state alone can retain a historical halt, but cannot prove a skip.
export function campaignErrorFrom(record, parentLimit = maxParents) {
    try {
        if (!object(record)) return null
        const state = own(record, 'state')
        if (!statePhases.has(state)) return null
        if (exact(record, ['state'])) return skipStates.has(state) ? null : new Error(state)
        if (!exact(record, ['state', 'diagnostic'])) return null
        const diagnostic = projectDiagnostic(state, own(record, 'diagnostic'), parentLimit)
        return diagnostic ? Object.assign(new Error(state), {diagnostic}) : null
    } catch { return null }
}

// Safely rebuild what the CLI may serialize and the batch may retain, even if
// a callback throws a non-driver object with extra fields or accessors.
/** @param {unknown} error @param {number} [parentLimit] @param {boolean} [apply] Required to authorize a skip. */
export function campaignFailure(error, parentLimit = maxParents, apply) {
    try {
        if (!(error instanceof Error)) return null
        const state = own(error, 'message')
        if (!statePhases.has(state)) return null
        const refusal = skipStates.has(state)
        if (refusal && (Object.getPrototypeOf(error) !== Error.prototype || !Object.hasOwn(error, 'diagnostic') ||
            !Reflect.ownKeys(error).every(key => refusalKeys.has(key)))) return null
        if (!('diagnostic' in error)) return {state}
        const diagnostic = projectDiagnostic(state, own(error, 'diagnostic'), parentLimit)
        if (!diagnostic) return null
        if (refusal && (typeof apply !== 'boolean' || (state === 'campaign_budget_exceeded' && !apply) ||
            diagnostic.phase !== (state === 'campaign_reserved' && apply ? 'reservation' : 'preflight'))) return null
        return {state, diagnostic}
    } catch { return null }
}
