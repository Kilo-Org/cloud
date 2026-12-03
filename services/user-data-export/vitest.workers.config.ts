import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';
import { testSts } from './src/sts-test-fixture';
import { workerTestSecrets } from './test/sts-fixture';

export default defineConfig(async () => {
  const bundle = await testSts(workerTestSecrets).getBundle({});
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
    test: { include: ['test/**/*.test.ts'], exclude: ['test/postgres/**/*.test.ts'] },
  };
});
