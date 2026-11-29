import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { createTestHarness } from 'wrangler';
import { expect, it, vi } from 'vitest';
import { STS_STAND_IN_TOKEN, stsStandIn, stsStandInToken } from './sts-stand-in.test-fixture';
import { toUsageRecordWireBody } from '@kilocode/usage-contracts';
import { usage } from './usage.test-fixture';

// Both deployed configurations send only the token their STS binding issued. An explicit
// legacy override still sends only the secret.
const stsCredential = {
  secret: undefined,
  authorization: `Bearer ${stsStandInToken('web', 'web:usage.record')}`,
};

it.each([
  { mode: 'production', env: undefined, credential: stsCredential },
  { mode: 'staging', env: 'staging', credential: stsCredential },
  {
    mode: 'production with legacy override',
    env: undefined,
    writerAuth: 'legacy',
    credential: { secret: 'local-writer', authorization: undefined },
  },
])(
  'processes the $mode entry through Queues and the real HTTP writer client',
  async ({ env, writerAuth, credential }) => {
    const calls: {
      path: string | undefined;
      body: unknown;
      secret: string | string[] | undefined;
      authorization: string | undefined;
      bypass: string | string[] | undefined;
      source: string | string[] | undefined;
    }[] = [];
    const release = Promise.withResolvers<void>();
    const writer = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      calls.push({
        path: request.url,
        body: JSON.parse(body),
        secret: request.headers['x-internal-api-key'],
        authorization: request.headers.authorization,
        bypass: request.headers['x-vercel-protection-bypass'],
        source: request.headers['x-usage-write-source'],
      });
      await release.promise;
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          status: calls.length === 1 ? 'recorded' : 'duplicate',
          result: {
            usageId: usage.core.id,
            createdAt: usage.core.created_at,
            newMicrodollarsUsed: calls.length === 1 ? usage.core.cost : null,
          },
        })
      );
    });
    let harness: ReturnType<typeof createTestHarness> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        writer.once('error', reject);
        writer.listen(0, '127.0.0.1', resolve);
      });
      const address = writer.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing loopback writer address');
      const server = createTestHarness({
        workers: [
          {
            configPath: new URL('../wrangler.jsonc', import.meta.url),
            env,
            vars: {
              USAGE_WRITER_URL: `http://127.0.0.1:${address.port}/api/internal/usage/record`,
              ...(writerAuth === undefined ? {} : { USAGE_WRITER_AUTH: writerAuth }),
            },
            secrets: {
              USAGE_INGEST_PUBLISH_SECRET: 'local-publisher',
              USAGE_WRITER_SECRET: 'local-writer',
              USAGE_WRITER_PROTECTION_BYPASS: 'local-bypass',
            },
          },
          stsStandIn(env),
        ],
      });
      harness = server;
      const { url } = await server.listen();
      const event = {
        ...usage,
        bouncer_usage_event: { request_id: 'local-request', payload: { spend: 1234 } },
      };
      const publish = () =>
        fetch(new URL('/usage', url), {
          method: 'POST',
          headers: { Authorization: 'Bearer local-publisher' },
          body: JSON.stringify(event),
        });
      expect((await publish()).status).toBe(202);
      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 10_000 });
      // The writer has received the event, but has not yet acknowledged it.
      expect(
        server.getLogs().filter(log => log.message.includes('usage_ingest_processing'))
      ).toEqual([]);
      await setTimeout(100);
      release.resolve();
      const processingLogs = () =>
        server
          .getLogs()
          .filter(log => log.message.includes('usage_ingest_processing'))
          .map(log => JSON.parse(log.message));
      await vi.waitFor(
        () => expect(processingLogs().map(log => log.outcome)).toEqual(['recorded']),
        { timeout: 10_000 }
      );
      expect((await publish()).status).toBe(202);
      await vi.waitFor(
        () => expect(processingLogs().map(log => log.outcome)).toEqual(['recorded', 'duplicate']),
        { timeout: 10_000 }
      );
      expect(calls).toEqual(
        Array.from({ length: 2 }, () => ({
          path: '/api/internal/usage/record',
          body: toUsageRecordWireBody(event),
          ...credential,
          bypass: 'local-bypass',
          source: 'queue',
        }))
      );
      expect(
        processingLogs().every(log => log.usage_id === usage.core.id && log.delivery_attempts === 1)
      ).toBe(true);
      for (const log of processingLogs()) {
        expect(log).toMatchObject({
          level: 'info',
          queue_action: 'ack',
          queue_message_id: expect.any(String),
          writer_duration_ms: expect.any(Number),
          queue_wait_ms: expect.any(Number),
          event_age_ms: expect.any(Number),
        });
        expect(log.writer_duration_ms).toBeGreaterThanOrEqual(0);
        expect(log.queue_wait_ms).toBeGreaterThanOrEqual(0);
        expect(log.event_age_ms).toBeGreaterThanOrEqual(0);
      }
      expect(processingLogs()[0].writer_duration_ms).toBeGreaterThanOrEqual(100);
      for (const sensitive of [
        'local-publisher',
        'local-writer',
        'local-bypass',
        STS_STAND_IN_TOKEN,
        usage.metadata.http_user_agent,
      ])
        expect(JSON.stringify(server.getLogs())).not.toContain(sensitive);
    } finally {
      release.resolve();
      try {
        await harness?.close();
      } finally {
        writer.closeAllConnections();
        if (writer.listening) {
          await new Promise<void>((resolve, reject) =>
            writer.close(error => (error ? reject(error) : resolve()))
          );
        }
      }
    }
  },
  25_000
);
