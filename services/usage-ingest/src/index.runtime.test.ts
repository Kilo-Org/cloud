import { createTestHarness } from 'wrangler';
import { expect, it } from 'vitest';
import {
  localWriterUrl,
  withLocalUsageRuntime,
  type LocalUsageRuntime,
} from './local-runtime.test-fixture';
import { STS_STAND_IN_TOKEN, stsStandIn } from './sts-stand-in.test-fixture';
import { usage } from './usage.test-fixture';

it('starts the production Worker in workerd with strict STS publish admission', async () => {
  const server = createTestHarness({
    workers: [
      {
        configPath: new URL('../wrangler.jsonc', import.meta.url),
        secrets: { USAGE_INGEST_PUBLISH_SECRET: 'synthetic-local-secret' },
      },
      stsStandIn(),
    ],
  });
  try {
    const { url } = await server.listen();
    const response = await fetch(new URL('/usage', url));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
    expect((await fetch(new URL('/usage', url), { method: 'POST' })).status).toBe(401);
    // The configured legacy secret is not admitted in production: only an STS token is.
    const legacySecret = await fetch(new URL('/usage', url), {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic-local-secret' },
    });
    expect(legacySecret.status).toBe(401);
    const metadata = await fetch(new URL('/.well-known/oauth-protected-resource', url));
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toEqual({
      resource: 'https://usage-ingest.engineering-e11.workers.dev',
      resource_name: 'Kilo usage ingest',
      authorization_servers: ['https://sts.kilo-sts.dev'],
      scopes_supported: ['usage-ingest:usage.publish'],
      bearer_methods_supported: ['header'],
    });
  } finally {
    await server.close();
  }
}, 20_000);

it.each([
  { missing: 'url', reason: 'missing_config' },
  { missing: 'sts', reason: 'writer_token_unavailable' },
] as const)(
  'retries valid and invalid messages in workerd with missing writer $missing',
  async ({ missing, reason }) => {
    const run = async ({ entrypoint, logs }: LocalUsageRuntime) => {
      const result = await entrypoint.queue(
        'local-usage',
        [usage, null].map((body, index) => ({
          id: `queue-${index}`,
          timestamp: new Date(),
          attempts: 1,
          body,
        }))
      );
      expect(result.outcome).toBe('ok');
      expect(result.ackAll).toBe(false);
      expect(result.explicitAcks).toEqual([]);
      expect(result.retryMessages.map(message => message.msgId).toSorted()).toEqual([
        'queue-0',
        'queue-1',
      ]);
      const serialized = JSON.stringify(logs);
      expect(serialized).toContain(reason);
      expect(serialized).toContain('invalid_event');
      expect(serialized).not.toContain('usage_ingest_receipt');
      expect(serialized).not.toContain(STS_STAND_IN_TOKEN);
      expect(serialized).not.toContain(usage.metadata.http_user_agent);
    };
    await withLocalUsageRuntime({
      name: `usage-missing-${missing}`,
      stsName: missing === 'url' ? `usage-missing-${missing}-sts` : null,
      vars: {
        USAGE_WRITER_URL: missing === 'url' ? undefined : localWriterUrl(1),
      },
      run,
    });
  },
  20_000
);
