import { describe, expect, it, vi } from 'vitest';
import { consumeBoundedRequestBodyBytes } from './bounded-request-body.js';

function streamRequest(body: ReadableStream<Uint8Array>, headers?: Record<string, string>) {
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    ...(headers ? { headers } : {}),
    body,
    duplex: 'half',
  };
  return new Request('https://api.github.com/graphql', init);
}

describe('consumeBoundedRequestBodyBytes', () => {
  it('rejects a declared Content-Length above maxBytes before reading the stream', async () => {
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    });
    const request = streamRequest(new ReadableStream<Uint8Array>({ pull }), {
      'Content-Length': '1025',
    });

    await expect(consumeBoundedRequestBodyBytes(request, 1024)).resolves.toBeUndefined();
    expect(pull).not.toHaveBeenCalled();
  });

  it('rejects malformed Content-Length headers before reading the stream', async () => {
    const pull = vi.fn();
    const request = streamRequest(new ReadableStream<Uint8Array>({ pull }), {
      'Content-Length': '-5',
    });

    await expect(consumeBoundedRequestBodyBytes(request, 1024)).resolves.toBeUndefined();
    expect(pull).not.toHaveBeenCalled();
  });

  it('does not allocate buffers for a lying Content-Length short body', async () => {
    const allocatedSizes: number[] = [];
    const OriginalUint8Array = globalThis.Uint8Array;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new OriginalUint8Array([0x7b]));
        controller.close();
      },
    });
    const request = streamRequest(stream, { 'Content-Length': String(6 * 1024 * 1024) });
    globalThis.Uint8Array = new Proxy(OriginalUint8Array, {
      construct(target, args, newTarget) {
        if (typeof args[0] === 'number') allocatedSizes.push(args[0]);
        return Reflect.construct(target, args, newTarget);
      },
    });
    try {
      await expect(
        consumeBoundedRequestBodyBytes(request, 6 * 1024 * 1024)
      ).resolves.toBeUndefined();
    } finally {
      globalThis.Uint8Array = OriginalUint8Array;
    }
    expect(allocatedSizes).toEqual([]);
  });

  it('rejects a body longer than its declared Content-Length', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        controller.enqueue(new Uint8Array(5));
        controller.close();
      },
    });
    const request = streamRequest(stream, { 'Content-Length': '10' });
    await expect(consumeBoundedRequestBodyBytes(request, 1024)).resolves.toBeUndefined();
  });

  it('assembles multi-chunk bodies in one exact-sized allocation', async () => {
    const OriginalUint8Array = globalThis.Uint8Array;
    const chunks = [
      new OriginalUint8Array(30 * 1024).fill(1),
      new OriginalUint8Array(40 * 1024).fill(2),
      new OriginalUint8Array(20 * 1024).fill(3),
    ];
    const payloadBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const allocations: number[] = [];
    const originalSet = OriginalUint8Array.prototype.set;
    const originalSlice = OriginalUint8Array.prototype.slice;
    let copiedBytes = 0;
    OriginalUint8Array.prototype.set = function (
      this: Uint8Array,
      ...args: Parameters<Uint8Array['set']>
    ) {
      const source = args[0] as ArrayLike<number> & { byteLength?: number };
      if (typeof source.byteLength === 'number') copiedBytes += source.byteLength;
      return originalSet.apply(this, args);
    };
    OriginalUint8Array.prototype.slice = function (
      this: Uint8Array,
      start?: number,
      end?: number
    ): Uint8Array<ArrayBuffer> {
      const sliced = originalSlice.call(this, start, end);
      copiedBytes += sliced.byteLength;
      return sliced as Uint8Array<ArrayBuffer>;
    };
    globalThis.Uint8Array = new Proxy(OriginalUint8Array, {
      construct(target, args, newTarget) {
        if (typeof args[0] === 'number') allocations.push(args[0]);
        return Reflect.construct(target, args, newTarget);
      },
    });
    let result: Uint8Array | undefined;
    try {
      result = await consumeBoundedRequestBodyBytes(streamRequest(stream), 6 * 1024 * 1024);
    } finally {
      globalThis.Uint8Array = OriginalUint8Array;
      OriginalUint8Array.prototype.set = originalSet;
      OriginalUint8Array.prototype.slice = originalSlice;
    }
    expect(allocations).toEqual([payloadBytes]);
    expect(copiedBytes).toBe(payloadBytes);
    expect(result?.byteLength).toBe(payloadBytes);
    expect(result?.buffer.byteLength).toBe(payloadBytes);
    expect(result?.slice(0, chunks[0].byteLength)).toEqual(chunks[0]);
    expect(
      result?.slice(chunks[0].byteLength, chunks[0].byteLength + chunks[1].byteLength)
    ).toEqual(chunks[1]);
    expect(result?.slice(chunks[0].byteLength + chunks[1].byteLength)).toEqual(chunks[2]);
  });

  it('returns exact-backed single chunks directly and trims subarray views', async () => {
    const OriginalUint8Array = globalThis.Uint8Array;
    const exactChunk = OriginalUint8Array.from([1, 2, 3, 4]);
    const allocations: number[] = [];
    globalThis.Uint8Array = new Proxy(OriginalUint8Array, {
      construct(target, args, newTarget) {
        if (typeof args[0] === 'number') allocations.push(args[0]);
        return Reflect.construct(target, args, newTarget);
      },
    });
    let exactResult: Uint8Array | undefined;
    let viewResult: Uint8Array | undefined;
    const backing = OriginalUint8Array.from([0, 1, 2, 3, 4, 5]);
    const view = backing.subarray(1, 5);
    try {
      exactResult = await consumeBoundedRequestBodyBytes(
        streamRequest(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(exactChunk);
              controller.close();
            },
          })
        ),
        1024
      );
      expect(allocations).toEqual([]);
      expect(exactResult).toBe(exactChunk);

      viewResult = await consumeBoundedRequestBodyBytes(
        streamRequest(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(view);
              controller.close();
            },
          })
        ),
        1024
      );
    } finally {
      globalThis.Uint8Array = OriginalUint8Array;
    }
    expect(viewResult).toEqual(view);
    expect(viewResult?.byteLength).toBe(4);
    expect(viewResult?.buffer.byteLength).toBe(4);
  });

  it('returns plain Uint8Array buffers for single-chunk Node Buffer inputs', async () => {
    const pooled = Buffer.from([9, 1, 2, 3, 4, 9]);
    const exactBuffer = Buffer.allocUnsafeSlow(4);
    exactBuffer.set([5, 6, 7, 8]);

    for (const [chunk, expectCopied] of [
      [pooled.subarray(1, 5), true],
      [exactBuffer, false],
    ] as const) {
      const result = await consumeBoundedRequestBodyBytes(
        streamRequest(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(chunk);
              controller.close();
            },
          })
        ),
        1024
      );
      expect(result).toBeDefined();
      expect(Object.getPrototypeOf(result)).toBe(Uint8Array.prototype);
      expect(result?.byteOffset).toBe(0);
      expect(result?.byteLength).toBe(chunk.byteLength);
      expect(result?.buffer.byteLength).toBe(chunk.byteLength);
      if (expectCopied) expect(result?.buffer).not.toBe(chunk.buffer);
      expect(Array.from(result ?? [])).toEqual(Array.from(chunk));
    }
  });

  it('returns an exact empty buffer for empty streams with zero or absent Content-Length', async () => {
    const OriginalUint8Array = globalThis.Uint8Array;
    for (const headers of [undefined, { 'Content-Length': '0' }]) {
      const allocations: number[] = [];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
      globalThis.Uint8Array = new Proxy(OriginalUint8Array, {
        construct(target, args, newTarget) {
          if (typeof args[0] === 'number') allocations.push(args[0]);
          return Reflect.construct(target, args, newTarget);
        },
      });
      let result: Uint8Array | undefined;
      try {
        result = await consumeBoundedRequestBodyBytes(streamRequest(stream, headers), 1024);
      } finally {
        globalThis.Uint8Array = OriginalUint8Array;
      }
      expect(allocations).toEqual([0]);
      expect(result?.byteLength).toBe(0);
      expect(result?.buffer.byteLength).toBe(0);
    }
  });

  it('stops reading and cancels the body when the caller aborts', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const cancel = vi.fn();
      const request = streamRequest(
        new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<never>(() => {});
          },
          cancel,
        })
      );
      const pending = consumeBoundedRequestBodyBytes(request, 1024, 30_000, controller.signal);
      controller.abort(new Error('caller aborted body read'));
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      const stoppedWithoutDeadline = settled;
      if (!stoppedWithoutDeadline) {
        await vi.advanceTimersByTimeAsync(30_001);
        await pending;
      }
      await pending;
      await Promise.resolve();
      expect(stoppedWithoutDeadline).toBe(true);
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns undefined when abort races with an already-buffered next chunk', async () => {
    const controller = new AbortController();
    let pulls = 0;
    const request = streamRequest(
      new ReadableStream<Uint8Array>({
        pull(streamController) {
          pulls += 1;
          if (pulls === 1) {
            streamController.enqueue(new Uint8Array([1]));
            return;
          }
          controller.abort(new Error('caller aborted between chunks'));
          streamController.enqueue(new Uint8Array([2]));
          streamController.close();
        },
      })
    );

    await expect(
      consumeBoundedRequestBodyBytes(request, 1024, 30_000, controller.signal)
    ).resolves.toBeUndefined();
  });
});
