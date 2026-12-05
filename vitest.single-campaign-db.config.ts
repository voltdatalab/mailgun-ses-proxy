import { defineConfig } from 'vitest/config'

// Explicit CI target; ordinary Vitest discovery does not match *.integration.ts.
export default defineConfig({
    test: {
        include: ['tests/integration/retention-single-campaign-db.integration.ts'],
        environment: 'node', setupFiles: [], fileParallelism: false,
        testTimeout: 30_000, hookTimeout: 15_000,
    },
})
