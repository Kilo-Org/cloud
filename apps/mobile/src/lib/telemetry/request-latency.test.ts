/* oxlint-disable max-lines -- one latency suite; splitting the buffer and fetch cases would duplicate the scheduler/collector scaffold */
import { describe, expect, it, vi } from 'vitest';

import {
  createLatencyBuffer,
  createLatencyFetch,
  FLUSH_INTERVAL_MS,
  LATENCY_REQUEST_ID_HEADER,
  type LatencyBatch,
  type LatencyBuffer,
  type LatencySample,
  MAX_BATCH_SAMPLES,
  MAX_PAYLOAD_BYTES,
  trpcProceduresFromUrl,
} from '@/lib/telemetry/request-latency';

function sample(overrides: Partial<LatencySample> = {}): LatencySample {
  return {
    requestId: 'req-1',
    procedures: ['user.getMe'],
    ttfbMs: 1,
    totalMs: 2,
    status: 200,
    ok: true,
    ...overrides,
  };
}

function createCollector(): { batches: LatencyBatch[]; send: (batch: LatencyBatch) => void } {
  const batches: LatencyBatch[] = [];
  return {
    batches,
    send: (batch: LatencyBatch) => {
      batches.push(batch);
    },
  };
}

type ManualScheduler = {
  schedule: (callback: () => void, delayMs: number) => () => void;
  fire: () => void;
  pendingCount: () => number;
};

function createManualScheduler(): ManualScheduler {
  const pending: { callback: () => void; delayMs: number }[] = [];
  return {
    schedule: (callback, delayMs) => {
      const entry = { callback, delayMs };
      pending.push(entry);
      return () => {
        const index = pending.indexOf(entry);
        if (index !== -1) {
          pending.splice(index, 1);
        }
      };
    },
    fire: () => {
      const entries = pending.splice(0);
      for (const entry of entries) {
        entry.callback();
      }
    },
    pendingCount: () => pending.length,
  };
}

function sequenceNow(values: number[]): () => number {
  let index = 0;
  return () => {
    const value = values[index];
    index += 1;
    return value ?? values.at(-1) ?? 0;
  };
}

function capturingFetch(response: Response): { base: typeof fetch; headers: Headers[] } {
  const headers: Headers[] = [];
  const mock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    headers.push(new Headers(init?.headers));
    return response;
  });
  return { base: mock as unknown as typeof fetch, headers };
}

function createRecordingBuffer(): { buffer: LatencyBuffer; recorded: LatencySample[] } {
  const recorded: LatencySample[] = [];
  return {
    buffer: {
      record: (item: LatencySample) => {
        recorded.push(item);
      },
      flush: () => {
        // The fetch tests read `recorded` directly.
      },
    },
    recorded,
  };
}

async function recordStatus(status: number): Promise<LatencySample | undefined> {
  const collector = createCollector();
  const buffer = createLatencyBuffer({
    send: collector.send,
    now: () => 0,
    schedule: createManualScheduler().schedule,
  });
  const { base } = capturingFetch(new Response('body', { status }));
  const wrapped = createLatencyFetch(base, buffer, { now: () => 0, newId: () => 'id' });

  const response = await wrapped('https://api.kilo.ai/api/trpc/user.getMe');
  await response.text();
  buffer.flush();

  return collector.batches[0]?.samples[0];
}

describe('trpcProceduresFromUrl', () => {
  it('returns an empty list for a non-trpc URL', () => {
    expect(trpcProceduresFromUrl('https://api.kilo.ai/health')).toEqual([]);
    expect(trpcProceduresFromUrl('https://api.kilo.ai/api/other/user.getMe')).toEqual([]);
  });

  it('splits a batched procedure list and strips the query string', () => {
    expect(
      trpcProceduresFromUrl(
        'https://api.kilo.ai/api/trpc/user.getMe,activeSessions.list,cliSessionsV2.getSessionMessagesPage?batch=1&input=secret'
      )
    ).toEqual(['user.getMe', 'activeSessions.list', 'cliSessionsV2.getSessionMessagesPage']);
  });

  it('returns an empty list for the bare trpc path', () => {
    expect(trpcProceduresFromUrl('https://api.kilo.ai/api/trpc/')).toEqual([]);
  });

  it('drops a fragment suffix, as the error reporter does', () => {
    expect(trpcProceduresFromUrl('https://api.kilo.ai/api/trpc/a.b,c.d#section')).toEqual([
      'a.b',
      'c.d',
    ]);
  });
});

