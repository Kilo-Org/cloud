import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NonByteStreamChunkError,
  readBoundedBody,
  readBoundedStream,
  type BoundedBodyReadResult,
} from './bounded-stream-reader';

function fromChunks(chunks: number[][], cancel = vi.fn()) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk));
    },
    cancel,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('readBoundedStream', () => {
  it.each(['resolve', 'reject'] as const)(
    'returns overflow and releases the lock before deferred cancellation can %s',
    async outcome => {
      const cleanup = Promise.withResolvers<void>();
      const cancel = vi.fn(() => cleanup.promise);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stream = fromChunks([[1, 2], [3]], cancel);
      let result: Awaited<ReturnType<typeof readBoundedStream>> | undefined;
      const reading = readBoundedStream(stream, 2).then(value => {
        result = value;
      });
      try {
        await vi.waitFor(() => expect(result).toEqual({ ok: false, reason: 'too_large' }));
        expect(cancel).toHaveBeenCalledExactlyOnceWith('stream exceeded ingest byte limit');
        expect(stream.locked).toBe(false);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        if (outcome === 'reject') {
          const error = new Error('sensitive cancellation details');
          error.name = 'sensitive custom error name';
          cleanup.reject(error);
        } else {
          cleanup.resolve();
        }
        await reading;
      }
      if (outcome === 'reject') {
        await vi.waitFor(() =>
          expect(warn).toHaveBeenCalledExactlyOnceWith('bounded stream cancellation failed', {
            error_name: 'Error',
          })
        );
      } else {
        expect(warn).not.toHaveBeenCalled();
      }
    }
  );

  it('cancels immediate overflow once and releases its lock', async () => {
    const cancel = vi.fn();
    const stream = fromChunks([[1, 2, 3]], cancel);
    await expect(readBoundedStream(stream, 2)).resolves.toEqual({ ok: false, reason: 'too_large' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('concatenates chunks in order at the exact byte cap', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of [[0, 255], [], [17, 42, 128]])
          controller.enqueue(Uint8Array.from(chunk));
        controller.close();
      },
      cancel,
    });
    await expect(readBoundedStream(stream, 5)).resolves.toEqual({
      ok: true,
      bytes: Uint8Array.from([0, 255, 17, 42, 128]),
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it('propagates read errors and releases its lock', async () => {
    const error = new Error('synthetic read failure');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(error);
      },
    });
    await expect(readBoundedStream(stream, 2)).rejects.toBe(error);
    expect(stream.locked).toBe(false);
  });

  it('rejects a non-byte chunk and cancels the rest of the stream', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue('not a byte buffer');
      },
      cancel,
    });
    const failure = await readBoundedStream(stream, 2).catch(error => error);
    expect(failure).toBeInstanceOf(NonByteStreamChunkError);
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).toHaveProperty('message', 'Expected a byte stream');
    expect(cancel).toHaveBeenCalledExactlyOnceWith('stream yielded non-byte chunk');
    expect(stream.locked).toBe(false);
  });
});

