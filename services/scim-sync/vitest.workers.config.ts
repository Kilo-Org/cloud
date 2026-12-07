import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';
import { testStsWorker } from '../sts/test/worker-bundle-fixture';
import { scimTestClientId, scimTestSecrets } from './test/integration/secrets';

// Integration tests - run in the Workers runtime via Miniflare, so the Durable
// Object, its SQLite database and its alarms are the real ones.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: './wrangler.test.jsonc',
      },
      remoteBindings: false,
      miniflare: {
        ...testStsWorker('cloudflare-scim-sync', scimTestSecrets),
        // Outside production the legacy credential is a Secrets Store binding, not an STS name.
        bindings: {
          INTERNAL_API_SECRET: scimTestSecrets.INTERNAL_API_SECRET,
          // Production pins the public client ID in `vars`; the harness binds it the same way.
          WORKOS_CLIENT_ID: scimTestClientId,
        },
      },
    }),
  ],
  test: {
    name: 'integration',
    globals: true,
    include: ['test/integration/**/*.test.ts'],
    setupFiles: ['test/integration/setup.ts'],
  },
});
