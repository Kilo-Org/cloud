import { createTestHarness, unstable_readConfig, unstable_startWorker } from 'wrangler';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  STS_STAND_IN_BROKER_KEY,
  STS_STAND_IN_TOKEN,
  devOptions,
  startStsStandIn,
  stsService,
  stsStandIn,
} from './sts-stand-in.test-fixture';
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
    const directory = await mkdtemp(join(tmpdir(), 'usage-missing-config-'));
    const registry = join(directory, 'registry');
    const stsName = `usage-missing-${missing}-sts`;
    let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
    let sts: Awaited<ReturnType<typeof startStsStandIn>> | undefined;
    const logs: unknown[] = [];
    try {
      const service = unstable_readConfig({
        config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href),
      });
      const config = join(directory, 'wrangler.json');
      await writeFile(
        config,
        JSON.stringify({
          name: `usage-missing-${missing}`,
          main: fileURLToPath(new URL('./index.ts', import.meta.url).href),
          compatibility_date: service.compatibility_date,
          compatibility_flags: service.compatibility_flags,
          vars: {
            ...service.vars,
            // The loopback writer of the `sts` case is a local destination.
            STS_ENVIRONMENT: 'development',
            STS_BROKER_CALLER_HMAC_KEY: STS_STAND_IN_BROKER_KEY,
            USAGE_WRITER_URL:
              missing === 'url' ? undefined : 'http://127.0.0.1:1/api/internal/usage/record',
          },
          ...(missing === 'url' ? { services: [stsService(stsName)] } : {}),
        })
      );
      if (missing === 'url') sts = await startStsStandIn(stsName, registry);
      worker = await unstable_startWorker({
        config,
        dev: { ...devOptions(registry), structuredLogsHandler: (log: unknown) => logs.push(log) },
      });
      expect((await worker.fetch('http://usage-ingest.test/')).status).toBe(404);
      const runtime = worker.raw.runtimes.find(runtime => runtime.mf)?.mf;
      if (!runtime) throw new Error('Expected local workerd runtime');
      const entrypoint = await runtime.getWorker();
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
    } finally {
      try {
        await worker?.dispose();
      } finally {
        await sts?.dispose();
        await rm(directory, { recursive: true, force: true });
      }
    }
  },
  20_000
);
