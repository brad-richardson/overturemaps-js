import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['tests/*.test.ts'] } },
      { test: { name: 'live', include: ['tests/live/*.test.ts'], testTimeout: 60_000 } },
    ],
  },
});
