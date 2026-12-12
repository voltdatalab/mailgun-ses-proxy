export const baseTransactionMs = 30_000
export const socketTimeoutMs = 45_000
export const workerBudgetMs = 50 * 60_000
// A combined night reserves the final 15 minutes from the small writer. Both
// reconciliation and controller reporting/cleanup must fit inside the pilot slice.
export const pilotReconcileMs = 30_000, pilotControllerTailMs = 30_000
export const pilotNightBudgetMs = 15 * 60_000
export const smallPilotNightBudgetMs = workerBudgetMs - pilotNightBudgetMs
export const pilotUsefulMs = pilotNightBudgetMs - pilotReconcileMs - pilotControllerTailMs

// Admission policy, not a MySQL throughput prediction. Never turn a failure after
// DML into a skip. Larger scopes need a separately reviewed plan, not a longer lock.
export function campaignFits({ batches, messages, errors, notifications }) {
    return [batches, messages, errors, notifications].every(n => Number.isSafeInteger(n) && n >= 0) &&
        batches >= 1 && batches <= 4 && messages + errors + notifications <= 10_000
}
export function writerTimeoutMs({ batches, messages, errors, notifications }, apply) {
    return apply && (batches > 1 || messages + errors + notifications > 2000) ? 45_000 : baseTransactionMs
}
export function childTimeoutMs(counts, apply) {
    // Two aligned transactions + acquisition/startup/receipt. Keep simulate's existing envelope.
    return 2 * writerTimeoutMs(counts, apply) + 30_000
}
