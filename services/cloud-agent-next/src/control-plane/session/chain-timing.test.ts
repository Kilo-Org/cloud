import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import { logger } from '../../logger.js';
import {
  createSessionChainTiming,
  SESSION_CHAIN_EMIT_FAILED_MESSAGE,
  SESSION_CHAIN_SLOW_MESSAGE,
  type SessionChainTimingReport,
} from './chain-timing.js';
import { SandboxSessionV2 } from './session-do.js';

const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';

type ChainUnit = {
  sessionId: string;
  operations: { tail: Promise<unknown> };
  chainTiming: { record: (operation: string, queueWaitMs: number, taskMs: number) => void };
  armAlarm: () => Promise<void>;
  enqueue: <T>(operation: string, task: () => Promise<T>) => Promise<T>;
  emitChainTiming: (report: SessionChainTimingReport) => void;
  emitChainTimingFailure: (error: unknown) => void;
};

/**
 * The serialized chain is instance state. This seam drives the real `enqueue`
 * without a Durable Object constructor: the queue, the timing and the
 * diagnostic are the production code; only `armAlarm` is replaced.
 */
function chainUnit(
  reports: SessionChainTimingReport[],
  armAlarm: () => Promise<void> = async () => {}
): ChainUnit {
  const session = Object.create(SandboxSessionV2.prototype) as unknown as ChainUnit;
  session.sessionId = SESSION_ID;
  session.operations = { tail: Promise.resolve() };
  session.chainTiming = createSessionChainTiming({ emit: report => reports.push(report) });
  session.armAlarm = armAlarm;
  return session;
}

function operationTotals(report: SessionChainTimingReport, operation: string) {
  return report.operations.find(entry => entry.operation === operation);
}

