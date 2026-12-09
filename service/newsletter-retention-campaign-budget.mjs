export const baseTransactionMs = 30_000

// Scheduling policy, not a throughput estimate. Use only validated manifest counts.
// Each parent incurs a separate checked delete sequence; child volume also costs time.
export function writerTimeoutMs({ batches, messages, errors, notifications }, apply) {
    if (!apply) return baseTransactionMs
    const rowBands = Math.ceil((messages + errors + notifications) / 2000)
    return baseTransactionMs * Math.min(4, Math.max(1, batches, rowBands))
}