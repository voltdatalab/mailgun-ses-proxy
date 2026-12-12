// Only failed comparisons against the verified seal carry this marker. SQL,
// schema, connection, timeout and journal failures are not evidence of drift.
export class SealedResidualDrift extends Error {
    constructor() { super('large campaign residual rejected') }
}
export function sealedMatch(ok: unknown): asserts ok {
    if (!ok) throw new SealedResidualDrift()
}
