import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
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

type WireEvent = ReturnType<typeof toUsageRecordWireBody>;
type QueueStatus = 'recorded' | 'duplicate' | 'not_recorded' | 'admission' | number;
type RequestBody = {
  records?: WireEvent[];
  core?: { id: string; created_at: string };
};

async function testQueueRetryDelay(randomValue: number) {
  const calls: RequestBody[] = [];
  let statuses: QueueStatus[] = [];
  let batchHttp: { status: number; body?: object } | undefined;
  let preBatch = false;
  let active = 0;
  let peak = 0;
  const writer = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const event = JSON.parse(body) as RequestBody;
    calls.push(event);
    peak = Math.max(peak, ++active);
    response.once('finish', () => active--);
    const isBatch = Array.isArray(event.records);
    if (isBatch && preBatch) {
      response.writeHead(400);
      response.end('synthetic-private-body');
      return;
    }
    if (isBatch && batchHttp) {
      response.writeHead(batchHttp.status, { 'content-type': 'application/json' });
      response.end(batchHttp.body ? JSON.stringify(batchHttp.body) : undefined);
      return;
    }
    const records = isBatch ? event.records! : [event as WireEvent];
    const planned = records.map(() => statuses.shift() ?? 'recorded');
    const failure = planned.find(status => typeof status === 'number' || status === 'admission');
    if (failure !== undefined) {
      response.writeHead(failure === 'admission' ? 429 : (failure as number), {
        'content-type': 'application/json',
        'x-sensitive-header': 'synthetic-private-header',
      });
      response.end(
        failure === 'admission'
          ? JSON.stringify({ error: 'Usage writer overloaded', reason: 'queue_limit' })
          : 'synthetic-private-body'
      );
      return;
    }
    response.setHeader('content-type', 'application/json');
    const resultFor = (status: QueueStatus, record: WireEvent) =>
      status === 'not_recorded'
        ? { status, result: null }
        : {
            status,
            result: {
              usageId: record.core.id,
              createdAt: record.core.created_at,
              newMicrodollarsUsed: status === 'recorded' ? 1234 : null,
            },
          };
    if (isBatch) {
      response.end(
        JSON.stringify({
          results: records.map((record, index) => resultFor(planned[index]!, record)),
        })
      );
      return;
    }
    response.end(JSON.stringify(resultFor(planned[0]!, records[0]!)));
  });
  const directory = await mkdtemp(join(tmpdir(), 'usage-overload-'));
  const registry = join(directory, 'registry');
  const stsName = 'usage-overload-sts';
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let sts: Awaited<ReturnType<typeof startStsStandIn>> | undefined;
  const logs: unknown[] = [];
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
      core: { ...usage.core, id: `00000000-0000-4000-8000-00000000000${index}` },
    }));
    const messages = events.map((body, index) => ({
      id: `queue-${index}`,
      timestamp: new Date(),
      attempts: 2,
      body,
    }));
    const wireEvents = events.map(toUsageRecordWireBody);

    // A same-endpoint batch is one writer request carrying every record in order.
    statuses = ['recorded', 'duplicate', 'recorded', 'duplicate', 'recorded', 'duplicate'];
    const successfulResult = await entrypoint.queue('local-usage', messages);
    expect(successfulResult.outcome).toBe('ok');
    expect(successfulResult.explicitAcks.toSorted()).toEqual(
      messages.map(message => message.id).toSorted()
    );
    expect(successfulResult.retryMessages).toEqual([]);
    expect(calls).toEqual([{ records: wireEvents }]);
    expect(peak).toBe(1);
    expect(statuses).toEqual([]);

    // Per-record outcomes settle independently: only the unrecorded record retries.
    statuses = ['recorded', 'not_recorded', 'duplicate', 'recorded', 'duplicate', 'recorded'];
    const mixedResult = await entrypoint.queue('local-usage', messages);
    expect(mixedResult.outcome).toBe('ok');
    expect(mixedResult.explicitAcks.toSorted()).toEqual([
      'queue-0',
      'queue-2',
      'queue-3',
      'queue-4',
      'queue-5',
    ]);
    expect(mixedResult.retryMessages).toEqual([
      { msgId: 'queue-1', delaySeconds: 60 + Math.floor(randomValue * 61) },
    ]);
    expect(calls.at(-1)).toEqual({ records: wireEvents });

    // A batch-level 503 overload retries every record and fails the invocation.
    batchHttp = { status: 503 };
    const overloaded = await entrypoint.queue('local-usage', messages);
    expect(overloaded.outcome).toBe('exception');
    expect(overloaded.explicitAcks).toEqual([]);
    expect(overloaded.retryMessages.map(message => message.msgId).toSorted()).toEqual(
      messages.map(message => message.id).toSorted()
    );
    expect(
      overloaded.retryMessages.every(
        message => message.delaySeconds === 60 + Math.floor(randomValue * 61)
      )
    ).toBe(true);
    expect(calls.at(-1)).toEqual({ records: wireEvents });

    // A batch-level admission 429 uses the admission retry class.
    batchHttp = {
      status: 429,
      body: { error: 'Usage writer overloaded', reason: 'queue_limit' },
    };
    const admitted = await entrypoint.queue('local-usage', messages);
    expect(admitted.outcome).toBe('exception');
    expect(admitted.explicitAcks).toEqual([]);
    expect(
      admitted.retryMessages.every(
        message => message.delaySeconds === 2 + Math.floor(randomValue * 3)
      )
    ).toBe(true);
    batchHttp = undefined;

    // A pre-batch writer rejects the batch with HTTP 400: replay singles sequentially.
    preBatch = true;
    statuses = ['recorded', 'duplicate'];
    const priorCallCount = calls.length;
    const fallback = await entrypoint.queue('local-usage', messages.slice(0, 2));
    expect(fallback.outcome).toBe('ok');
    expect(fallback.explicitAcks.toSorted()).toEqual(['queue-0', 'queue-1']);
    expect(fallback.retryMessages).toEqual([]);
    expect(calls.length - priorCallCount).toBe(3);
    expect(calls[priorCallCount]).toEqual({ records: wireEvents.slice(0, 2) });
    expect(calls.slice(priorCallCount + 1)).toEqual(wireEvents.slice(0, 2));
    preBatch = false;

    for (const status of [400, 401, 403, 500, 502, 504]) {
      statuses = [status];
      const result = await entrypoint.queue('local-usage', [messages[0]]);
      expect(result.outcome).toBe('ok');
      expect(result.explicitAcks).toEqual([]);
      expect(result.retryMessages.map(message => message.msgId)).toEqual(['queue-0']);
    }
    for (const status of ['admission', 429, 503, 400] as const) {
      statuses = [status];
      const result = await entrypoint.queue('local-usage', [{ ...messages[0], attempts: 1 }]);
      expect(result.outcome).toBe(status === 400 ? 'ok' : 'exception');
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
    statuses = ['duplicate'];
    const replay = await entrypoint.queue('local-usage', [{ ...messages[1], attempts: 3 }]);
    expect(replay.outcome).toBe('ok');
    expect(replay.explicitAcks).toEqual(['queue-1']);
    expect(replay.retryMessages).toEqual([]);
    expect(calls.at(-1)).toEqual(wireEvents[1]);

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
  'batches writer work and reports overload and retry delays with random %s',
  testQueueRetryDelay,
  30_000
);
