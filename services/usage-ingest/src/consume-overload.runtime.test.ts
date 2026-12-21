import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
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

// The worker consumes messages in parallel, so compare recorded writes as a set keyed by usage id.
const sortById = (list: { core: { id: string } }[]) =>
  list.toSorted((a, b) => a.core.id.localeCompare(b.core.id));

async function testQueueRetryDelay(randomValue: number) {
  const calls: ReturnType<typeof toUsageRecordWireBody>[] = [];
  let statuses: (number | 'recorded' | 'duplicate' | 'admission')[] = [];
  let statusById: Map<string, number | 'recorded' | 'duplicate' | 'admission'> | undefined;
  let mixedStatus: number | 'admission' | undefined;
  let heldFirst: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let heldSecond: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let active = 0;
  let peak = 0;
  const writer = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const event = JSON.parse(body);
    calls.push(event);
    peak = Math.max(peak, ++active);
    response.once('finish', () => active--);
    const status =
      mixedStatus === undefined
        ? (statusById?.get(event.core.id) ?? statuses.shift())
        : event.core.id.endsWith('3300')
          ? 'recorded'
          : mixedStatus;
    if (heldFirst && event.core.id.endsWith('3300')) await heldFirst.promise;
    if (heldSecond && event.core.id.endsWith('3301')) await heldSecond.promise;
    if (status === 'admission') {
      response.writeHead(429, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Usage writer overloaded', reason: 'queue_limit' }));
    } else if (typeof status === 'number') {
      response.writeHead(status, { 'x-sensitive-header': 'synthetic-private-header' });
      response.end('synthetic-private-body');
    } else {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          status,
          result: {
            usageId: event.core.id,
            createdAt: event.core.created_at,
            newMicrodollarsUsed: 1234,
          },
        })
      );
    }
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
    // Hold both writer slots: the other four items must wait inside this full batch.
    statuses = ['recorded', 'duplicate', 'recorded', 'duplicate', 'recorded', 'duplicate'];
    heldFirst = Promise.withResolvers<void>();
    heldSecond = Promise.withResolvers<void>();
    let succeeded = false;
    const successfulBatch = entrypoint.queue('local-usage', messages).then(result => {
      succeeded = true;
      return result;
    });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(active).toBe(2);
    expect(peak).toBe(2);
    expect(succeeded).toBe(false);
    heldFirst.resolve();
    heldSecond.resolve();
    heldFirst = undefined;
    heldSecond = undefined;
    const successfulResult = await successfulBatch;
    expect(successfulResult.outcome).toBe('ok');
    expect(successfulResult.explicitAcks.toSorted()).toEqual([
      'queue-0',
      'queue-1',
      'queue-2',
      'queue-3',
      'queue-4',
      'queue-5',
    ]);
    expect(successfulResult.retryMessages).toEqual([]);
    expect(sortById(calls)).toEqual(sortById(events.map(toUsageRecordWireBody)));
    expect(peak).toBe(2);
    expect(statuses).toEqual([]);
    for (const status of [400, 429, 503, 'admission'] as const) {
      mixedStatus = status;
      heldFirst = Promise.withResolvers<void>();
      const priorCalls = calls.length;
      let finished = false;
      const work = entrypoint.queue('local-usage', messages.slice(0, 2)).then(result => {
        finished = true;
        return result;
      });
      await vi.waitFor(() => expect(calls).toHaveLength(priorCalls + 2));
      expect(finished).toBe(false);
      expect(peak).toBe(2);
      heldFirst.resolve();
      heldFirst = undefined;
      const result = await work;
      expect(result.outcome).toBe(status === 400 ? 'ok' : 'exception');
      expect(result.ackAll).toBe(false);
      expect(result.explicitAcks).toEqual(['queue-0']);
      expect(result.retryMessages.map(message => message.msgId)).toEqual(['queue-1']);
      const delay = result.retryMessages[0].delaySeconds;
      expect(delay).toBeGreaterThanOrEqual(status === 'admission' ? 2 : 60);
      expect(delay).toBeLessThanOrEqual(status === 'admission' ? 4 : 120);
      expect(sortById(calls.slice(-2))).toEqual(
        sortById(events.slice(0, 2).map(toUsageRecordWireBody))
      );
    }
    mixedStatus = undefined;
    for (const status of [429, 503, 'admission'] as const) {
      // Outcomes are fixed per message id: parallel consumption makes arrival order unstable.
      const outcomes = ['recorded', status, 400, 'duplicate', 'recorded', 'duplicate'] as const;
      statusById = new Map(events.map((event, index) => [event.core.id, outcomes[index]]));
      heldFirst = Promise.withResolvers<void>();
      const priorCalls = calls.length;
      const priorOverloaded = processingRecords().filter(
        record => record.reason === 'batch_overloaded'
      ).length;
      let finished = false;
      const work = entrypoint.queue('local-usage', messages).then(result => {
        finished = true;
        return result;
      });
      // Once queue-1 reports overload, the remaining queued messages short-circuit without a
      // writer call while queue-0 stays in flight.
      await vi.waitFor(() => expect(calls).toHaveLength(priorCalls + 2));
      await vi.waitFor(() =>
        expect(
          processingRecords().filter(record => record.reason === 'batch_overloaded').length
        ).toBe(priorOverloaded + 4)
      );
      expect(finished).toBe(false);
      expect(peak).toBe(2);
      heldFirst.resolve();
      heldFirst = undefined;
      const result = await work;
      expect(result.outcome).toBe('exception');
      expect(result.ackAll).toBe(false);
      expect(result.explicitAcks.toSorted()).toEqual(['queue-0']);
      expect(result.retryMessages.map(message => message.msgId)).toEqual([
        'queue-1',
        'queue-2',
        'queue-3',
        'queue-4',
        'queue-5',
      ]);
      const overloadDelay =
        status === 'admission'
          ? 2 + Math.floor(randomValue * 3)
          : 60 + Math.floor(randomValue * 61);
      const batchOverloadDelay = 60 + Math.floor(randomValue * 61);
      expect(result.retryMessages.map(message => message.delaySeconds)).toEqual([
        overloadDelay,
        ...Array<number>(4).fill(batchOverloadDelay),
      ]);
      expect(sortById(calls.slice(-2))).toEqual(
        sortById(events.slice(0, 2).map(toUsageRecordWireBody))
      );
      // A later delivery retains the usage identity and can settle as a duplicate.
      statusById = undefined;
      statuses = ['duplicate'];
      const replay = await entrypoint.queue('local-usage', [{ ...messages[1], attempts: 3 }]);
      expect(replay.outcome).toBe('ok');
      expect(replay.explicitAcks).toEqual(['queue-1']);
      expect(replay.retryMessages).toEqual([]);
      expect(calls.at(-1)).toEqual(toUsageRecordWireBody(events[1]));
    }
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
    expect(calls).toHaveLength(33);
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
    heldFirst?.resolve();
    heldSecond?.resolve();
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
