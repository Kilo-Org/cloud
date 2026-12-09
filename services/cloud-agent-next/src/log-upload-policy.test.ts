import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOG_UPLOAD_BODY_TIMEOUT_MS,
  LOG_UPLOAD_MAX_WINDOW_BYTES,
  LOG_UPLOAD_MAX_WINDOW_REQUESTS,
  LOG_UPLOAD_WINDOW_MS,
  readLogUploadBody,
  reserveLogUploadBudget,
} from './log-upload-policy.js';

afterEach(() => vi.useRealTimers());

const BUDGET_KEY = 'log_upload_budget';
const MIB = 1024 * 1024;

function budgetStorage(seed?: unknown) {
  const values = new Map<string, unknown>();
  if (seed !== undefined) values.set(BUDGET_KEY, seed);
  const transaction = async <T>(
    fn: (tx: {
      get: (key: string) => Promise<unknown>;
      put: (key: string, value: unknown) => Promise<void>;
    }) => Promise<T>
  ): Promise<T> =>
    fn({
      get: async key => structuredClone(values.get(key)),
      put: async (key, value) => {
        values.set(key, structuredClone(value));
      },
    });
  return { storage: { transaction } as unknown as DurableObjectStorage, values };
}

function request(body: ReadableStream<Uint8Array>): Request {
  return new Request('https://logs.example/upload', {
    method: 'PUT',
    body,
    duplex: 'half',
  } as RequestInit);
}

describe('bounded log body', () => {
  it('retains all bytes at the exact limit', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3]));
        controller.close();
      },
    });
    expect(await readLogUploadBody(request(body), 3)).toEqual(new Uint8Array([1, 2, 3]));
  });
  it('rejects overflow without waiting for a guest cancellation promise', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
      },
      cancel,
    });
    await expect(readLogUploadBody(request(body), 3)).rejects.toMatchObject({ status: 413 });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('times out a sender that never sends EOF', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({ cancel });
    const pending = readLogUploadBody(request(body), 3);
    const assertion = expect(pending).rejects.toMatchObject({ status: 408 });
    await vi.advanceTimersByTimeAsync(LOG_UPLOAD_BODY_TIMEOUT_MS);
    await assertion;
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('does not extend the total deadline when bytes keep arriving', async () => {
    vi.useFakeTimers();
    let send: ((value: Uint8Array) => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        send = value => controller.enqueue(value);
      },
    });
    const pending = readLogUploadBody(request(body), 100);
    const assertion = expect(pending).rejects.toMatchObject({ status: 408 });
    for (let n = 0; n < 3; n++) {
      send?.(new Uint8Array([1]));
      await vi.advanceTimersByTimeAsync(LOG_UPLOAD_BODY_TIMEOUT_MS / 3);
    }
    await assertion;
  });
});

describe('log upload rate window', () => {
  const NOW = 1_000_000_000;
  const scope = 'allocation-1';

  it('starts a new window from a legacy row without a start time', async () => {
    const f = budgetStorage({ scope, bytes: MIB, requests: LOG_UPLOAD_MAX_WINDOW_REQUESTS });
    expect(await reserveLogUploadBudget(f.storage, scope, 5, NOW)).toBe(true);
    expect(f.values.get(BUDGET_KEY)).toEqual({
      scope,
      bytes: 5,
      requests: 1,
      windowStartedAt: NOW,
    });
  });

  it('keeps counting inside the window and refuses at the request cap', async () => {
    const f = budgetStorage({
      scope,
      bytes: 10,
      requests: LOG_UPLOAD_MAX_WINDOW_REQUESTS - 1,
      windowStartedAt: NOW,
    });
    expect(await reserveLogUploadBudget(f.storage, scope, 7, NOW + 1)).toBe(true);
    expect(f.values.get(BUDGET_KEY)).toMatchObject({
      bytes: 17,
      requests: LOG_UPLOAD_MAX_WINDOW_REQUESTS,
      windowStartedAt: NOW,
    });
    expect(await reserveLogUploadBudget(f.storage, scope, 1, NOW + 2)).toBe(false);
  });

  it('refuses a reservation that would exceed the window byte cap', async () => {
    const f = budgetStorage({
      scope,
      bytes: LOG_UPLOAD_MAX_WINDOW_BYTES - 2,
      requests: 1,
      windowStartedAt: NOW,
    });
    expect(await reserveLogUploadBudget(f.storage, scope, 3, NOW)).toBe(false);
    expect(await reserveLogUploadBudget(f.storage, scope, 2, NOW)).toBe(true);
  });

  it('rolls over to a fresh window after an hour', async () => {
    const f = budgetStorage({
      scope,
      bytes: LOG_UPLOAD_MAX_WINDOW_BYTES,
      requests: LOG_UPLOAD_MAX_WINDOW_REQUESTS,
      windowStartedAt: NOW,
    });
    expect(await reserveLogUploadBudget(f.storage, scope, 4, NOW + LOG_UPLOAD_WINDOW_MS)).toBe(
      true
    );
    expect(f.values.get(BUDGET_KEY)).toMatchObject({
      bytes: 4,
      requests: 1,
      windowStartedAt: NOW + LOG_UPLOAD_WINDOW_MS,
    });
  });

  it('keeps one window per allocation', async () => {
    const f = budgetStorage({
      scope: 'other-allocation',
      bytes: LOG_UPLOAD_MAX_WINDOW_BYTES,
      requests: LOG_UPLOAD_MAX_WINDOW_REQUESTS,
      windowStartedAt: NOW,
    });
    expect(await reserveLogUploadBudget(f.storage, scope, 1, NOW)).toBe(true);
  });

  it('never refuses the wrapper cadence across a simulated twelve hours', async () => {
    const f = budgetStorage();
    let at = NOW;
    for (let hour = 0; hour < 12; hour++) {
      for (let n = 0; n < 120; n++) {
        expect(await reserveLogUploadBudget(f.storage, scope, 8 * MIB, at)).toBe(true);
      }
      for (let n = 0; n < 720; n++) {
        expect(await reserveLogUploadBudget(f.storage, scope, 256 * 1024, at)).toBe(true);
      }
      at += LOG_UPLOAD_WINDOW_MS;
    }
  });
});
