export const baseTransactionMs = 30_000
export const socketTimeoutMs = 45_000
export const workerBudgetMs = 50 * 60_000
// At most 15 minutes including a best-effort stop/reconciliation tail. The
// tail cannot authorize another part, a close, or a successful late receipt.
export const pilotReconcileMs = 30_000
export const pilotUsefulMs = 15 * 60_000 - pilotReconcileMs
export const pilotControllerTailMs = 30_000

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
