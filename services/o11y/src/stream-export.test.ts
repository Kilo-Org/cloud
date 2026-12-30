import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduleStreamSend, scheduleStreamSendBatch, type MetricsStream } from './stream-export';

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
  const send = vi.fn((records: unknown[]) => {
    return new Promise<void>((resolve, reject) => {
      pending.push({ records: [...records], resolve, reject });
    });
  });
  return { send, pending };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('scheduleStreamSend', () => {
  it.each(['api_metrics', 'session_metrics'] as const satisfies readonly MetricsStream[])(
    'independent invocation exports settle independently for %s',
    async stream => {
      const pipeline = makeDeferredPipeline();
      const invocationA = collectWaitUntil();
      const invocationB = collectWaitUntil();
      const invocationC = collectWaitUntil();

      scheduleStreamSend(pipeline, stream, { id: 'a' }, invocationA.waitUntil);
      await flushMicrotasks();
      scheduleStreamSend(pipeline, stream, { id: 'b' }, invocationB.waitUntil);
      await flushMicrotasks();
      scheduleStreamSend(pipeline, stream, { id: 'c' }, invocationC.waitUntil);
      await flushMicrotasks();

      expect(pipeline.send).toHaveBeenCalledTimes(3);
      expect(pipeline.send.mock.calls.map(call => call[0])).toEqual([
        [{ id: 'a' }],
        [{ id: 'b' }],
        [{ id: 'c' }],
      ]);
      expect(invocationA.promises).toHaveLength(1);
      expect(invocationB.promises).toHaveLength(1);
      expect(invocationC.promises).toHaveLength(1);
      expect(invocationB.promises[0]).not.toBe(invocationA.promises[0]);
      expect(invocationC.promises[0]).not.toBe(invocationB.promises[0]);

      let aSettled = false;
      void invocationA.promises[0].then(() => {
        aSettled = true;
      });

      pipeline.pending[2].resolve();
      await Promise.all(invocationC.promises);
      pipeline.pending[1].resolve();
      await Promise.all(invocationB.promises);

      await flushMicrotasks();
      expect(aSettled).toBe(false);

      pipeline.pending[0].resolve();
      await Promise.all(invocationA.promises);
      expect(aSettled).toBe(true);
    }
  );

  it('sends a batch of records in one waitUntil-owned send', async () => {
    const pipeline = makeDeferredPipeline();
    const invocation = collectWaitUntil();

    scheduleStreamSendBatch(pipeline, 'api_metrics', [{ id: 1 }, { id: 2 }], invocation.waitUntil);
    await flushMicrotasks();

    expect(pipeline.send).toHaveBeenCalledTimes(1);
    expect(pipeline.send.mock.calls[0][0]).toEqual([{ id: 1 }, { id: 2 }]);
    expect(invocation.promises).toHaveLength(1);
    let settled = false;
    void invocation.promises[0].then(() => {
      settled = true;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);

    pipeline.pending[0].resolve();
    await Promise.all(invocation.promises);
    expect(settled).toBe(true);
  });

  it('keeps the waitUntil promise pending until the send settles', async () => {
    let resolveSend!: () => void;
    const pipeline = {
      send: vi.fn(
        (_records: unknown[]) =>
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
    await flushMicrotasks();

    expect(pipeline.send).toHaveBeenCalledTimes(1);
    expect(pipeline.send.mock.calls[0][0]).toEqual([{ id: 1 }]);
    expect(settled).toBe(false);

    resolveSend();
    await Promise.all(promises);
    expect(settled).toBe(true);
  });

  it('sends each record in its own single-record send', async () => {
    const pipeline = makePipeline();
    const { promises, waitUntil } = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 1 }, waitUntil);
    scheduleStreamSend(pipeline, 'api_metrics', { id: 2 }, waitUntil);
    scheduleStreamSend(pipeline, 'api_metrics', { id: 3 }, waitUntil);
    await Promise.all(promises);

    expect(pipeline.send).toHaveBeenCalledTimes(3);
    expect(pipeline.send.mock.calls.map(call => call[0])).toEqual([
      [{ id: 1 }],
      [{ id: 2 }],
      [{ id: 3 }],
    ]);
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
    await flushMicrotasks();
    expect(settled).toBe(false);

    rejectSend(new Error('stream unavailable for user_123'));
    await Promise.all(promises);
    expect(settled).toBe(true);

    expect(errorLog).toHaveBeenCalledTimes(1);
    const logged = errorLog.mock.calls[0][0] as string;
    expect(logged).not.toContain('user_123');
    expect(logged).not.toContain('stream unavailable');
    expect(JSON.parse(logged)).toMatchObject({
      event: 'o11y_metrics_export_failed',
      stream: 'session_metrics',
      durationMs: expect.any(Number),
      errorClass: 'Error',
    });
  });

  it('contains a rejection so a later invocation exports immediately', async () => {
    const pipeline = makeDeferredPipeline();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = collectWaitUntil();
    const second = collectWaitUntil();

    scheduleStreamSend(pipeline, 'api_metrics', { id: 1 }, first.waitUntil);
    await flushMicrotasks();
    pipeline.pending[0].reject(new TypeError('stalled'));
    await Promise.all(first.promises);

    scheduleStreamSend(pipeline, 'api_metrics', { id: 2 }, second.waitUntil);
    await flushMicrotasks();
    expect(pipeline.send).toHaveBeenCalledTimes(2);
    expect(pipeline.send.mock.calls[1][0]).toEqual([{ id: 2 }]);

    pipeline.pending[1].resolve();
    await Promise.all(second.promises);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it('logs a slow send once when the send remains pending at the threshold', async () => {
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
