import { describe, expect, it } from 'bun:test';
import {
  ENVIRONMENT_BUILD_LOG_BATCH_MAX_BYTES,
  ENVIRONMENT_BUILD_LOG_BATCH_MAX_LINES,
  ENVIRONMENT_BUILD_LOG_LINE_MAX_CHARS,
  environmentBuildEventsSchema,
  type EnvironmentBuildEvents,
} from '../../../src/shared/environment-build-protocol.js';
import { createBuilderClient } from './client.js';
import { createBuildReporter } from './reporter.js';

const DROPPED_MARKER = '[earlier output dropped while the build endpoint was unreachable]';

describe('createBuildReporter', () => {
  it('truncates long lines and respects line and UTF-8 byte batch limits', async () => {
    const batches: EnvironmentBuildEvents[] = [];
    const reporter = createBuildReporter({
      client: {
        events: async batch => {
          batches.push(environmentBuildEventsSchema.parse(batch));
          return { action: 'continue' };
        },
      },
      intervalMs: 60_000,
      onCancel: () => undefined,
      log: () => undefined,
    });

    const longLine = 'é'.repeat(ENVIRONMENT_BUILD_LOG_LINE_MAX_CHARS + 10);
    reporter.line(longLine);
    const lines = Array.from({ length: 600 }, (_, i) => `${i}:${'界'.repeat(200)}`);
    lines.forEach(line => reporter.line(line));
    while (batches.reduce((sum, batch) => sum + (batch.logs?.length ?? 0), 0) < 601) {
      await reporter.flush();
    }

    const received = batches.flatMap(batch => batch.logs ?? []);
    expect(received[0]).toBe(`${longLine.slice(0, ENVIRONMENT_BUILD_LOG_LINE_MAX_CHARS - 1)}…`);
    expect(received[0]!.length).toBe(ENVIRONMENT_BUILD_LOG_LINE_MAX_CHARS);
    expect(received.slice(1)).toEqual(lines);
    expect(received).toHaveLength(601);

    for (const batch of batches) {
      const logs = batch.logs ?? [];
      expect(logs.length).toBeLessThanOrEqual(ENVIRONMENT_BUILD_LOG_BATCH_MAX_LINES);
      if (logs.length > 1) {
        const bytes = logs.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8'), 0);
        expect(bytes).toBeLessThanOrEqual(ENVIRONMENT_BUILD_LOG_BATCH_MAX_BYTES);
      }
    }
  });

  it('evicts oldest lines past the pending byte cap with a marker and no shift() calls', async () => {
    const batches: EnvironmentBuildEvents[] = [];
    const reporter = createBuildReporter({
      client: {
        events: async batch => {
          batches.push(batch);
          return { action: 'continue' };
        },
      },
      intervalMs: 60_000,
      onCancel: () => undefined,
      log: () => undefined,
    });

    const maxPendingBytes = 1024 * 1024;
    const lineSize = 4096;
    const lineCount = 300;
    const lines = Array.from({ length: lineCount }, (_, i) => {
      const prefix = `line-${i}-`;
      return `${prefix}${'x'.repeat(lineSize - prefix.length)}`;
    });

    const originalShift = Array.prototype.shift;
    let shiftCalls = 0;
    Array.prototype.shift = function shift(this: unknown[]) {
      shiftCalls++;
      return originalShift.call(this);
    };
    try {
      lines.forEach(line => reporter.line(line));
      let received = 0;
      const expected = lineCount * lineSize - maxPendingBytes;
      const expectedRetained = lineCount - Math.ceil(expected / lineSize);
      while (received < expectedRetained + 1) {
        await reporter.flush();
        received = batches.reduce((sum, batch) => sum + (batch.logs?.length ?? 0), 0);
      }
    } finally {
      Array.prototype.shift = originalShift;
    }

    expect(shiftCalls).toBe(0);
    const delivered = batches.flatMap(batch => batch.logs ?? []);
    expect(delivered[0]).toBe(DROPPED_MARKER);
    expect(delivered.slice(1)).toEqual(lines.slice(44));
  });

  it('compacts more than 1024 dead queue entries while keeping live lines in order', async () => {
    const batches: EnvironmentBuildEvents[] = [];
    const reporter = createBuildReporter({
      client: {
        events: async batch => {
          batches.push(batch);
          return { action: 'continue' };
        },
      },
      intervalMs: 60_000,
      onCancel: () => undefined,
      log: () => undefined,
    });

    const maxPendingBytes = 1024 * 1024;
    const lineSize = 4096;
    const lineCount = 2000;
    const retainedCount = maxPendingBytes / lineSize;
    const lines = Array.from({ length: lineCount }, (_, i) => {
      const prefix = `line-${i}-`;
      return `${prefix}${'x'.repeat(lineSize - prefix.length)}`;
    });

    lines.forEach(line => reporter.line(line));
    let received = 0;
    while (received < retainedCount + 1) {
      await reporter.flush();
      received = batches.reduce((sum, batch) => sum + (batch.logs?.length ?? 0), 0);
    }

    const delivered = batches.flatMap(batch => batch.logs ?? []);
    expect(delivered[0]).toBe(DROPPED_MARKER);
    expect(delivered.slice(1)).toEqual(lines.slice(-retainedCount));
  });

  it('replays a failed batch verbatim before lines appended in flight', async () => {
    const delivered: string[] = [];
    let release: (() => void) | undefined;
    let failNext = true;
    const batches: EnvironmentBuildEvents[] = [];
    const reporter = createBuildReporter({
      client: {
        events: async batch => {
          batches.push(batch);
          if (failNext) {
            failNext = false;
            await new Promise<void>(resolve => {
              release = resolve;
            });
            throw new Error('offline');
          }
          delivered.push(...(batch.logs ?? []));
          return { action: 'continue' };
        },
      },
      intervalMs: 60_000,
      onCancel: () => undefined,
      log: () => undefined,
    });

    const lines = Array.from({ length: 600 }, (_, i) => `line ${i}`);
    lines.forEach(line => reporter.line(line));
    const failing = reporter.flush();
    await new Promise<void>(resolve => queueMicrotask(resolve));
    reporter.line('appended while in flight');
    release?.();
    await failing;

    while (delivered.length < lines.length + 1) await reporter.flush();

    const firstBatch = {
      sequence: 0,
      logs: lines.slice(0, ENVIRONMENT_BUILD_LOG_BATCH_MAX_LINES),
    };
    expect(delivered).toEqual([...lines, 'appended while in flight']);
    expect(batches).toHaveLength(3);
    expect(batches[0]).toEqual(firstBatch);
    expect(batches[1]).toEqual(firstBatch);
    expect(batches[2]).toEqual({
      sequence: 1,
      logs: [...lines.slice(ENVIRONMENT_BUILD_LOG_BATCH_MAX_LINES), 'appended while in flight'],
    });
  });

  it('replays a failed batch after the queue drained before later lines', async () => {
    const delivered: string[] = [];
    let failNext = true;
    let release: (() => void) | undefined;
    const batches: EnvironmentBuildEvents[] = [];
    const reporter = createBuildReporter({
      client: {
        events: async batch => {
          batches.push(batch);
          if (failNext) {
            failNext = false;
            await new Promise<void>(resolve => {
              release = resolve;
            });
            throw new Error('offline');
          }
          delivered.push(...(batch.logs ?? []));
          return { action: 'continue' };
        },
      },
      intervalMs: 60_000,
      onCancel: () => undefined,
      log: () => undefined,
    });

    reporter.line('first');
    reporter.line('second');
    const failing = reporter.flush();
    await new Promise<void>(resolve => queueMicrotask(resolve));
    reporter.line('third');
    release?.();
    await failing;
    await reporter.flush();
    await reporter.flush();

    expect(delivered).toEqual(['first', 'second', 'third']);
    expect(batches).toEqual([
      { sequence: 0, logs: ['first', 'second'] },
      { sequence: 0, logs: ['first', 'second'] },
      { sequence: 1, logs: ['third'] },
    ]);
  });

  it('stops retrying and cancels once on a terminal refusal from the local endpoint', async () => {
    const requests: EnvironmentBuildEvents[] = [];
    let firstArrived!: () => void;
    const firstRequest = new Promise<void>(resolve => {
      firstArrived = resolve;
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        requests.push(environmentBuildEventsSchema.parse(await request.json()));
        firstArrived();
        return new Response('gone', { status: 410 });
      },
    });
    try {
      let cancels = 0;
      const reporter = createBuildReporter({
        client: createBuilderClient({
          baseUrl: `http://127.0.0.1:${server.port}/build`,
          credential: 'synthetic-submission',
          attempts: 1,
          sleep: async () => undefined,
        }),
        intervalMs: 10,
        onCancel: () => {
          cancels += 1;
        },
        log: () => undefined,
      });
      reporter.setStep('setup');
      reporter.line('before refusal');
      reporter.start();
      await firstRequest;
      await reporter.flush();
      expect(cancels).toBe(1);
      expect(requests).toHaveLength(1);

      reporter.start();
      reporter.line('after refusal');
      await reporter.flush();
      await Bun.sleep(40);
      expect(requests).toHaveLength(1);
      expect(cancels).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  it('does not queue periodic flushes behind a stalled 502 response', async () => {
    let active = 0;
    let maxActive = 0;
    let requests = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let firstArrived!: () => void;
    const firstRequest = new Promise<void>(resolve => {
      firstArrived = resolve;
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        requests += 1;
        await request.json();
        if (requests === 1) {
          firstArrived();
          await firstGate;
          active -= 1;
          return new Response('bad gateway', { status: 502 });
        }
        active -= 1;
        return Response.json({ action: 'continue' });
      },
    });
    try {
      const reporter = createBuildReporter({
        client: createBuilderClient({
          baseUrl: `http://127.0.0.1:${server.port}/build`,
          credential: 'synthetic-submission',
          attempts: 1,
          sleep: async () => undefined,
        }),
        intervalMs: 5,
        onCancel: () => undefined,
        log: () => undefined,
      });
      reporter.line('stalled');
      reporter.start();
      await firstRequest;
      await Bun.sleep(40);
      expect(requests).toBe(1);

      reporter.stop();
      releaseFirst();
      await Bun.sleep(30);
      expect(requests).toBe(1);
      expect(maxActive).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  it('coalesces concurrent flushes and sends the final line after a stalled 502', async () => {
    const batches: EnvironmentBuildEvents[] = [];
    let active = 0;
    let maxActive = 0;
    let requests = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let firstArrived!: () => void;
    const firstRequest = new Promise<void>(resolve => {
      firstArrived = resolve;
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        requests += 1;
        batches.push(environmentBuildEventsSchema.parse(await request.json()));
        if (requests === 1) {
          firstArrived();
          await firstGate;
          active -= 1;
          return new Response('bad gateway', { status: 502 });
        }
        active -= 1;
        return Response.json({ action: 'continue' });
      },
    });
    try {
      const reporter = createBuildReporter({
        client: createBuilderClient({
          baseUrl: `http://127.0.0.1:${server.port}/build`,
          credential: 'synthetic-submission',
          attempts: 1,
          sleep: async () => undefined,
        }),
        intervalMs: 60_000,
        onCancel: () => undefined,
        log: () => undefined,
      });
      reporter.line('first');
      reporter.line('second');
      const initial = reporter.flush();
      await firstRequest;
      const firstFlush = reporter.flush();
      const secondFlush = reporter.flush();
      reporter.line('after');
      reporter.stop();
      releaseFirst();
      await Promise.all([initial, firstFlush, secondFlush]);
      await Bun.sleep(20);
      expect(requests).toBe(2);
      expect(maxActive).toBe(1);
      expect(batches).toHaveLength(2);
      expect(batches[0]).toEqual({ sequence: 0, logs: ['first', 'second'] });
      expect(batches[1]).toEqual(batches[0]);

      await reporter.flush();
      expect(requests).toBe(3);
      expect(batches[2]).toEqual({ sequence: 1, logs: ['after'] });
    } finally {
      await server.stop(true);
    }
  });

  it('replays an unconfirmed batch after a dropped response without duplicating committed logs', async () => {
    const requests: EnvironmentBuildEvents[] = [];
    const delivered: string[] = [];
    let lastEventSequence = -1;
    let dropResponse = true;
    let firstCommitted!: () => void;
    const committed = new Promise<void>(resolve => {
      firstCommitted = resolve;
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const batch = environmentBuildEventsSchema.parse(await request.json());
        requests.push(batch);
        if (batch.sequence > lastEventSequence) {
          lastEventSequence = batch.sequence;
          delivered.push(...(batch.logs ?? []));
        }
        if (requests.length === 1) firstCommitted();
        return Response.json({ action: 'continue' });
      },
    });
    try {
      const realFetch = globalThis.fetch;
      const client = createBuilderClient({
        baseUrl: `http://127.0.0.1:${server.port}/build`,
        credential: 'synthetic-submission',
        attempts: 1,
        sleep: async () => undefined,
        async fetch(url, init) {
          const response = await realFetch(url, init);
          if (!dropResponse) return response;
          dropResponse = false;
          await response.body?.cancel();
          await committed;
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        },
      });
      const reporter = createBuildReporter({
        client,
        intervalMs: 60_000,
        onCancel: () => undefined,
        log: () => undefined,
      });
      reporter.setStep('setup');
      reporter.line('one');
      reporter.line('two');
      const failing = reporter.flush();
      await committed;
      reporter.line('three');
      await failing;
      await reporter.flush();
      await reporter.flush();

      expect(requests).toEqual([
        { sequence: 0, step: 'setup', logs: ['one', 'two'] },
        { sequence: 0, step: 'setup', logs: ['one', 'two'] },
        { sequence: 1, logs: ['three'] },
      ]);
      expect(delivered).toEqual(['one', 'two', 'three']);
    } finally {
      await server.stop(true);
    }
  });
});
