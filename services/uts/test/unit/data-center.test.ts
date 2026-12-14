import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataCenter } from '../../src/dos/data-center';

const TRACE = 'fl=1\ncolo=FRA\nloc=DE\n';

function response(status: number, text: () => Promise<string>) {
  const cancel = vi.fn(async () => undefined);
  const body = { cancel } as unknown as ReadableStream<Uint8Array>;
  return { response: { status, text, body } as unknown as Response, cancel };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('dataCenter', () => {
  it('reads the colo of a 200 trace and cancels its timer', async () => {
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const { response: ok } = response(200, async () => TRACE);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok);
    expect(await dataCenter()).toBe('FRA');
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    expect(clear).toHaveBeenCalled();
  });

  it('cancels the body and answers null on a non-200 trace', async () => {
    const { response: refused, cancel } = response(503, async () => TRACE);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(refused);
    expect(await dataCenter()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels the body and answers null when reading the trace fails', async () => {
    const { response: broken, cancel } = response(200, async () => {
      throw new Error('stream reset');
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(broken);
    expect(await dataCenter()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('aborts a hung trace at 2 seconds through its own controller', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      return promise;
    });
    const pending = dataCenter();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toBeNull();
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