describe('createLatencyBuffer', () => {
  it('sends nothing when flushed empty', () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });

    buffer.flush();

    expect(collector.batches).toHaveLength(0);
  });

  it('flushes a batch at the sample cap', () => {
    const collector = createCollector();
    const scheduler = createManualScheduler();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: scheduler.schedule,
    });

    for (let index = 0; index < MAX_BATCH_SAMPLES; index += 1) {
      buffer.record(sample({ requestId: `req-${index}` }));
    }

    expect(collector.batches).toHaveLength(1);
    expect(collector.batches[0]?.samples).toHaveLength(MAX_BATCH_SAMPLES);
    expect(collector.batches[0]?.samples.at(-1)?.requestId).toBe(`req-${MAX_BATCH_SAMPLES - 1}`);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('flushes on the scheduled interval after the first pending sample', () => {
    const collector = createCollector();
    const scheduler = createManualScheduler();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: scheduler.schedule,
    });

    buffer.record(sample());
    expect(collector.batches).toHaveLength(0);
    expect(scheduler.pendingCount()).toBe(1);

    scheduler.fire();

    expect(collector.batches).toHaveLength(1);
    expect(collector.batches[0]?.samples).toHaveLength(1);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('flushes when the injected clock passes the interval', () => {
    const collector = createCollector();
    const scheduler = createManualScheduler();
    let clock = 0;
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => clock,
      schedule: scheduler.schedule,
    });

    buffer.record(sample({ requestId: 'first' }));
    clock = FLUSH_INTERVAL_MS;
    buffer.record(sample({ requestId: 'second' }));

    expect(collector.batches).toHaveLength(1);
    expect(collector.batches[0]?.samples.map(item => item.requestId)).toEqual(['first', 'second']);
  });

  it('drops the oldest samples when the serialized batch exceeds the payload cap', () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });
    const huge = (prefix: string) => sample({ requestId: `${prefix}${'x'.repeat(24_000)}` });

    buffer.record(huge('oldest-'));
    buffer.record(huge('middle-'));
    buffer.record(huge('newest-'));
    buffer.flush();

    const sent = collector.batches[0];
    expect(sent?.samples).toHaveLength(2);
    expect(sent?.samples[0]?.requestId.startsWith('middle-')).toBe(true);
    expect(sent?.samples[1]?.requestId.startsWith('newest-')).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(sent)).byteLength).toBeLessThanOrEqual(
      MAX_PAYLOAD_BYTES
    );
  });

  it('serializes each pending sample only once while recording', () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });
    let serializations = 0;
    const trackedSample = (requestId: string): LatencySample => {
      const fields = sample({ requestId });
      const tracked: LatencySample & { toJSON: () => LatencySample } = {
        ...fields,
        toJSON: () => {
          serializations += 1;
          return fields;
        },
      };
      return tracked;
    };

    for (let index = 0; index < 10; index += 1) {
      buffer.record(trackedSample(`req-${index}`));
    }
    buffer.flush();

    expect(serializations).toBe(10);
    expect(collector.batches[0]?.samples).toHaveLength(10);
  });

  it('trims multibyte UTF-8 payloads by byte length, not string length', () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });
    const multibyte = (prefix: string) => sample({ requestId: `${prefix}${'中'.repeat(15_000)}` });

    buffer.record(multibyte('oldest-'));
    buffer.record(multibyte('newest-'));
    buffer.flush();

    const sent = collector.batches[0];
    expect(sent?.samples).toHaveLength(1);
    expect(sent?.samples[0]?.requestId.startsWith('newest-')).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(sent)).byteLength).toBeLessThanOrEqual(
      MAX_PAYLOAD_BYTES
    );
  });

  it('keeps a batch at the payload cap and drops one byte over', () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });
    const baseBytes = new TextEncoder().encode(
      JSON.stringify({ samples: [sample({ requestId: '' })] })
    ).byteLength;
    const exactId = 'x'.repeat(MAX_PAYLOAD_BYTES - baseBytes);

    buffer.record(sample({ requestId: exactId }));
    buffer.flush();

    expect(collector.batches[0]?.samples).toHaveLength(1);
    expect(new TextEncoder().encode(JSON.stringify(collector.batches[0])).byteLength).toBe(
      MAX_PAYLOAD_BYTES
    );

    buffer.record(sample({ requestId: `${exactId}x` }));
    buffer.flush();

    expect(collector.batches).toHaveLength(1);
  });

  it('swallows a sample that cannot be JSON-serialized without leaving pending state', () => {
    const collector = createCollector();
    const scheduler = createManualScheduler();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: scheduler.schedule,
    });
    const unserializable = sample({ requestId: 1n as unknown as string });

    expect(() => {
      buffer.record(unserializable);
    }).not.toThrow();
    expect(scheduler.pendingCount()).toBe(0);
    buffer.flush();
    expect(collector.batches).toHaveLength(0);
  });

  it('drops a single sample larger than the payload cap', () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });

    buffer.record(sample({ requestId: 'x'.repeat(MAX_PAYLOAD_BYTES + 1) }));
    buffer.flush();

    expect(collector.batches).toHaveLength(0);
  });

  it('does not propagate a throwing send at the cap or on flush', () => {
    const buffer = createLatencyBuffer({
      send: () => {
        throw new Error('ingest down');
      },
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });

    expect(() => {
      for (let index = 0; index < MAX_BATCH_SAMPLES; index += 1) {
        buffer.record(sample());
      }
      buffer.record(sample());
      buffer.flush();
    }).not.toThrow();
  });

  it('swallows an async send rejection', async () => {
    let calls = 0;
    const buffer = createLatencyBuffer({
      send: async () => {
        calls += 1;
        await Promise.reject(new Error('ingest down'));
      },
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });

    buffer.record(sample());
    buffer.flush();
    await Promise.resolve();

    expect(calls).toBe(1);
  });
});

