import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { createTestHarness } from 'wrangler';
import { expect, it, vi } from 'vitest';
import { STS_STAND_IN_BROKER_KEY, stsStandIn, stsStandInToken } from './sts-stand-in.test-fixture';
import { usage } from './usage.test-fixture';

export type TaggedUsageRuntimeSpec = {
  label: string;
  slug: string;
  path: string;
  writerPath: string;
  kind: string;
  record: { id: string };
  oversizedBody: () => unknown;
  rejectedBodies: readonly unknown[];
  misroutedPaths: readonly string[];
  sensitiveValues: readonly (string | null | undefined)[];
};

export function describeTaggedUsageRuntime(spec: TaggedUsageRuntimeSpec): void {
  const { label, slug, path, writerPath, kind, record, sensitiveValues } = spec;
  const publishSecret = `local-${slug}-publisher`;

  it(`carries a ${label} record from ${path} through the queue and consumer to the ${label} writer and ACKs`, async () => {
    const calls: {
      path: string | undefined;
      body: unknown;
      source: unknown;
      authorization: string | undefined;
      legacy: unknown;
    }[] = [];
    const writer = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request as AsyncIterable<Uint8Array>) {
        body += Buffer.from(chunk).toString('utf8');
      }
      calls.push({
        path: request.url,
        body: JSON.parse(body) as Record<string, unknown>,
        source: request.headers['x-usage-write-source'],
        authorization: request.headers.authorization,
        legacy: request.headers['x-internal-api-key'],
      });
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ status: 'recorded', usageId: record.id }));
    });
    let harness: ReturnType<typeof createTestHarness> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        writer.once('error', reject);
        writer.listen(0, '127.0.0.1', resolve);
      });
      const address = writer.address();
      if (!address || typeof address === 'string') {
        throw new Error('Missing loopback writer address');
      }
      const server = createTestHarness({
        workers: [
          {
            configPath: new URL('../wrangler.jsonc', import.meta.url),
            vars: {
              USAGE_WRITER_URL: `http://127.0.0.1:${address.port}/api/internal/usage/record`,
              STS_ENVIRONMENT: 'development',
              STS_BROKER_CALLER_HMAC_KEY: STS_STAND_IN_BROKER_KEY,
            },
            secrets: { USAGE_INGEST_PUBLISH_SECRET: publishSecret },
          },
          stsStandIn(),
        ],
      });
      harness = server;
      const { url } = await server.listen();
      const publish = (targetPath: string, body: string, authorization?: string) =>
        fetch(new URL(targetPath, url), {
          method: 'POST',
          headers: authorization ? { Authorization: authorization } : undefined,
          body,
        });
      const serializedRecord = JSON.stringify(record);
      const authorized = `Bearer ${publishSecret}`;

      expect((await publish(path, serializedRecord)).status).toBe(401);
      expect((await publish(path, serializedRecord, 'Bearer wrong')).status).toBe(401);
      const oversized = JSON.stringify(spec.oversizedBody());
      expect((await publish(path, oversized, authorized)).status).toBe(413);
      for (const body of [usage, ...spec.rejectedBodies]) {
        expect((await publish(path, JSON.stringify(body), authorized)).status).toBe(400);
      }
      for (const misroutedPath of spec.misroutedPaths) {
        expect((await publish(misroutedPath, serializedRecord, authorized)).status).toBe(400);
      }

      expect((await publish(path, serializedRecord, authorized)).status).toBe(202);

      const outcomes = () =>
        (server.getLogs() as { message: string }[])
          .filter(log => log.message.includes('usage_ingest_processing'))
          .map(log => JSON.parse(log.message) as Record<string, unknown>);
      await vi.waitFor(() => expect(outcomes()).toHaveLength(1), { timeout: 10_000 });
      expect(outcomes()[0]).toMatchObject({
        usage_id: record.id,
        usage_kind: kind,
        queue_action: 'ack',
      });
      await setTimeout(250);
      expect(calls).toEqual([
        {
          path: writerPath,
          body: record,
          source: 'queue',
          authorization: `Bearer ${stsStandInToken('web', 'web:usage.record')}`,
          legacy: undefined,
        },
      ]);
      expect(outcomes()).toHaveLength(1);

      const logged = JSON.stringify(server.getLogs());
      for (const sensitive of [publishSecret, ...sensitiveValues])
        if (sensitive) expect(logged).not.toContain(sensitive);
    } finally {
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
  }, 30_000);
}