describe('readBoundedBody', () => {
  it('returns the exact bytes with empty chunks interleaved', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of [[], [1, 2], [], [3], []]) {
          controller.enqueue(Uint8Array.from(chunk));
        }
        controller.close();
      },
    });
    await expect(readBoundedBody(stream, 5)).resolves.toEqual({
      ok: true,
      bytes: Uint8Array.from([1, 2, 3]),
    });
  });

  it('answers too_large, timeout, aborted, and failed without rejecting', async () => {
    const overflowing = fromChunks([[1, 2, 3]]);
    await expect(readBoundedBody(overflowing, 2)).resolves.toEqual({
      ok: false,
      reason: 'too_large',
    });
    expect(overflowing.locked).toBe(false);

    const corrupt = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('synthetic read failure'));
      },
    });
    await expect(readBoundedBody(corrupt, 2)).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(corrupt.locked).toBe(false);

    const nonBytes = new ReadableStream({
      start(controller) {
        controller.enqueue('not a byte buffer');
        controller.close();
      },
    });
    await expect(readBoundedBody(nonBytes, 2)).resolves.toEqual({
      ok: false,
      reason: 'failed',
    });
  });

  it('answers timeout when the deadline passes and cancels the stream', async () => {
    vi.useFakeTimers();
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    const stalled = new ReadableStream<Uint8Array>({ start() {}, cancel });
    let result: BoundedBodyReadResult | undefined;
    const reading = readBoundedBody(stalled, 5, { deadlineMs: 1_000 }).then(value => {
      result = value;
    });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(result).toEqual({ ok: false, reason: 'timeout' });
      expect(cancel).toHaveBeenCalledExactlyOnceWith('stream read timed out');
      expect(stalled.locked).toBe(false);
    } finally {
      cleanup.resolve();
      await reading;
    }
  });

  it.each(['timeout', 'aborted'])(
    'preserves %s when cancelling rejects the pending read',
    async reason => {
      vi.useFakeTimers();
      const pending = Promise.withResolvers<ReadableStreamReadResult<Uint8Array>>();
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          pending.reject(new Error('read cancelled'));
        },
      });
      const reader = stream.getReader();
      vi.spyOn(stream, 'getReader').mockReturnValue(reader);
      vi.spyOn(reader, 'read').mockReturnValue(pending.promise);
      const controller = new AbortController();
      const reading = readBoundedBody(stream, 5, {
        deadlineMs: 1_000,
        signal: controller.signal,
      });

      if (reason === 'timeout') await vi.advanceTimersByTimeAsync(1_000);
      else controller.abort();

      await expect(reading).resolves.toEqual({ ok: false, reason });
      expect(stream.locked).toBe(false);
    }
  );

  it('answers timeout before the first chunk when deadlineMs is 0 on a buffered stream', async () => {
    const cancel = vi.fn();
    const stream = fromChunks([[1, 2]], cancel);
    await expect(readBoundedBody(stream, 5, { deadlineMs: 0 })).resolves.toEqual({
      ok: false,
      reason: 'timeout',
    });
    expect(cancel).toHaveBeenCalledExactlyOnceWith('stream read timed out');
    expect(stream.locked).toBe(false);
  });

  it('answers timeout during a flood of empty chunks once the deadline passes', async () => {
    const startedAt = 1_000;
    let offsetMs = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => startedAt + offsetMs);
    const cancel = vi.fn();
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls >= 3) offsetMs = 1_000;
        controller.enqueue(new Uint8Array(0));
      },
      cancel,
    });
    await expect(readBoundedBody(stream, 5, { deadlineMs: 1_000 })).resolves.toEqual({
      ok: false,
      reason: 'timeout',
    });
    expect(cancel).toHaveBeenCalledExactlyOnceWith('stream read timed out');
    expect(stream.locked).toBe(false);
  });

  it('does not overflow setTimeout when deadlineMs exceeds 32-bit timer max', async () => {
    vi.useFakeTimers();
    let emit!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        emit = () => {
          controller.enqueue(Uint8Array.from([1, 2, 3]));
          controller.close();
        };
      },
    });
    const reading = readBoundedBody(stream, 5, { deadlineMs: 3_000_000_000 });
    await vi.advanceTimersByTimeAsync(2_147_483_647);
    emit();
    await expect(reading).resolves.toEqual({
      ok: true,
      bytes: new Uint8Array([1, 2, 3]),
    });
  });

  it('answers aborted for a pre-aborted and a mid-read aborting signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const preAbortedCancel = vi.fn();
    const preAborted = fromChunks([[1]], preAbortedCancel);
    await expect(readBoundedBody(preAborted, 5, { signal: controller.signal })).resolves.toEqual({
      ok: false,
      reason: 'aborted',
    });
    expect(preAbortedCancel).toHaveBeenCalledExactlyOnceWith('stream read aborted');
    expect(preAborted.locked).toBe(false);

    const midRead = new AbortController();
    const cancel = vi.fn();
    const stalled = new ReadableStream<Uint8Array>({ start() {}, cancel });
    const reading = readBoundedBody(stalled, 5, { signal: midRead.signal });
    midRead.abort();
    await expect(reading).resolves.toEqual({ ok: false, reason: 'aborted' });
    expect(cancel).toHaveBeenCalledExactlyOnceWith('stream read aborted');
    expect(stalled.locked).toBe(false);
  });
});
