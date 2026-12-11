import { createRequire } from 'node:module';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

function fixPgCjsDependencies() {
  return {
    name: 'fix-pg-cjs-dependencies',
    enforce: 'pre' as const,
    resolveId(source: string, importer?: string) {
      if (importer === undefined) return undefined;
      if (source === 'pg-protocol') {
        return createRequire(importer).resolve('pg-protocol/dist/index.js');
      }
      if (source === 'pg-pool') {
        return createRequire(importer).resolve(source);
      }
      return undefined;
    },
  };
}

export default defineConfig({
  plugins: [
    fixPgCjsDependencies(),
    cloudflareTest({ wrangler: { configPath: './wrangler.test.jsonc' } }),
  ],
  test: {
    include: ['test/worker/**/*.test.ts'],
    testTimeout: 20_000,
  },
});
