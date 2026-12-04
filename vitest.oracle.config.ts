import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['oracles/**/*.oracle.test.ts'],
    testTimeout: 120_000,
  },
});
