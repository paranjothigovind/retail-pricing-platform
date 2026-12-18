import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Integration suites share one Postgres when TEST_DATABASE_URL is set, so run files sequentially.
    fileParallelism: false,
  },
});
