import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_BATCH_SIZE, scheduleStreamSend } from './stream-export';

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
