import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { unstable_readConfig, unstable_startWorker } from 'wrangler';
import { toUsageRecordWireBody } from '@kilocode/usage-contracts';
import {
  STS_STAND_IN_BROKER_KEY,
  STS_STAND_IN_TOKEN,
  devOptions,
  startStsStandIn,
  stsService,
} from './sts-stand-in.test-fixture';
import { usage } from './usage.test-fixture';

type PlannedStatus = number | 'recorded' | 'duplicate' | 'admission';

function sendJson(response: ServerResponse, payload: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(payload));
}

async function testQueueRetryDelay(randomValue: number) {
  const calls: Array<Record<string, unknown>> = [];
  const planned: PlannedStatus[] = [];
  const writer = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    calls.push(body);
    const status = planned.shift() ?? 'recorded';
    const records = Array.isArray(body.records)
      ? (body.records as Array<{ core: { id: string; created_at: string } }>)
      : null;
    if (status === 'admission') {
      sendJson(response, { error: 'Usage writer overloaded', reason: 'queue_limit' }, 429);
      return;
    }
    if (typeof status === 'number') {
      response.writeHead(status, { 'x-sensitive-header': 'synthetic-private-header' });
      response.end('synthetic-private-body');
      return;
    }
    if (records) {
      sendJson(response, {
        results: records.map(record => ({
          status,
          result: {
            usageId: record.core.id,
            createdAt: record.core.created_at,
            newMicrodollarsUsed: 1234,
          },
        })),
      });
      return;
    }
    const core = body.core as { id: string; created_at: string };
    sendJson(response, {
      status,
      result: { usageId: core.id, createdAt: core.created_at, newMicrodollarsUsed: 1234 },
    });
  });
  const directory = await mkdtemp(join(tmpdir(), 'usage-overload-'));
  const registry = join(directory, 'registry');
  const stsName = 'usage-overload-sts';
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let sts: Awaited<ReturnType<typeof startStsStandIn>> | undefined;
  const logs: unknown[] = [];
  const processingRecords = () =>
    logs.flatMap(entry => {
      const message = (entry as { message?: unknown }).message;
      if (typeof message !== 'string') return [];
      try {
        const record = JSON.parse(message) as Record<string, unknown>;
        return record.event === 'usage_ingest_processing' ? [record] : [];
      } catch {
        return [];
      }
    });
  try {
    await new Promise<void>((resolve, reject) => {
      writer.once('error', reject);
      writer.listen(0, '127.0.0.1', resolve);
    });
    const address = writer.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback writer');
    const service = unstable_readConfig({
      config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href),
    });
    const config = join(directory, 'wrangler.json');
    const main = join(directory, 'entry.ts');
    await writeFile(
      main,
      `import worker from ${JSON.stringify(fileURLToPath(new URL('./index.ts', import.meta.url).href))}; Math.random = () => ${randomValue}; export default worker;`
    );
    // Compile the production entrypoint with its compatibility settings, without remote bindings.
    await writeFile(
      config,
      JSON.stringify({
        name: 'usage-overload-runtime',
        main,
        compatibility_date: service.compatibility_date,
        compatibility_flags: service.compatibility_flags,
        vars: {
          ...service.vars,
          // A loopback writer is a local destination: the production environment refuses it.
          STS_ENVIRONMENT: 'development',
          STS_BROKER_CALLER_HMAC_KEY: STS_STAND_IN_BROKER_KEY,
          USAGE_WRITER_URL: `http://127.0.0.1:${address.port}/api/internal/usage/record`,
          USAGE_WRITER_PROTECTION_BYPASS: 'synthetic-bypass-secret',
        },
        services: [stsService(stsName)],
      })
    );
    sts = await startStsStandIn(stsName, registry);
    worker = await unstable_startWorker({
      config,
      dev: { ...devOptions(registry), structuredLogsHandler: (log: unknown) => logs.push(log) },
    });
    // ready only waits for Wrangler's proxy, so observe the production Worker before using its runtime.
    expect((await worker.fetch('http://usage-ingest.test/')).status).toBe(404);
    // Wrangler's direct queue helper targets its HTTP proxy rather than the local runtime.
    const runtime = worker.raw.runtimes.find(runtime => runtime.mf)?.mf;
    if (!runtime) throw new Error('Expected local workerd runtime');
    const entrypoint = await runtime.getWorker();
    const events = Array.from({ length: 6 }, (_, index) => ({
      ...usage,
      core: { ...usage.core, id: `4f2504e0-4f89-41d3-9a0c-0305e82c330${index}` },
    }));
    const messages = events.map((body, index) => ({
      id: `queue-${index}`,
      timestamp: new Date(),
      attempts: 2,
      body,
    }));

    planned.push('recorded');
    const successful = await entrypoint.queue('local-usage', messages);
    expect(successful.outcome).toBe('ok');
    expect(successful.explicitAcks.toSorted()).toEqual([
      'queue-0',
      'queue-1',
      'queue-2',
      'queue-3',
      'queue-4',
      'queue-5',
    ]);
    expect(successful.retryMessages).toEqual([]);
    expect(calls).toEqual([{ records: events.map(event => toUsageRecordWireBody(event)) }]);
    expect(processingRecords().filter(record => record.outcome === 'recorded')).toHaveLength(6);

    planned.push('duplicate');
    const replay = await entrypoint.queue('local-usage', messages);
    expect(replay.outcome).toBe('ok');
    expect(replay.retryMessages).toEqual([]);
    expect(processingRecords().filter(record => record.outcome === 'duplicate')).toHaveLength(6);

    for (const status of [429, 503, 'admission'] as const) {
      planned.push(status);
      const before = calls.length;
      const result = await entrypoint.queue('local-usage', messages.slice(0, 2));
      expect(result.outcome).toBe('exception');
      expect(result.explicitAcks).toEqual([]);
      expect(result.retryMessages.map(message => message.msgId)).toEqual(['queue-0', 'queue-1']);
      const delay = status === 'admission' ? result.retryMessages[0].delaySeconds : undefined;
      if (status === 'admission') {
        expect(delay).toBeGreaterThanOrEqual(2 + Math.floor(randomValue * 3));
        expect(delay).toBeLessThanOrEqual(4);
      } else {
        for (const message of result.retryMessages) {
          expect(message.delaySeconds).toBeGreaterThanOrEqual(60);
          expect(message.delaySeconds).toBeLessThanOrEqual(120);
        }
      }
      expect(calls.slice(before)).toEqual([
        { records: events.slice(0, 2).map(event => toUsageRecordWireBody(event)) },
      ]);
    }

    // A pre-batch writer rejecting the batch body with 400 is replayed as single writes.
    planned.push(400);
    const beforeFallback = calls.length;
    const fallback = await entrypoint.queue('local-usage', messages.slice(0, 2));
    expect(fallback.outcome).toBe('ok');
    expect(fallback.explicitAcks).toEqual(['queue-0', 'queue-1']);
    expect(fallback.retryMessages).toEqual([]);
    expect(calls.slice(beforeFallback)).toEqual([
      { records: events.slice(0, 2).map(event => toUsageRecordWireBody(event)) },
      ...events.slice(0, 2).map(event => toUsageRecordWireBody(event)),
    ]);

    for (const status of [400, 401, 403, 500, 502, 504]) {
      planned.push(status);
      const result = await entrypoint.queue('local-usage', [messages[0]]);
      expect(result.outcome).toBe('ok');
      expect(result.explicitAcks).toEqual([]);
      expect(result.retryMessages.map(message => message.msgId)).toEqual(['queue-0']);
    }
    for (const status of ['admission', 429, 503] as const) {
      planned.push(status);
      const result = await entrypoint.queue('local-usage', [{ ...messages[0], attempts: 1 }]);
      expect(result.outcome).toBe('exception');
      expect(result.explicitAcks).toEqual([]);
      expect(result.retryMessages).toEqual([
        {
          msgId: 'queue-0',
          delaySeconds:
            status === 'admission'
              ? 1 + Math.floor(randomValue * 4)
              : 60 + Math.floor(randomValue * 61),
        },
      ]);
    }
    const serialized = JSON.stringify(logs);
    expect(serialized).toContain('usage_ingest_handler_entry');
    expect(serialized).toContain('batch_id');
    expect(serialized).toContain('usage_ingest_processing');
    expect(serialized).toContain('writer_overloaded');
    for (const sensitive of [
      STS_STAND_IN_TOKEN,
      'synthetic-bypass-secret',
      'synthetic-private-header',
      'synthetic-private-body',
      usage.metadata.http_user_agent,
    ]) {
      expect(serialized).not.toContain(sensitive);
    }
  } finally {
    try {
      await worker?.dispose();
    } finally {
      await sts?.dispose();
      writer.closeAllConnections();
      if (writer.listening) {
        await new Promise<void>((resolve, reject) =>
          writer.close(error => (error ? reject(error) : resolve()))
        );
      }
      await rm(directory, { recursive: true, force: true });
    }
  }
}

it.each([0, 0.25, 0.5, 0.99])(
  'reports workerd overload and direct retry delay with random %s',
  testQueueRetryDelay,
  30_000
);
