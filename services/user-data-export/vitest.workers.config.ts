import { cloudflareTest } from '@cloudflare/vitest-plugin';
// A relative source import keeps Vite from externalizing the workspace package, which Node's
// type-stripping loader cannot resolve without explicit extensions.
import { mintBrokerCallerProof } from '../../packages/sts-contracts/src/broker-auth';
import { defineConfig } from 'vitest/config';
import { testSts } from './src/sts-test-fixture';
import { workerTestSecrets } from './test/sts-fixture';

export default defineConfig(async () => {
  const proof = await mintBrokerCallerProof(
    'synthetic-user-data-export-test-broker-key',
    'getBundle',
    'production',
    'user-data-export'
  );
  const bundle = await testSts(workerTestSecrets).getBundle({}, proof);
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.test.jsonc' },
        remoteBindings: false,
        miniflare: {
          serviceBindings: { STS: { name: 'sts-test', entrypoint: 'SecretsBroker' } },
          workers: [
            {
              name: 'sts-test',
              modules: true,
              script: `
                import { WorkerEntrypoint } from 'cloudflare:workers';
                export class SecretsBroker extends WorkerEntrypoint {
                  getBundle() { return ${JSON.stringify(bundle)}; }
                }
              `,
            },
          ],
        },
      }),
    ],
    test: {
      include: ['test/**/*.test.ts'],
      exclude: ['test/postgres/**/*.test.ts'],
      testTimeout: 15_000,
    },
  };
});
