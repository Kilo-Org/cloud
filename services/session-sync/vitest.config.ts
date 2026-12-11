import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { URL } from 'node:url';

import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { parse } from 'jsonc-parser';
import { configDefaults, defineConfig } from 'vitest/config';
import { z } from 'zod';
import { testStsWorker } from '../sts/test/worker-bundle-fixture';
import { sessionSyncClientFixture } from './test/internal-client-fixture';
import { sessionSyncTestSecrets } from './test/sts-secrets';

const { vars: bindings } = z
  .object({ vars: z.record(z.string(), z.string()) })
  .parse(parse(readFileSync(new URL('./wrangler.test.jsonc', import.meta.url), 'utf8')));

const stsWorker = testStsWorker('session-sync', sessionSyncTestSecrets);
const clientFixture = sessionSyncClientFixture();

/**
 * Load the CommonJS builds of `pg-protocol` and `pg-pool`. Their ESM entry
 * points are `.js` files in packages without `"type": "module"`, which the
 * Workers pool parses as CommonJS.
 */
function fixPgCjsDependencies() {
  return {
    name: 'fix-pg-cjs-dependencies',
    enforce: 'pre' as const,
    resolveId(source: string, importer?: string) {
      if (importer === undefined) return undefined;
      if (source === 'pg-protocol') {
        return createRequire(importer).resolve('pg-protocol/dist/index.js');
      }
      if (source === 'pg-pool') return createRequire(importer).resolve(source);
      return undefined;
    },
  };
}

// Every suite runs in the Workers runtime against real Durable Object and R2 bindings.
export default defineConfig({
  plugins: [
    fixPgCjsDependencies(),
    cloudflareTest({
      wrangler: { configPath: './wrangler.test.jsonc' },
      remoteBindings: false,
      miniflare: {
        bindings,
        serviceBindings: { ...stsWorker.serviceBindings, ...clientFixture.serviceBindings },
        workers: [...stsWorker.workers, ...clientFixture.workers],
      },
    }),
  ],
  test: {
    globals: true,
    setupFiles: ['./test/local-policy-fixture.ts'],
    env: { SESSION_SYNC_MEASURE_URL: process.env.SESSION_SYNC_MEASURE_URL ?? '' },
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    exclude: [...configDefaults.exclude, 'test/postgres/**'],
  },
});
