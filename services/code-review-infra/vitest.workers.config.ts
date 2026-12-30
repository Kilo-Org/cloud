import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { testStsWorker } from '../sts/test/worker-bundle-fixture';

const INTERNAL_API_SECRET = 'test-internal-secret';
const CALLBACK_TOKEN_SECRET = 'test-callback-token-secret';
const stsWorker = testStsWorker(
  'kilo-code-review-worker',
  {
    CODE_REVIEW_CALLBACK_TOKEN_SECRET: CALLBACK_TOKEN_SECRET,
    INTERNAL_API_SECRET,
  },
  'fixture-status-token'
);

export default defineConfig({
  plugins: [
    cloudflareTest({
      // Reuse the production Worker topology; only synthetic test vars and the STS stub differ
      // from what `wrangler.jsonc` deploys.
      wrangler: {
        configPath: './wrangler.jsonc',
      },
      remoteBindings: false,
      miniflare: {
        bindings: {
          ENVIRONMENT: 'development',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          INTERNAL_API_SECRET,
          CALLBACK_TOKEN_SECRET,
          CLOUD_AGENT_NEXT_URL: 'https://cloud-agent-next.example.test',
          // Development derives its issuer from the shared STS contracts (STS_ISSUERS).
          STS_ENVIRONMENT: 'development',
        },
        ...stsWorker,
      },
    }),
  ],
  test: {
    testTimeout: 15_000,
    name: 'integration',
    globals: true,
    include: ['test/integration/**/*.test.ts'],
  },
});
