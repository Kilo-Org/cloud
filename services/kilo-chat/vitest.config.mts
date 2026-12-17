import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { testStsWorker } from '../sts/test/worker-bundle-fixture';

const sts = testStsWorker('kilo-chat', {
  R2_ACCESS_KEY_ID: 'AKIA-TEST',
  R2_SECRET_ACCESS_KEY: 'SECRET-TEST',
});

// Self-referencing symbol: miniflare resolves this to the current (runner) worker,
// letting the destroy-sandbox test call the RPC method on our own entrypoint.
const kCurrentWorker = Symbol.for('miniflare.kCurrentWorker');

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc', environment: 'local' },
      remoteBindings: false,
      miniflare: {
        bindings: {
          KILO_CHAT_LOCAL_SECRET_BINDINGS: 'false',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        },
        // Point the KILOCLAW service binding at the stub worker below.
        // It must be a named worker reference (not a plain Response function)
        // because the queue handler calls KILOCLAW.deliverChatWebhook() via
        // RPC, which requires a WorkerEntrypoint — plain HTTP stubs don't
        // support RPC and cause intermittent workerd "Failed to get handler
        // to worker" errors.
        serviceBindings: {
          ...sts.serviceBindings,
          KILOCLAW: 'kiloclaw-stub',
          EVENT_SERVICE: 'event-service-stub',
          NOTIFICATIONS: 'notifications-stub',
          KILO_CHAT_SELF: kCurrentWorker,
        },
        workers: [
          ...sts.workers,
          {
            name: 'kiloclaw-stub',
            modules: true,
            script: `
              import { WorkerEntrypoint } from 'cloudflare:workers';
              // Recorded calls are kept in module scope so both the stub and
              // tests (via service-binding RPC) see the same array.
              const recorded = [];
              export default class KiloclawStub extends WorkerEntrypoint {
                async deliverChatWebhook(payload) {
                  recorded.push(payload);
                }
                async __recordedWebhookCalls() {
                  return recorded.slice();
                }
                async __clearWebhookCalls() {
                  recorded.length = 0;
                }
              }
            `,
          },
          {
            name: 'event-service-stub',
            modules: true,
            script: `
              import { WorkerEntrypoint } from 'cloudflare:workers';
              export default class EventServiceStub extends WorkerEntrypoint {
                async fetch(request) {
                  return new Response('ok');
                }
                async pushEvent(userId, context, event, payload) {
                  return false;
                }
              }
            `,
          },
          {
            name: 'notifications-stub',
            modules: true,
            script: `
              import { WorkerEntrypoint } from 'cloudflare:workers';
              const bucketsByUser = new Map();
              const bucketKey = ({ userId, badgeBucket }) => \`\${userId}:\${badgeBucket}\`;
              const listForUser = userId =>
                Array.from(bucketsByUser.entries())
                  .filter(([key, badgeCount]) => key.startsWith(\`\${userId}:\`) && badgeCount > 0)
                  .map(([key, badgeCount]) => ({
                    badgeBucket: key.slice(userId.length + 1),
                    badgeCount,
                  }));
              export default class NotificationsStub extends WorkerEntrypoint {
                async fetch(request) {
                  return new Response('ok');
                }
                async clearBadgeBucketForUser(input) {
                  const key = bucketKey(input);
                  bucketsByUser.delete(key);
                  const badgeCount = listForUser(input.userId).reduce(
                    (total, bucket) => total + bucket.badgeCount,
                    0
                  );
                  return { badgeCount };
                }
                async __incrementBadgeBucket(input) {
                  const key = bucketKey(input);
                  bucketsByUser.set(key, (bucketsByUser.get(key) ?? 0) + input.delta);
                }
                async __listNonZeroBuckets(userId) {
                  return listForUser(userId);
                }
              }
            `,
          },
        ],
      },
    }),
  ],
  test: {
    setupFiles: ['./src/__tests__/setup.ts'],
  },
});
