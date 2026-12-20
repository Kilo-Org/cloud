import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_BATCH_SIZE,
  MAX_IN_FLIGHT_SENDS,
  MAX_QUEUED_RECORDS,
  scheduleStreamSend,
} from './stream-export';

function makePipeline() {
  return { send: vi.fn(async (_records: unknown[]) => {}) };
}

function collectWaitUntil() {
  const promises: Promise<unknown>[] = [];
  return {
    promises,
    waitUntil: (promise: Promise<unknown>) => {
      promises.push(promise);
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function makeDeferredPipeline() {
  const pending: {
    records: unknown[];
    resolve: () => void;
    reject: (error: unknown) => void;
  }[] = [];
  let active = 0;
  let maxActive = 0;
  const send = vi.fn((records: unknown[]) => {
    active++;
    maxActive = Math.max(maxActive, active);
    return new Promise<void>((resolve, reject) => {
      pending.push({
        records: [...records],
        resolve: () => {
          active--;
          resolve();
        },
        reject: error => {
          active--;
          reject(error);
        },
      });
    });
  });
  return {
    send,
    pending,
    get maxActive() {
      return maxActive;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('scheduleStreamSend', () => {
  it('coalesces records scheduled in one microtask into a single send and watchdog', async () => {
    const pipeline = makePipeline();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const { promises, waitUntil } = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 1 }, waitUntil);
    scheduleStreamSend(pipeline, 'api_metrics', { id: 2 }, waitUntil);
    scheduleStreamSend(pipeline, 'api_metrics', { id: 3 }, waitUntil);

    expect(pipeline.send).not.toHaveBeenCalled();
    expect(promises).toHaveLength(3);

    await Promise.all(promises);

    expect(pipeline.send).toHaveBeenCalledTimes(1);
    expect(pipeline.send.mock.calls[0][0]).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps the waitUntil promise pending until the send settles', async () => {
    let resolveSend!: () => void;
    const pipeline = {
      send: vi.fn(
        () =>
          new Promise<void>(resolve => {
            resolveSend = resolve;
          })
      ),
    };
    const { promises, waitUntil } = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 1 }, waitUntil);
    let settled = false;
    void promises[0].then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(pipeline.send).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    resolveSend();
    await Promise.all(promises);
    expect(settled).toBe(true);
  });

  it('flushes immediately at MAX_BATCH_SIZE and sends the remainder on the microtask', async () => {
    const pipeline = makePipeline();
    const { promises, waitUntil } = collectWaitUntil();

    for (let i = 0; i < MAX_BATCH_SIZE; i++) {
      scheduleStreamSend(pipeline, 'api_metrics', { id: i }, waitUntil);
    }
    expect(pipeline.send).toHaveBeenCalledTimes(1);
    expect(pipeline.send.mock.calls[0][0]).toHaveLength(MAX_BATCH_SIZE);

    scheduleStreamSend(pipeline, 'api_metrics', { id: MAX_BATCH_SIZE }, waitUntil);
    await Promise.all(promises);

    expect(pipeline.send).toHaveBeenCalledTimes(2);
    expect(pipeline.send.mock.calls[1][0]).toEqual([{ id: MAX_BATCH_SIZE }]);
  });

  it('keeps pipelines and streams isolated', async () => {
    const firstPipeline = makePipeline();
    const secondPipeline = makePipeline();
    const { promises, waitUntil } = collectWaitUntil();

    scheduleStreamSend(firstPipeline, 'api_metrics', { id: 1 }, waitUntil);
    scheduleStreamSend(firstPipeline, 'session_metrics', { id: 2 }, waitUntil);
    scheduleStreamSend(secondPipeline, 'api_metrics', { id: 3 }, waitUntil);
    await Promise.all(promises);

    expect(firstPipeline.send).toHaveBeenCalledTimes(2);
    expect(secondPipeline.send).toHaveBeenCalledTimes(1);
    expect(firstPipeline.send.mock.calls.map(call => call[0])).toEqual([[{ id: 1 }], [{ id: 2 }]]);
    expect(secondPipeline.send.mock.calls[0][0]).toEqual([{ id: 3 }]);
  });

  it('logs a rejected send once with a sanitized error class', async () => {
    let rejectSend!: (error: Error) => void;
    const pipeline = {
      send: vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSend = reject;
          })
      ),
    };
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { promises, waitUntil } = collectWaitUntil();

    scheduleStreamSend(pipeline, 'session_metrics', { id: 1 }, waitUntil);
    let settled = false;
    void promises[0].then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    rejectSend(new Error('stream unavailable'));
    await Promise.all(promises);
    expect(settled).toBe(true);

    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(JSON.parse(errorLog.mock.calls[0][0] as string)).toMatchObject({
      event: 'o11y_metrics_export_failed',
      stream: 'session_metrics',
      durationMs: expect.any(Number),
      errorClass: 'Error',
    });
  });

  it('bounds in-flight sends per stream and coalesces across turns while saturated', async () => {
    const pipeline = makeDeferredPipeline();
    const { promises, waitUntil } = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 1 }, waitUntil);
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(1);
    expect(pipeline.send.mock.calls[0][0]).toEqual([{ id: 1 }]);

    scheduleStreamSend(pipeline, 'api_metrics', { id: 2 }, waitUntil);
    scheduleStreamSend(pipeline, 'api_metrics', { id: 3 }, waitUntil);
    await flushMicrotasks();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 4 }, waitUntil);
    await flushMicrotasks();

    expect(pipeline.send).toHaveBeenCalledTimes(MAX_IN_FLIGHT_SENDS);
    expect(pipeline.maxActive).toBe(MAX_IN_FLIGHT_SENDS);

    pipeline.pending.shift()!.resolve();
    await flushMicrotasks();

    expect(pipeline.send).toHaveBeenCalledTimes(2);
    expect(pipeline.send.mock.calls[1][0]).toEqual([{ id: 2 }, { id: 3 }, { id: 4 }]);

    pipeline.pending.shift()!.resolve();
    await Promise.all(promises);
    expect(pipeline.maxActive).toBe(MAX_IN_FLIGHT_SENDS);
  });

  it('drains pending batches FIFO after a rejected send', async () => {
    const pipeline = makeDeferredPipeline();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { promises, waitUntil } = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 1 }, waitUntil);
    await flushMicrotasks();
    for (let i = 0; i < MAX_BATCH_SIZE * 2; i++) {
      scheduleStreamSend(pipeline, 'api_metrics', { id: i + 2 }, waitUntil);
    }
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(1);

    pipeline.pending.shift()!.reject(new TypeError('stalled'));
    await flushMicrotasks();

    expect(pipeline.send).toHaveBeenCalledTimes(2);
    expect(pipeline.send.mock.calls[1][0]).toHaveLength(MAX_BATCH_SIZE);
    expect(pipeline.send.mock.calls[1][0][0]).toEqual({ id: 2 });

    pipeline.pending.shift()!.resolve();
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(3);
    expect(pipeline.send.mock.calls[2][0][0]).toEqual({ id: MAX_BATCH_SIZE + 2 });

    pipeline.pending.shift()!.resolve();
    await Promise.all(promises);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it('keeps pipelines and streams isolated while one stream is saturated', async () => {
    const saturated = makeDeferredPipeline();
    const otherPipeline = makePipeline();
    const { promises, waitUntil } = collectWaitUntil();

    scheduleStreamSend(saturated, 'api_metrics', { id: 1 }, waitUntil);
    await flushMicrotasks();
    scheduleStreamSend(saturated, 'api_metrics', { id: 2 }, waitUntil);
    scheduleStreamSend(saturated, 'session_metrics', { id: 3 }, waitUntil);
    scheduleStreamSend(otherPipeline, 'api_metrics', { id: 4 }, waitUntil);
    await flushMicrotasks();

    expect(saturated.send).toHaveBeenCalledTimes(2);
    expect(saturated.send.mock.calls[0][0]).toEqual([{ id: 1 }]);
    expect(saturated.send.mock.calls[1][0]).toEqual([{ id: 3 }]);
    expect(otherPipeline.send).toHaveBeenCalledTimes(1);
    expect(otherPipeline.send.mock.calls[0][0]).toEqual([{ id: 4 }]);

    saturated.pending.shift()!.resolve();
    await flushMicrotasks();
    expect(saturated.send).toHaveBeenCalledTimes(3);
    expect(saturated.send.mock.calls[2][0]).toEqual([{ id: 2 }]);

    while (saturated.pending.length > 0) saturated.pending.shift()!.resolve();
    await Promise.all(promises);
  });

  it('keeps pending batch promises per invocation while sharing the isolate send cap', async () => {
    const pipeline = makeDeferredPipeline();
    const first = collectWaitUntil();
    const second = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 'first-1' }, first.waitUntil);
    await flushMicrotasks();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'first-2' }, first.waitUntil);
    await flushMicrotasks();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'second-1' }, second.waitUntil);
    await flushMicrotasks();

    expect(pipeline.send).toHaveBeenCalledTimes(MAX_IN_FLIGHT_SENDS);
    expect(pipeline.send.mock.calls[0][0]).toEqual([{ id: 'first-1' }]);
    expect(second.promises[0]).not.toBe(first.promises[1]);

    pipeline.pending[0].resolve();
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(2);
    expect(pipeline.send.mock.calls[1][0]).toEqual([{ id: 'first-2' }]);

    let secondSettled = false;
    void second.promises[0].then(() => {
      secondSettled = true;
    });
    await flushMicrotasks();
    expect(secondSettled).toBe(false);

    pipeline.pending[1].resolve();
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(3);
    expect(pipeline.send.mock.calls[2][0]).toEqual([{ id: 'second-1' }]);
    expect(secondSettled).toBe(false);

    pipeline.pending[2].resolve();
    await Promise.all(first.promises);
    await Promise.all(second.promises);
    expect(secondSettled).toBe(true);
  });

  it('queues another invocation until the in-flight invocation send settles', async () => {
    const pipeline = makeDeferredPipeline();
    const first = collectWaitUntil();
    const second = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 'first-1' }, first.waitUntil);
    await flushMicrotasks();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'first-2' }, first.waitUntil);
    await flushMicrotasks();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'second-1' }, second.waitUntil);
    await flushMicrotasks();

    expect(pipeline.send).toHaveBeenCalledTimes(MAX_IN_FLIGHT_SENDS);
    expect(pipeline.maxActive).toBe(MAX_IN_FLIGHT_SENDS);

    let secondSettled = false;
    void second.promises[0].then(() => {
      secondSettled = true;
    });
    await flushMicrotasks();
    expect(secondSettled).toBe(false);

    pipeline.pending[0].resolve();
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(2);
    expect(pipeline.send.mock.calls[1][0]).toEqual([{ id: 'first-2' }]);
    expect(pipeline.maxActive).toBe(MAX_IN_FLIGHT_SENDS);

    pipeline.pending[1].resolve();
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(3);
    expect(pipeline.send.mock.calls[2][0]).toEqual([{ id: 'second-1' }]);

    pipeline.pending[2].resolve();
    await Promise.all(first.promises);
    await Promise.all(second.promises);
    expect(secondSettled).toBe(true);
    expect(pipeline.maxActive).toBe(MAX_IN_FLIGHT_SENDS);
  });

  it('resumes another invocation from its own continuation after a send settles', async () => {
    const pipeline = makeDeferredPipeline();
    const first = collectWaitUntil();
    const second = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 'first-1' }, first.waitUntil);
    await flushMicrotasks();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'second-1' }, second.waitUntil);
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(1);

    pipeline.pending[0].resolve();
    await Promise.resolve();
    await Promise.resolve();
    // The settling invocation only wakes the waiter; it must not start its send itself.
    expect(pipeline.send).toHaveBeenCalledTimes(1);

    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(2);
    expect(pipeline.send.mock.calls[1][0]).toEqual([{ id: 'second-1' }]);

    pipeline.pending[1].resolve();
    await Promise.all(first.promises);
    await Promise.all(second.promises);
  });

  it('forms a full batch for one invocation without stealing an open batch', async () => {
    const pipeline = makeDeferredPipeline();
    const first = collectWaitUntil();
    const second = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 'first-open' }, first.waitUntil);
    for (let i = 0; i < MAX_BATCH_SIZE; i++) {
      scheduleStreamSend(pipeline, 'api_metrics', { id: `second-${i}` }, second.waitUntil);
    }

    expect(pipeline.send).toHaveBeenCalledTimes(1);
    expect(pipeline.send.mock.calls[0][0]).toHaveLength(MAX_BATCH_SIZE);
    expect(pipeline.send.mock.calls[0][0][0]).toEqual({ id: 'second-0' });

    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(1);

    pipeline.pending.shift()!.resolve();
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(2);
    expect(pipeline.send.mock.calls[1][0]).toEqual([{ id: 'first-open' }]);

    pipeline.pending.shift()!.resolve();
    await Promise.all(first.promises);
    await Promise.all(second.promises);
  });

  it('reclaims the isolate send slot when an in-flight send never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pipeline = makeDeferredPipeline();
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = collectWaitUntil();
    const second = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 'stalled' }, first.waitUntil);
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(1);

    scheduleStreamSend(pipeline, 'api_metrics', { id: 'after-stall' }, second.waitUntil);
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(MAX_IN_FLIGHT_SENDS);

    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(2);
    expect(pipeline.send.mock.calls[1][0]).toEqual([{ id: 'after-stall' }]);

    const third = collectWaitUntil();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'third' }, third.waitUntil);
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(2);

    // The abandoned send settling late must not release the live send's slot.
    pipeline.pending[0].resolve();
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(2);

    pipeline.pending[1].resolve();
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(3);
    expect(pipeline.send.mock.calls[2][0]).toEqual([{ id: 'third' }]);

    pipeline.pending[2].resolve();
    await Promise.all(first.promises);
    await Promise.all(second.promises);
    await Promise.all(third.promises);
    expect(warnLog).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'o11y_metrics_export_slow',
        stream: 'api_metrics',
        durationMs: 5_000,
      })
    );
  });

  it('resumes pending batches after reclaiming an abandoned invocation send', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pipeline = makeDeferredPipeline();
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = collectWaitUntil();
    const second = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 'first-1' }, first.waitUntil);
    await flushMicrotasks();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'first-2' }, first.waitUntil);
    await flushMicrotasks();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'second-1' }, second.waitUntil);
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();
    expect(pipeline.send.mock.calls[1][0]).toEqual([{ id: 'second-1' }]);

    pipeline.pending[1].resolve();
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(3);
    expect(pipeline.send.mock.calls[2][0]).toEqual([{ id: 'first-2' }]);

    pipeline.pending[2].resolve();
    await flushMicrotasks();
    pipeline.pending[0].resolve();
    await Promise.all(first.promises);
    await Promise.all(second.promises);
    expect(warnLog).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'o11y_metrics_export_slow',
        stream: 'api_metrics',
        durationMs: 5_000,
      })
    );
  });

  it('sheds excess records while saturated and logs once per episode', async () => {
    const pipeline = makeDeferredPipeline();
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { promises, waitUntil } = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: -1 }, waitUntil);
    await flushMicrotasks();

    for (let i = 0; i < MAX_QUEUED_RECORDS; i++) {
      scheduleStreamSend(pipeline, 'api_metrics', { id: i }, waitUntil);
    }
    expect(pipeline.send).toHaveBeenCalledTimes(1);
    expect(warnLog).not.toHaveBeenCalled();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 'dropped-1' }, waitUntil);
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'dropped-2' }, waitUntil);
    expect(promises).toHaveLength(1 + MAX_QUEUED_RECORDS);
    expect(warnLog).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warnLog.mock.calls[0][0] as string)).toEqual({
      event: 'o11y_metrics_export_dropped',
      stream: 'api_metrics',
    });

    pipeline.pending.shift()!.resolve();
    await flushMicrotasks();

    for (let i = 0; i < MAX_BATCH_SIZE; i++) {
      scheduleStreamSend(pipeline, 'api_metrics', { id: `refill-${i}` }, waitUntil);
    }
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'dropped-3' }, waitUntil);
    expect(warnLog).toHaveBeenCalledTimes(2);

    const sentIds: unknown[] = [{ id: -1 }];
    while (pipeline.pending.length > 0) {
      const call = pipeline.pending.shift()!;
      sentIds.push(...call.records);
      call.resolve();
      await flushMicrotasks();
    }
    await Promise.all(promises);

    expect(sentIds).not.toContainEqual({ id: 'dropped-1' });
    expect(sentIds).not.toContainEqual({ id: 'dropped-2' });
    expect(sentIds).not.toContainEqual({ id: 'dropped-3' });
    expect(pipeline.maxActive).toBe(MAX_IN_FLIGHT_SENDS);
  });

  it('shares in-flight and queued-record bounds across per-request invocations', async () => {
    const pipeline = makeDeferredPipeline();
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = collectWaitUntil();
    const accepted: Promise<unknown>[] = [];

    scheduleStreamSend(pipeline, 'api_metrics', { id: 'first' }, first.waitUntil);
    accepted.push(...first.promises);
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(1);

    for (let i = 0; i < MAX_QUEUED_RECORDS; i++) {
      const context = collectWaitUntil();
      scheduleStreamSend(pipeline, 'api_metrics', { id: `queued-${i}` }, context.waitUntil);
      accepted.push(...context.promises);
    }
    expect(pipeline.send).toHaveBeenCalledTimes(1);
    expect(warnLog).not.toHaveBeenCalled();

    const overflow = collectWaitUntil();
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'dropped-1' }, overflow.waitUntil);
    scheduleStreamSend(pipeline, 'api_metrics', { id: 'dropped-2' }, overflow.waitUntil);
    expect(overflow.promises).toHaveLength(0);
    expect(warnLog).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warnLog.mock.calls[0][0] as string)).toEqual({
      event: 'o11y_metrics_export_dropped',
      stream: 'api_metrics',
    });

    const sent: unknown[] = [];
    while (pipeline.pending.length > 0) {
      const call = pipeline.pending.shift()!;
      sent.push(...call.records);
      call.resolve();
      await flushMicrotasks();
    }
    await Promise.all(accepted);

    expect(sent).not.toContainEqual({ id: 'dropped-1' });
    expect(sent).not.toContainEqual({ id: 'dropped-2' });
    expect(sent).toHaveLength(1 + MAX_QUEUED_RECORDS);
    expect(pipeline.maxActive).toBe(MAX_IN_FLIGHT_SENDS);
  });

  it('logs a slow send once when the batch remains pending at the threshold', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pipeline = {
      send: vi.fn(() => new Promise<void>(() => {})),
    };
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { waitUntil } = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 1 }, waitUntil);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(warnLog).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warnLog.mock.calls[0][0] as string)).toMatchObject({
      event: 'o11y_metrics_export_slow',
      stream: 'api_metrics',
      durationMs: expect.any(Number),
    });
  });
});