describe('createLatencyFetch', () => {
  it('sets one request id per call and preserves the caller headers', async () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });
    const ids = ['id-1', 'id-2'];
    let nextId = 0;
    const nextRequestId = () => {
      const id = ids[nextId];
      nextId += 1;
      return id ?? 'fallback';
    };
    const { base, headers } = capturingFetch(new Response('ok', { status: 200 }));
    const wrapped = createLatencyFetch(base, buffer, {
      now: () => 0,
      newId: nextRequestId,
    });

    await wrapped('https://api.kilo.ai/api/trpc/user.getMe', {
      headers: { authorization: 'Bearer token', [LATENCY_REQUEST_ID_HEADER]: 'stale' },
    });
    await wrapped('https://api.kilo.ai/api/trpc/user.getMe', {
      headers: { authorization: 'Bearer token' },
    });

    expect(headers[0]?.get(LATENCY_REQUEST_ID_HEADER)).toBe('id-1');
    expect(headers[0]?.get('authorization')).toBe('Bearer token');
    expect(headers[1]?.get(LATENCY_REQUEST_ID_HEADER)).toBe('id-2');
    expect(nextId).toBe(2);
  });

  it('records exact ttfb and total from the injected clock', async () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });
    const { base } = capturingFetch(new Response('{"ok":true}', { status: 200 }));
    const wrapped = createLatencyFetch(base, buffer, {
      now: sequenceNow([100, 150, 200]),
      newId: () => 'id',
    });

    const response = await wrapped('https://api.kilo.ai/api/trpc/user.getMe');
    await response.json();
    buffer.flush();

    expect(collector.batches[0]?.samples[0]).toMatchObject({ ttfbMs: 50, totalMs: 100 });
  });

  it('records the elapsed read when the caller body read fails', async () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });
    const response = new Response('body', { status: 200 });
    vi.spyOn(response, 'text').mockRejectedValue(new Error('body already consumed'));
    const { base } = capturingFetch(response);
    const wrapped = createLatencyFetch(base, buffer, {
      now: sequenceNow([10, 30, 90]),
      newId: () => 'id',
    });

    const delivered = await wrapped('https://api.kilo.ai/api/trpc/user.getMe');
    await expect(delivered.text()).rejects.toThrow('body already consumed');
    buffer.flush();

    expect(collector.batches[0]?.samples[0]).toMatchObject({ ttfbMs: 20, totalMs: 80 });
  });

  it('records the three procedures of a batched URL', async () => {
    const collector = createCollector();
    const buffer = createLatencyBuffer({
      send: collector.send,
      now: () => 0,
      schedule: createManualScheduler().schedule,
    });
    const { base } = capturingFetch(new Response('body', { status: 200 }));
    const wrapped = createLatencyFetch(base, buffer, { now: () => 0, newId: () => 'id' });

    const response = await wrapped(
      'https://api.kilo.ai/api/trpc/user.getMe,activeSessions.list,cliSessionsV2.getSessionMessagesPage?batch=1'
    );
    await response.text();
    buffer.flush();

    expect(collector.batches[0]?.samples[0]?.procedures).toEqual([
      'user.getMe',
      'activeSessions.list',
      'cliSessionsV2.getSessionMessagesPage',
    ]);
  });

  it('records nothing until the caller reads the body, then one sample', async () => {
    const { buffer, recorded } = createRecordingBuffer();
    const response = new Response('{"result":1}', { status: 200 });
    const { base } = capturingFetch(response);
    const wrapped = createLatencyFetch(base, buffer, { now: () => 0, newId: () => 'id' });

    const result = await wrapped('https://api.kilo.ai/api/trpc/user.getMe');

    expect(result).toBe(response);
    expect(recorded).toHaveLength(0);

    await expect(result.json()).resolves.toEqual({ result: 1 });
    expect(recorded).toHaveLength(1);

    await expect(result.text()).rejects.toThrow();
    expect(recorded).toHaveLength(1);
  });

  it('never clones the response to time the read', async () => {
    const { buffer, recorded } = createRecordingBuffer();
    const response = new Response('{"result":1}', { status: 200 });
    const clone = vi.spyOn(response, 'clone');
    const { base } = capturingFetch(response);
    const wrapped = createLatencyFetch(base, buffer, { now: () => 0, newId: () => 'id' });

    const result = await wrapped('https://api.kilo.ai/api/trpc/user.getMe');
    await result.json();

    expect(clone).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(1);
  });

  it('records one sample when json delegates to the response text read', async () => {
    const { buffer, recorded } = createRecordingBuffer();
    // whatwg-fetch, the polyfill React Native installs, implements json() as
    // text().then(JSON.parse), so one caller read reaches both wrapped readers.
    const text = vi.fn(() => Promise.resolve('{"result":1}'));
    const json = vi.fn(function delegateJson(this: { text: () => Promise<string> }) {
      return this.text().then(parsed => JSON.parse(parsed) as { result: number });
    });
    const response = { status: 200, text, json } as unknown as Response;
    const base = vi.fn(() => Promise.resolve(response)) as unknown as typeof fetch;
    const wrapped = createLatencyFetch(base, buffer, { now: () => 0, newId: () => 'id' });

    const result = await wrapped('https://api.kilo.ai/api/trpc/user.getMe');
    await expect(result.json()).resolves.toEqual({ result: 1 });

    expect(text).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
  });

  it('does not fail the caller read when the buffer throws', async () => {
    const buffer: LatencyBuffer = {
      record: () => {
        throw new Error('scheduler unavailable');
      },
      flush: () => {
        // The fetch tests never flush.
      },
    };
    const response = new Response('{"result":1}', { status: 200 });
    const { base } = capturingFetch(response);
    const wrapped = createLatencyFetch(base, buffer, { now: () => 0, newId: () => 'id' });

    const result = await wrapped('https://api.kilo.ai/api/trpc/user.getMe');
    await expect(result.json()).resolves.toEqual({ result: 1 });
  });

  it('records status and ok for success, mixed-batch, and failure responses', async () => {
    expect(await recordStatus(200)).toMatchObject({ status: 200, ok: true });
    // 207 is a 2xx, but a mixed batch carries an error the app reports, so it
    // is not counted as `ok`.
    expect(await recordStatus(207)).toMatchObject({ status: 207, ok: false });
    expect(await recordStatus(404)).toMatchObject({ status: 404, ok: false });
    expect(await recordStatus(500)).toMatchObject({ status: 500, ok: false });
  });

  it('re-throws a fetch rejection unchanged and records nothing', async () => {
    const original = new Error('socket closed');
    const { buffer, recorded } = createRecordingBuffer();
    const base = vi.fn().mockRejectedValue(original) as unknown as typeof fetch;
    const wrapped = createLatencyFetch(base, buffer, { now: () => 0, newId: () => 'id' });

    await expect(wrapped('https://api.kilo.ai/api/trpc/user.getMe')).rejects.toBe(original);

    expect(recorded).toHaveLength(0);
  });

  it('does not record a non-trpc URL but returns the response unchanged', async () => {
    const response = new Response('ok', { status: 200 });
    const { buffer, recorded } = createRecordingBuffer();
    const { base } = capturingFetch(response);
    const wrapped = createLatencyFetch(base, buffer, { now: () => 0, newId: () => 'id' });

    const result = await wrapped('https://api.kilo.ai/health');

    expect(result).toBe(response);
    expect(recorded).toHaveLength(0);
  });
});