describe('Session DO chain timing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('separates a held operation from the call queued behind it', async () => {
    const reports: SessionChainTimingReport[] = [];
    const session = chainUnit(reports);
    const startedAt = Date.now();
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });

    const holder = session.enqueue('alarm', async () => {
      await held;
    });
    // The holder has the chain; the next call waits for it.
    await Promise.resolve();
    const victim = session.enqueue('onEvents', async () => undefined);

    vi.setSystemTime(startedAt + 1_500);
    release();
    await holder;
    await victim;

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      operation: 'alarm',
      queueWaitMs: 0,
      taskMs: 1_500,
      thresholdMs: 1_000,
    });
    // The victim is throttled by the one-line cap, but its count is retained.
    expect(operationTotals(reports[0]!, 'alarm')).toMatchObject({
      count: 1,
      slowWaits: 0,
      slowHolds: 1,
      maxTaskMs: 1_500,
    });

    // The next slow call after the interval reports both shapes, so the
    // throttled victim is countable by operation and not erased.
    vi.setSystemTime(startedAt + 11_500);
    let releaseNext!: () => void;
    const heldNext = new Promise<void>(resolve => {
      releaseNext = resolve;
    });
    const next = session.enqueue('send', async () => {
      await heldNext;
    });
    await Promise.resolve();
    vi.setSystemTime(startedAt + 13_000);
    releaseNext();
    await next;

    expect(reports).toHaveLength(2);
    const report = reports[1]!;
    expect(report).toMatchObject({ operation: 'send', taskMs: 1_500, windowMs: 11_500 });
    // The throttled victim is carried into the next line; the holder was already
    // reported by the first line and is not repeated.
    expect(operationTotals(report, 'onEvents')).toMatchObject({
      count: 1,
      slowWaits: 1,
      slowHolds: 0,
      maxQueueWaitMs: 1_500,
      maxTaskMs: 0,
    });
    expect(operationTotals(report, 'send')).toMatchObject({
      count: 1,
      slowWaits: 0,
      slowHolds: 1,
      maxTaskMs: 1_500,
    });
    expect(operationTotals(report, 'alarm')).toBeUndefined();
  });

  it('flushes a throttled victim on the next fast call without repeating counts', async () => {
    const reports: SessionChainTimingReport[] = [];
    const session = chainUnit(reports);
    const startedAt = Date.now();

    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const holder = session.enqueue('alarm', async () => {
      await held;
    });
    await Promise.resolve();
    const victim = session.enqueue('onEvents', async () => undefined);
    vi.setSystemTime(startedAt + 1_500);
    release();
    await holder;
    await victim;
    expect(reports).toHaveLength(1);

    // Fast work after the cap flushes the victim: no later slow call is needed.
    vi.setSystemTime(startedAt + 12_000);
    await session.enqueue('send', async () => undefined);

    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({ operation: 'onEvents', queueWaitMs: 1_500, taskMs: 0 });
    expect(operationTotals(reports[1]!, 'onEvents')).toMatchObject({
      count: 1,
      slowWaits: 1,
      maxQueueWaitMs: 1_500,
    });
    expect(operationTotals(reports[1]!, 'send')).toMatchObject({ count: 1, slowWaits: 0 });

    // The line cleared the counts, so later fast work repeats nothing.
    vi.setSystemTime(startedAt + 30_000);
    await session.enqueue('send', async () => undefined);
    expect(reports).toHaveLength(2);
  });

  it('reports an emit failure once and never throws into the operation', () => {
    const failures: unknown[] = [];
    const failure = new Error('log sink unavailable');
    const timing = createSessionChainTiming({
      emit: () => {
        throw failure;
      },
      emitFailure: error => {
        failures.push(error);
      },
    });

    expect(() => timing.record('alarm', 0, 2_000)).not.toThrow();
    expect(failures).toEqual([failure]);
  });

  it('keeps a failing failure report from throwing', () => {
    const timing = createSessionChainTiming({
      emit: () => {
        throw new Error('log sink unavailable');
      },
      emitFailure: () => {
        throw new Error('fallback unavailable');
      },
    });

    expect(() => timing.record('alarm', 0, 2_000)).not.toThrow();
  });

  it('keeps pending counts when an emit throws and reports them on the next permitted line', () => {
    let now = 10_000;
    const reports: SessionChainTimingReport[] = [];
    const failures: unknown[] = [];
    let throwNext = true;
    const timing = createSessionChainTiming({
      now: () => now,
      emit: report => {
        if (throwNext) {
          throwNext = false;
          throw new Error('log sink unavailable');
        }
        reports.push(report);
      },
      emitFailure: error => {
        failures.push(error);
      },
    });

    timing.record('alarm', 0, 2_000);
    expect(failures).toHaveLength(1);
    expect(reports).toHaveLength(0);

    // The failed attempt consumed the window: the cap still holds.
    now += 9_000;
    timing.record('send', 0, 0);
    expect(reports).toHaveLength(0);

    // The first line the cap permits carries the earlier slow counts.
    now += 1_000;
    timing.record('onRoute', 0, 0);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ operation: 'alarm', taskMs: 2_000 });
    expect(operationTotals(reports[0]!, 'alarm')).toMatchObject({
      count: 1,
      slowHolds: 1,
      maxTaskMs: 2_000,
    });
    expect(operationTotals(reports[0]!, 'send')).toMatchObject({ count: 1 });
    expect(operationTotals(reports[0]!, 'onRoute')).toMatchObject({ count: 1 });
  });

  it('starts the first window at the first call, not at its completion', () => {
    const reports: SessionChainTimingReport[] = [];
    const timing = createSessionChainTiming({
      now: () => 5_000,
      emit: report => reports.push(report),
    });

    timing.record('alarm', 800, 2_400);

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ windowMs: 3_200 });
  });

  it('counts alarm finalization in the hold time', async () => {
    const reports: SessionChainTimingReport[] = [];
    const session = chainUnit(reports, async () => {
      vi.setSystemTime(Date.now() + 1_200);
    });

    await session.enqueue('onEvents', async () => undefined);

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      operation: 'onEvents',
      queueWaitMs: 0,
      taskMs: 1_200,
      // The first window covers the measured work.
      windowMs: 1_200,
    });
  });

  it('stays silent while no call exceeds the threshold', async () => {
    const reports: SessionChainTimingReport[] = [];
    const session = chainUnit(reports);

    await session.enqueue('onEvents', async () => undefined);
    vi.setSystemTime(Date.now() + 1_000);
    await session.enqueue('onRoute', async () => undefined);

    expect(reports).toHaveLength(0);
  });

  it('writes the stable log line with the sample and per-operation counts', () => {
    const session = chainUnit([]);
    const warn = vi.fn();
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);

    session.emitChainTiming({
      operation: 'alarm',
      queueWaitMs: 900,
      taskMs: 4_000,
      thresholdMs: 1_000,
      windowMs: 10_000,
      operations: [
        {
          operation: 'alarm',
          count: 1,
          slowWaits: 0,
          slowHolds: 1,
          maxQueueWaitMs: 900,
          maxTaskMs: 4_000,
        },
      ],
    });

    expect(withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        logTag: 'session_chain_slow',
        operation: 'alarm',
        queueWaitMs: 900,
        taskMs: 4_000,
        thresholdMs: 1_000,
        windowMs: 10_000,
      })
    );
    expect(warn).toHaveBeenCalledWith(SESSION_CHAIN_SLOW_MESSAGE);
  });

  it('reports a failed emit with a stable event name', () => {
    const session = chainUnit([]);
    const warn = vi.fn();
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);

    session.emitChainTimingFailure(new Error('log sink unavailable'));

    expect(withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        logTag: 'session_chain_slow_emit_failed',
        error: 'log sink unavailable',
      })
    );
    expect(warn).toHaveBeenCalledWith(SESSION_CHAIN_EMIT_FAILED_MESSAGE);
  });
});
