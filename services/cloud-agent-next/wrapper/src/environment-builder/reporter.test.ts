import { describe, expect, it } from 'bun:test';
import {
  ENVIRONMENT_BUILD_LOG_BATCH_MAX_BYTES,
  ENVIRONMENT_BUILD_LOG_BATCH_MAX_LINES,
  ENVIRONMENT_BUILD_LOG_LINE_MAX_CHARS,
  environmentBuildEventsSchema,
  type EnvironmentBuildEvents,
} from '../../../src/shared/environment-build-protocol.js';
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

  it('prepends failed batches ahead of lines appended in flight in place', async () => {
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

    expect(delivered).toEqual([...lines, 'appended while in flight']);
    expect(batches[0]!.logs).toEqual(lines.slice(0, ENVIRONMENT_BUILD_LOG_BATCH_MAX_LINES));
  });

  it('prepends failed batches after the queue has drained', async () => {
    const delivered: string[] = [];
    let failNext = true;
    let release: (() => void) | undefined;
    const reporter = createBuildReporter({
      client: {
        events: async batch => {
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

    expect(delivered).toEqual(['first', 'second', 'third']);
  });
});
