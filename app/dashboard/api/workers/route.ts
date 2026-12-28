import { getSessionFromCookies } from "@/lib/dashboard/auth"
import { getWorkerStatuses } from "@/lib/core/worker-registry"

/**
 * Returns the live status of all registered SQS background workers.
 * Readable only within the same Node.js process as server.ts.
 *
 * @route GET /dashboard/api/workers
 */
export async function GET() {
    const session = await getSessionFromCookies()
    if (!session) {
        return Response.json({ error: "Unauthorized" }, { status: 401 })
    }

    const workers = getWorkerStatuses()
    const allAlive = workers.length > 0 && workers.every((w) => w.alive)
    return Response.json({ workers, allAlive })
}
