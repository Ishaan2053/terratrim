import { defineConfig } from 'vitest/config';

/** Tests that change nothing that belongs to the whole process, so they can share a worker and the modules it has loaded. */
const shared = ['analysis', 'changes', 'hcl', 'persistence', 'sim', 'text'].map(
  (folder) => `test/${folder}/**/*.test.ts`,
);

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'shared', include: shared, isolate: false } },
      { test: { name: 'isolated', include: ['test/**/*.test.ts'], exclude: shared } },
    ],
  },
});
