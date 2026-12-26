/* eslint-disable require-await, @typescript-eslint/require-await -- the fake outbox module factories settle without await */
/* eslint-disable max-lines -- the key-reuse, write-helper, load-gating, and key-preservation suites share one harness in this file */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { type OutboxRow } from '@/lib/persist/mutation-outbox';
import {
  __resetMutationOutboxStoreForTests,
  type OutboxWriteResult,
  writeMutationOutboxSafeRetry,
} from './mutation-outbox-store';
import { useMutationOutbox } from './use-mutation-outbox';

const identityMock = vi.hoisted<{
  value: { userId: string | undefined; isLoading: boolean };
}>(() => ({
  value: { userId: undefined, isLoading: false },
}));

const listOutboxRowsMock = vi.hoisted(() => vi.fn(async (): Promise<OutboxRow[] | null> => []));
const writeOutboxRowMock = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
const removeOutboxRowMock = vi.hoisted(() => vi.fn(async (): Promise<boolean> => true));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => identityMock.value,
}));

vi.mock('@/lib/persist/mutation-outbox', () => ({
  listOutboxRows: listOutboxRowsMock,
  writeOutboxRow: writeOutboxRowMock,
  removeOutboxRow: removeOutboxRowMock,
}));

type OutboxResult = ReturnType<typeof useMutationOutbox>;

function safeRetryRow(overrides: Partial<OutboxRow> = {}): OutboxRow {
  return {
    taxonomy: 'safe-retry',
    operationKey: 'op-key-1',
    fingerprint: 'fp-1',
    input: { prompt: 'hello' },
    ...overrides,
  };
}

function Harness({ resultRef }: { resultRef: { current: OutboxResult | null } }): null {
  const result = useMutationOutbox();
  resultRef.current = result;
  return null;
}

function mountOutbox(): {
  resultRef: { current: OutboxResult | null };
  rerender: () => void;
  unmount: () => void;
} {
  const resultRef: { current: OutboxResult | null } = { current: null };
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  act(() => {
    renderer = TestRenderer.create(createElement(Harness, { resultRef }));
  });
  return {
    resultRef,
    rerender: () => {
      act(() => {
        renderer?.update(createElement(Harness, { resultRef }));
      });
    },
    unmount: () => {
      act(() => {
        renderer?.unmount();
      });
    },
  };
}

function requireResult(resultRef: { current: OutboxResult | null }): OutboxResult {
  const result = resultRef.current;
  if (result === null) {
    throw new Error('useMutationOutbox did not run');
  }
  return result;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolveFn: ((value: T) => void) | undefined = undefined;
  const promise = new Promise<T>(resolve => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve: (value: T) => {
      resolveFn?.(value);
    },
  };
}

beforeEach(() => {
  __resetMutationOutboxStoreForTests();
  vi.clearAllMocks();
  identityMock.value = { userId: 'u1', isLoading: false };
  listOutboxRowsMock.mockResolvedValue([]);
  writeOutboxRowMock.mockResolvedValue(undefined);
  removeOutboxRowMock.mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useMutationOutbox key reuse', () => {
  it('reuses a stored safe-retry key for a matching fingerprint on launch', async () => {
    listOutboxRowsMock.mockResolvedValue([safeRetryRow({ fingerprint: 'fp-1' })]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    expect(requireResult(resultRef).getStoredOperationKey('fp-1')).toBe('op-key-1');
  });

  it('returns null for a fingerprint with no stored row', async () => {
    listOutboxRowsMock.mockResolvedValue([]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    expect(requireResult(resultRef).getStoredOperationKey('fp-1')).toBeNull();
  });

  it('never contributes a key from a reconcile-first row (no auto-replay)', async () => {
    listOutboxRowsMock.mockResolvedValue([
      safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first' }),
    ]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    const result = requireResult(resultRef);
    expect(result.getStoredOperationKey('fp-1')).toBeNull();
    expect(result.needsReconcile).toEqual([
      safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first' }),
    ]);
  });

  it('surfaces reconcile-first rows as needs-reconcile and excludes safe-retry rows', async () => {
    listOutboxRowsMock.mockResolvedValue([
      safeRetryRow({ fingerprint: 'fp-safe' }),
      safeRetryRow({ fingerprint: 'fp-reconcile', taxonomy: 'reconcile-first' }),
    ]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    const result = requireResult(resultRef);
    expect(result.needsReconcile.map(r => r.fingerprint)).toEqual(['fp-reconcile']);
  });
});

describe('useMutationOutbox write helpers', () => {
  it('writeSafeRetry forces the safe-retry taxonomy', async () => {
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    await act(async () => {
      await requireResult(resultRef).writeSafeRetry({
        operationKey: 'op-key-1',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
    });

    expect(writeOutboxRowMock).toHaveBeenCalledWith('u1', {
      taxonomy: 'safe-retry',
      operationKey: 'op-key-1',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
  });

  it('writeReconcileFirst forces the reconcile-first taxonomy and records the scope', async () => {
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    await act(async () => {
      await requireResult(resultRef).writeReconcileFirst({
        operationKey: 'op-key-1',
        fingerprint: 'fp-1',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
    });

    expect(writeOutboxRowMock).toHaveBeenCalledWith('u1', {
      taxonomy: 'reconcile-first',
      operationKey: 'op-key-1',
      fingerprint: 'fp-1',
      scope: 'personal',
      input: { repoFullName: 'kilo/repo' },
    });
  });

  it('remove delegates to removeOutboxRow', async () => {
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    await act(async () => {
      await requireResult(resultRef).remove('fp-1');
    });
    expect(removeOutboxRowMock).toHaveBeenCalledWith('u1', 'fp-1');
  });

  it('keeps a reconcile-first row visible when the durable delete fails', async () => {
    listOutboxRowsMock.mockResolvedValue([
      safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first', scope: 'personal' }),
    ]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(resultRef).needsReconcile.map(r => r.fingerprint)).toEqual(['fp-1']);

    removeOutboxRowMock.mockResolvedValue(false);
    let removed = true;
    await act(async () => {
      removed = await requireResult(resultRef).remove('fp-1');
    });

    expect(removed).toBe(false);
    expect(requireResult(resultRef).needsReconcile.map(r => r.fingerprint)).toEqual(['fp-1']);
  });

  it('drops a reconcile-first row once the durable delete commits', async () => {
    listOutboxRowsMock.mockResolvedValue([
      safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first', scope: 'personal' }),
    ]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(resultRef).needsReconcile.map(r => r.fingerprint)).toEqual(['fp-1']);

    removeOutboxRowMock.mockResolvedValue(true);
    let removed = false;
    await act(async () => {
      removed = await requireResult(resultRef).remove('fp-1');
    });

    expect(removed).toBe(true);
    expect(requireResult(resultRef).needsReconcile).toEqual([]);
  });

  it('no-ops every write and remove when the userId is unknown', async () => {
    identityMock.value = { userId: undefined, isLoading: false };
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    const result = requireResult(resultRef);
    await result.writeSafeRetry({ operationKey: 'k', fingerprint: 'fp', input: null });
    await result.writeReconcileFirst({
      operationKey: 'k',
      fingerprint: 'fp',
      scope: 'personal',
      input: null,
    });
    let removed = true;
    await act(async () => {
      removed = await result.remove('fp');
    });

    expect(removed).toBe(false);
    expect(writeOutboxRowMock).not.toHaveBeenCalled();
    expect(removeOutboxRowMock).not.toHaveBeenCalled();
  });
});

describe('useMutationOutbox load gating', () => {
  it('is not loaded until the launch load settles', async () => {
    const load = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => load.promise);
    const { resultRef } = mountOutbox();

    expect(requireResult(resultRef).loaded).toBe(false);

    await act(async () => {
      load.resolve([safeRetryRow({ fingerprint: 'fp-1' })]);
    });
    await flushMicrotasks();

    expect(requireResult(resultRef).loaded).toBe(true);
    expect(requireResult(resultRef).getStoredOperationKey('fp-1')).toBe('op-key-1');
  });

  it('whenLoaded resolves once the load settles, then the stored key is readable', async () => {
    const load = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => load.promise);
    const { resultRef } = mountOutbox();

    const result = requireResult(resultRef);
    const waiter = result.whenLoaded();

    await act(async () => {
      load.resolve([safeRetryRow({ fingerprint: 'fp-1' })]);
    });
    await flushMicrotasks();
    await waiter;

    expect(result.getStoredOperationKey('fp-1')).toBe('op-key-1');
  });

  it('reports a failed read instead of passing it off as no stored rows', async () => {
    listOutboxRowsMock.mockResolvedValue(null);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    await expect(requireResult(resultRef).whenLoaded()).resolves.toBe(false);
  });

  it('re-reads the store on a whenLoaded retry after a failed read', async () => {
    listOutboxRowsMock.mockResolvedValue(null);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    const result = requireResult(resultRef);
    await expect(result.whenLoaded()).resolves.toBe(false);

    listOutboxRowsMock.mockResolvedValue([safeRetryRow({ fingerprint: 'fp-1' })]);
    await act(async () => {
      await expect(result.whenLoaded()).resolves.toBe(true);
    });

    expect(requireResult(resultRef).getStoredOperationKey('fp-1')).toBe('op-key-1');
  });

  it('never releases waiters on a superseded load (identity changed mid-load)', async () => {
    const staleLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => staleLoad.promise);
    const { resultRef, rerender } = mountOutbox();

    // The identity flips before the first load settles, so its rows belong to
    // the previous user and must apply to nothing.
    const freshLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => freshLoad.promise);
    identityMock.value = { userId: 'u2', isLoading: false };
    rerender();

    await act(async () => {
      staleLoad.resolve([safeRetryRow({ fingerprint: 'fp-stale' })]);
    });
    await flushMicrotasks();

    expect(requireResult(resultRef).loaded).toBe(false);
    expect(requireResult(resultRef).getStoredOperationKey('fp-stale')).toBeNull();

    await act(async () => {
      freshLoad.resolve([safeRetryRow({ fingerprint: 'fp-fresh' })]);
    });
    await flushMicrotasks();

    expect(requireResult(resultRef).loaded).toBe(true);
    expect(requireResult(resultRef).getStoredOperationKey('fp-fresh')).toBe('op-key-1');
  });

  it('is loaded immediately when the identity resolves to no user', async () => {
    identityMock.value = { userId: undefined, isLoading: false };
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    expect(requireResult(resultRef).loaded).toBe(true);
  });

  it('is not loaded while the identity is still resolving', async () => {
    identityMock.value = { userId: undefined, isLoading: true };
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    expect(requireResult(resultRef).loaded).toBe(false);
  });
});

describe('useMutationOutbox key preservation and reconcile list', () => {
  it('preserves a stored safe-retry key instead of overwriting it with a fresh key', async () => {
    listOutboxRowsMock.mockResolvedValue([
      safeRetryRow({ fingerprint: 'fp-1', operationKey: 'stored-key' }),
    ]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    let written: OutboxWriteResult | null = null;
    await act(async () => {
      written = await requireResult(resultRef).writeSafeRetry({
        operationKey: 'fresh-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
    });

    expect(written).toEqual({ ok: true, operationKey: 'stored-key' });
    expect(writeOutboxRowMock).toHaveBeenCalledWith('u1', {
      taxonomy: 'safe-retry',
      operationKey: 'stored-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
  });

  it('uses the passed key when no stored row exists', async () => {
    listOutboxRowsMock.mockResolvedValue([]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    let written: OutboxWriteResult | null = null;
    await act(async () => {
      written = await requireResult(resultRef).writeSafeRetry({
        operationKey: 'fresh-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
    });

    expect(written).toEqual({ ok: true, operationKey: 'fresh-key' });
    expect(writeOutboxRowMock).toHaveBeenCalledWith('u1', {
      taxonomy: 'safe-retry',
      operationKey: 'fresh-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
  });

  it('writeReconcileFirst preserves a stored reconcile-first key instead of a fresh key', async () => {
    listOutboxRowsMock.mockResolvedValue([
      safeRetryRow({
        fingerprint: 'fp-1',
        taxonomy: 'reconcile-first',
        operationKey: 'stored-key',
        scope: 'personal',
      }),
    ]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    await act(async () => {
      await requireResult(resultRef).writeReconcileFirst({
        operationKey: 'fresh-key',
        fingerprint: 'fp-1',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
    });

    expect(writeOutboxRowMock).toHaveBeenCalledWith('u1', {
      taxonomy: 'reconcile-first',
      operationKey: 'stored-key',
      fingerprint: 'fp-1',
      scope: 'personal',
      input: { repoFullName: 'kilo/repo' },
    });
  });

  it('writeReconcileFirst uses the passed key when no stored row exists', async () => {
    listOutboxRowsMock.mockResolvedValue([]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    await act(async () => {
      await requireResult(resultRef).writeReconcileFirst({
        operationKey: 'fresh-key',
        fingerprint: 'fp-1',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
    });

    expect(writeOutboxRowMock).toHaveBeenCalledWith('u1', {
      taxonomy: 'reconcile-first',
      operationKey: 'fresh-key',
      fingerprint: 'fp-1',
      scope: 'personal',
      input: { repoFullName: 'kilo/repo' },
    });
  });

  it('remove drops the row from needsReconcile', async () => {
    listOutboxRowsMock.mockResolvedValue([
      safeRetryRow({ fingerprint: 'fp-reconcile', taxonomy: 'reconcile-first' }),
    ]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(resultRef).needsReconcile.map(r => r.fingerprint)).toEqual([
      'fp-reconcile',
    ]);

    await act(async () => {
      await requireResult(resultRef).remove('fp-reconcile');
    });

    expect(requireResult(resultRef).needsReconcile).toEqual([]);
  });

  it('refresh re-reads the rows so a settled retry drops its card', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(resultRef).needsReconcile).toEqual([]);

    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-reconcile', taxonomy: 'reconcile-first' }),
    ]);
    await act(async () => {
      requireResult(resultRef).refresh();
    });
    await flushMicrotasks();

    expect(requireResult(resultRef).needsReconcile.map(r => r.fingerprint)).toEqual([
      'fp-reconcile',
    ]);
  });
});

describe('useMutationOutbox shared snapshot', () => {
  it('shares one load and cross-instance writes across concurrently mounted hooks', async () => {
    const firstLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => firstLoad.promise);
    const first = mountOutbox();
    const second = mountOutbox();

    expect(listOutboxRowsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstLoad.resolve([]);
    });
    await flushMicrotasks();

    expect(requireResult(first.resultRef).loaded).toBe(true);
    expect(requireResult(second.resultRef).loaded).toBe(true);

    await act(async () => {
      await requireResult(first.resultRef).writeReconcileFirst({
        operationKey: 'op-reconcile',
        fingerprint: 'fp-reconcile',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
    });

    expect(requireResult(second.resultRef).needsReconcile).toEqual([
      safeRetryRow({
        taxonomy: 'reconcile-first',
        operationKey: 'op-reconcile',
        fingerprint: 'fp-reconcile',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      }),
    ]);

    await act(async () => {
      await requireResult(second.resultRef).writeSafeRetry({
        operationKey: 'op-safe',
        fingerprint: 'fp-safe',
        input: { prompt: 'hello' },
      });
    });

    expect(requireResult(first.resultRef).getStoredOperationKey('fp-safe')).toBe('op-safe');
  });

  it('preserves a key written by another instance and serializes concurrent writers', async () => {
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    const pendingWrite = deferred<undefined>();
    writeOutboxRowMock.mockImplementationOnce(async () => pendingWrite.promise);
    const firstWrite = requireResult(first.resultRef).writeSafeRetry({
      operationKey: 'key-from-first',
      fingerprint: 'fp-shared',
      input: { prompt: 'one' },
    });
    const secondWrite = requireResult(second.resultRef).writeSafeRetry({
      operationKey: 'key-from-second',
      fingerprint: 'fp-shared',
      input: { prompt: 'two' },
    });
    await flushMicrotasks();
    expect(writeOutboxRowMock).toHaveBeenCalledTimes(1);

    let firstResult: OutboxWriteResult | null = null;
    let secondResult: OutboxWriteResult | null = null;
    await act(async () => {
      pendingWrite.resolve(undefined);
      [firstResult, secondResult] = await Promise.all([firstWrite, secondWrite]);
    });

    expect(firstResult).toEqual({ ok: true, operationKey: 'key-from-first' });
    expect(secondResult).toEqual({ ok: true, operationKey: 'key-from-first' });
    expect(writeOutboxRowMock).toHaveBeenNthCalledWith(1, 'u1', {
      taxonomy: 'safe-retry',
      operationKey: 'key-from-first',
      fingerprint: 'fp-shared',
      input: { prompt: 'one' },
    });
    expect(writeOutboxRowMock).toHaveBeenNthCalledWith(2, 'u1', {
      taxonomy: 'safe-retry',
      operationKey: 'key-from-first',
      fingerprint: 'fp-shared',
      input: { prompt: 'two' },
    });
  });

  it('returns the reconcile-first key already written by another instance', async () => {
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    await act(async () => {
      await requireResult(first.resultRef).writeReconcileFirst({
        operationKey: 'key-from-first',
        fingerprint: 'fp-shared',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
    });

    let written: OutboxWriteResult | null = null;
    await act(async () => {
      written = await requireResult(second.resultRef).writeReconcileFirst({
        operationKey: 'key-from-second',
        fingerprint: 'fp-shared',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
    });

    expect(written).toEqual({ ok: true, operationKey: 'key-from-first' });
  });

  it('keeps remove durable-first across instances and blocks stale list resurrection', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first', scope: 'personal' }),
    ]);
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(second.resultRef).needsReconcile.map(r => r.fingerprint)).toEqual([
      'fp-1',
    ]);

    removeOutboxRowMock.mockResolvedValueOnce(false);
    let failedRemove = true;
    await act(async () => {
      failedRemove = await requireResult(first.resultRef).remove('fp-1');
    });
    expect(failedRemove).toBe(false);
    expect(requireResult(second.resultRef).needsReconcile.map(r => r.fingerprint)).toEqual([
      'fp-1',
    ]);

    const staleList = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => staleList.promise);
    act(() => {
      requireResult(first.resultRef).refresh();
    });

    let committedRemove = false;
    await act(async () => {
      committedRemove = await requireResult(second.resultRef).remove('fp-1');
    });
    expect(committedRemove).toBe(true);
    expect(requireResult(first.resultRef).needsReconcile).toEqual([]);
    expect(requireResult(second.resultRef).needsReconcile).toEqual([]);

    await act(async () => {
      staleList.resolve([
        safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first', scope: 'personal' }),
      ]);
    });
    await flushMicrotasks();

    expect(requireResult(first.resultRef).needsReconcile).toEqual([]);
    expect(requireResult(second.resultRef).needsReconcile).toEqual([]);
  });

  it('shares load failure and retry across concurrently mounted instances', async () => {
    listOutboxRowsMock.mockResolvedValue(null);
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    await expect(requireResult(first.resultRef).whenLoaded()).resolves.toBe(false);
    await expect(requireResult(second.resultRef).whenLoaded()).resolves.toBe(false);

    listOutboxRowsMock.mockResolvedValue([safeRetryRow({ fingerprint: 'fp-1' })]);
    await act(async () => {
      await expect(requireResult(second.resultRef).whenLoaded()).resolves.toBe(true);
    });
    await flushMicrotasks();

    expect(requireResult(first.resultRef).getStoredOperationKey('fp-1')).toBe('op-key-1');
  });

  it('keeps per-user snapshots isolated across identity changes', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-u1', operationKey: 'key-u1' }),
    ]);
    const { resultRef, rerender } = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(resultRef).getStoredOperationKey('fp-u1')).toBe('key-u1');

    const u2Load = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => u2Load.promise);
    identityMock.value = { userId: 'u2', isLoading: false };
    rerender();

    expect(requireResult(resultRef).loaded).toBe(false);
    expect(requireResult(resultRef).needsReconcile).toEqual([]);
    expect(requireResult(resultRef).getStoredOperationKey('fp-u1')).toBeNull();

    await act(async () => {
      u2Load.resolve([safeRetryRow({ fingerprint: 'fp-u2', operationKey: 'key-u2' })]);
    });
    await flushMicrotasks();

    expect(requireResult(resultRef).getStoredOperationKey('fp-u2')).toBe('key-u2');
    expect(requireResult(resultRef).getStoredOperationKey('fp-u1')).toBeNull();
  });

  it('keeps callbacks captured under one user targeting that user after an account switch', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-a', operationKey: 'key-a' }),
    ]);
    const { resultRef, rerender } = mountOutbox();
    await flushMicrotasks();
    const captured = requireResult(resultRef);

    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-b', operationKey: 'key-b' }),
    ]);
    identityMock.value = { userId: 'u2', isLoading: false };
    rerender();
    await flushMicrotasks();

    expect(captured.getStoredOperationKey('fp-b')).toBeNull();
    expect(requireResult(resultRef).getStoredOperationKey('fp-b')).toBe('key-b');

    await act(async () => {
      await captured.writeSafeRetry({
        operationKey: 'fresh-key',
        fingerprint: 'fp-a',
        input: { prompt: 'hello' },
      });
      await captured.remove('fp-a');
    });

    expect(writeOutboxRowMock).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ fingerprint: 'fp-a' })
    );
    expect(writeOutboxRowMock).not.toHaveBeenCalledWith('u2', expect.anything());
    expect(removeOutboxRowMock).toHaveBeenCalledWith('u1', 'fp-a');
  });

  it('pins callbacks captured while identity was loading to the user that settled', async () => {
    identityMock.value = { userId: undefined, isLoading: true };
    const { resultRef, rerender } = mountOutbox();
    const captured = requireResult(resultRef);

    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-a', operationKey: 'key-a' }),
    ]);
    identityMock.value = { userId: 'u1', isLoading: false };
    rerender();
    await flushMicrotasks();
    expect(captured.getStoredOperationKey('fp-a')).toBe('key-a');

    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-b', operationKey: 'key-b' }),
    ]);
    identityMock.value = { userId: 'u2', isLoading: false };
    rerender();
    await flushMicrotasks();

    await act(async () => {
      await captured.writeSafeRetry({
        operationKey: 'fresh-key',
        fingerprint: 'fp-b',
        input: { prompt: 'hello' },
      });
      await captured.remove('fp-b');
    });

    expect(writeOutboxRowMock).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ fingerprint: 'fp-b' })
    );
    expect(writeOutboxRowMock).not.toHaveBeenCalledWith('u2', expect.anything());
    expect(removeOutboxRowMock).toHaveBeenCalledWith('u1', 'fp-b');
  });

  it('keeps settled signed-out callbacks pinned to no user after another account signs in', async () => {
    identityMock.value = { userId: undefined, isLoading: false };
    const { resultRef, rerender } = mountOutbox();
    await flushMicrotasks();
    const captured = requireResult(resultRef);

    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-b', operationKey: 'key-b' }),
    ]);
    identityMock.value = { userId: 'u2', isLoading: false };
    rerender();
    await flushMicrotasks();

    expect(captured.getStoredOperationKey('fp-b')).toBeNull();
    expect(requireResult(resultRef).getStoredOperationKey('fp-b')).toBe('key-b');

    let removed = true;
    await act(async () => {
      await captured.writeSafeRetry({
        operationKey: 'fresh-key',
        fingerprint: 'fp-b',
        input: { prompt: 'hello' },
      });
      removed = await captured.remove('fp-b');
    });

    expect(removed).toBe(false);
    expect(writeOutboxRowMock).not.toHaveBeenCalled();
    expect(removeOutboxRowMock).not.toHaveBeenCalled();
  });

  it('no-ops mutation callbacks while identity is reloading', async () => {
    const { resultRef, rerender } = mountOutbox();
    await flushMicrotasks();
    identityMock.value = { userId: 'u1', isLoading: true };
    rerender();

    let safeRetryResult: OutboxWriteResult | null = null;
    let reconcileResult: OutboxWriteResult | null = null;
    let removed = true;
    await act(async () => {
      safeRetryResult = await requireResult(resultRef).writeSafeRetry({
        operationKey: 'fresh-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
      reconcileResult = await requireResult(resultRef).writeReconcileFirst({
        operationKey: 'fresh-key',
        fingerprint: 'fp-1',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
      removed = await requireResult(resultRef).remove('fp-1');
    });

    expect(safeRetryResult).toEqual({ ok: false, reason: 'stale' });
    expect(reconcileResult).toEqual({ ok: false, reason: 'stale' });
    expect(removed).toBe(false);
    expect(writeOutboxRowMock).not.toHaveBeenCalled();
    expect(removeOutboxRowMock).not.toHaveBeenCalled();
  });

  it('hides the previous snapshot while identity is loading', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([safeRetryRow({ fingerprint: 'fp-1' })]);
    const { resultRef, rerender } = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(resultRef).loaded).toBe(true);

    identityMock.value = { userId: 'u1', isLoading: true };
    rerender();

    expect(requireResult(resultRef).loaded).toBe(false);
    expect(requireResult(resultRef).needsReconcile).toEqual([]);
    expect(requireResult(resultRef).getStoredOperationKey('fp-1')).toBeNull();
  });

  it('releases a whenLoaded waiter when identity settles to no user', async () => {
    identityMock.value = { userId: undefined, isLoading: true };
    const { resultRef, rerender } = mountOutbox();
    const waiter = requireResult(resultRef).whenLoaded();

    identityMock.value = { userId: undefined, isLoading: false };
    rerender();

    await act(async () => {
      await expect(waiter).resolves.toBe(true);
    });
    expect(requireResult(resultRef).loaded).toBe(true);
  });

  it('drops an unobserved load after the last subscriber unmounts', async () => {
    const staleLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => staleLoad.promise);
    const first = mountOutbox();
    first.unmount();

    await act(async () => {
      staleLoad.resolve([safeRetryRow({ fingerprint: 'fp-stale' })]);
    });
    await flushMicrotasks();

    const second = mountOutbox();
    await flushMicrotasks();

    expect(requireResult(second.resultRef).loaded).toBe(true);
    expect(requireResult(second.resultRef).getStoredOperationKey('fp-stale')).toBeNull();
  });

  it('fences a pending load across a test reset', async () => {
    const staleLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => staleLoad.promise);
    mountOutbox();
    __resetMutationOutboxStoreForTests();

    await act(async () => {
      staleLoad.resolve([safeRetryRow({ fingerprint: 'fp-stale' })]);
    });
    await flushMicrotasks();

    const fresh = mountOutbox();
    await flushMicrotasks();

    expect(requireResult(fresh.resultRef).loaded).toBe(true);
    expect(requireResult(fresh.resultRef).getStoredOperationKey('fp-stale')).toBeNull();
  });

  it('refresh supersedes an older load while its waiter waits for the new load', async () => {
    const staleLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => staleLoad.promise);
    const { resultRef } = mountOutbox();
    const waiter = requireResult(resultRef).whenLoaded();

    const freshLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => freshLoad.promise);
    act(() => {
      requireResult(resultRef).refresh();
    });

    await act(async () => {
      staleLoad.resolve([safeRetryRow({ fingerprint: 'fp-stale' })]);
    });
    await flushMicrotasks();

    expect(requireResult(resultRef).loaded).toBe(false);
    expect(requireResult(resultRef).getStoredOperationKey('fp-stale')).toBeNull();

    let waiterSettled = false;
    let waiterValue: boolean | null = null;
    void (async () => {
      waiterValue = await waiter;
      waiterSettled = true;
    })();
    await flushMicrotasks();
    expect(waiterSettled).toBe(false);

    await act(async () => {
      freshLoad.resolve([safeRetryRow({ fingerprint: 'fp-fresh' })]);
    });
    await flushMicrotasks();

    expect(waiterSettled).toBe(true);
    expect(waiterValue).toBe(true);
    expect(requireResult(resultRef).getStoredOperationKey('fp-fresh')).toBe('op-key-1');
  });
});

describe('useMutationOutbox shared state lifecycle', () => {
  it('publishes a committed write into a replacement state mounted during persistence', async () => {
    const first = mountOutbox();
    await flushMicrotasks();

    const pendingWrite = deferred<undefined>();
    writeOutboxRowMock.mockImplementationOnce(async () => pendingWrite.promise);
    const writePromise = requireResult(first.resultRef).writeSafeRetry({
      operationKey: 'key-1',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
    await flushMicrotasks();
    first.unmount();

    const staleList = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => staleList.promise);
    const second = mountOutbox();
    await act(async () => {
      staleList.resolve([]);
    });
    await flushMicrotasks();
    expect(requireResult(second.resultRef).getStoredOperationKey('fp-1')).toBeNull();

    let written: OutboxWriteResult | null = null;
    await act(async () => {
      pendingWrite.resolve(undefined);
      written = await writePromise;
    });
    await flushMicrotasks();

    expect(written).toEqual({ ok: true, operationKey: 'key-1' });
    expect(requireResult(second.resultRef).getStoredOperationKey('fp-1')).toBe('key-1');
  });

  it('drops a committed delete from a replacement state mounted during removal', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first', scope: 'personal' }),
    ]);
    const first = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(first.resultRef).needsReconcile.map(r => r.fingerprint)).toEqual(['fp-1']);

    const pendingRemove = deferred<boolean>();
    removeOutboxRowMock.mockImplementationOnce(async () => pendingRemove.promise);
    const removePromise = requireResult(first.resultRef).remove('fp-1');
    await flushMicrotasks();
    first.unmount();

    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first', scope: 'personal' }),
    ]);
    const second = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(second.resultRef).needsReconcile.map(r => r.fingerprint)).toEqual([
      'fp-1',
    ]);

    let removed = false;
    await act(async () => {
      pendingRemove.resolve(true);
      removed = await removePromise;
    });
    await flushMicrotasks();

    expect(removed).toBe(true);
    expect(requireResult(second.resultRef).needsReconcile).toEqual([]);
  });

  it('reads the durable key when a queued write starts with no active state', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-1', operationKey: 'stored-key' }),
    ]);
    let written: OutboxWriteResult | null = null;
    await act(async () => {
      written = await writeMutationOutboxSafeRetry('u1', {
        operationKey: 'fresh-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
    });

    expect(written).toEqual({ ok: true, operationKey: 'stored-key' });
    expect(writeOutboxRowMock).toHaveBeenCalledWith('u1', {
      taxonomy: 'safe-retry',
      operationKey: 'stored-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
  });

  it('skips a queued write when the auth epoch moved before its task started', async () => {
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    const pendingRemove = deferred<boolean>();
    removeOutboxRowMock.mockImplementationOnce(async () => pendingRemove.promise);
    const removePromise = requireResult(resultRef).remove('fp-1');
    const writePromise = requireResult(resultRef).writeSafeRetry({
      operationKey: 'fresh-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
    await flushMicrotasks();
    bumpAuthEpoch();

    let written: OutboxWriteResult | null = null;
    await act(async () => {
      pendingRemove.resolve(true);
      await removePromise;
      written = await writePromise;
    });

    expect(written).toEqual({ ok: false, reason: 'stale' });
    expect(writeOutboxRowMock).not.toHaveBeenCalled();
    expect(requireResult(resultRef).getStoredOperationKey('fp-1')).toBeNull();
  });

  it('reports an unreadable write when the durable key read fails', async () => {
    listOutboxRowsMock.mockResolvedValueOnce(null);
    let written: OutboxWriteResult | null = null;
    await act(async () => {
      written = await writeMutationOutboxSafeRetry('u1', {
        operationKey: 'fresh-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
    });

    expect(written).toEqual({ ok: false, reason: 'unreadable' });
    expect(writeOutboxRowMock).not.toHaveBeenCalled();
  });

  it('retries a failed launch read for a newly mounted consumer', async () => {
    listOutboxRowsMock.mockResolvedValueOnce(null);
    const first = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(first.resultRef).loaded).toBe(true);

    listOutboxRowsMock.mockResolvedValueOnce([safeRetryRow({ fingerprint: 'fp-1' })]);
    const second = mountOutbox();
    await flushMicrotasks();

    expect(listOutboxRowsMock).toHaveBeenCalledTimes(2);
    expect(requireResult(second.resultRef).loaded).toBe(true);
    expect(requireResult(second.resultRef).getStoredOperationKey('fp-1')).toBe('op-key-1');
  });

  it('reads the stored key through the settled identity after whenLoaded', async () => {
    identityMock.value = { userId: undefined, isLoading: true };
    const { resultRef, rerender } = mountOutbox();
    const result = requireResult(resultRef);
    const waiter = result.whenLoaded();
    let readKey: string | null = null;

    listOutboxRowsMock.mockResolvedValueOnce([safeRetryRow({ fingerprint: 'fp-1' })]);
    identityMock.value = { userId: 'u1', isLoading: false };
    rerender();
    await act(async () => {
      const loaded = await waiter;
      readKey = loaded ? result.getStoredOperationKey('fp-1') : null;
    });
    await flushMicrotasks();

    expect(readKey).toBe('op-key-1');
  });

  it('resolves whenLoaded false when called after unmount while identity is loading', async () => {
    identityMock.value = { userId: undefined, isLoading: true };
    const { resultRef, unmount } = mountOutbox();
    const whenLoaded = requireResult(resultRef).whenLoaded;
    unmount();

    await expect(whenLoaded()).resolves.toBe(false);
  });

  it('does not create an orphan state when a retained refresh runs after unmount', async () => {
    const first = mountOutbox();
    await flushMicrotasks();
    const refresh = requireResult(first.resultRef).refresh;
    first.unmount();

    refresh();
    await flushMicrotasks();
    expect(listOutboxRowsMock).toHaveBeenCalledTimes(1);

    const second = mountOutbox();
    await flushMicrotasks();
    expect(listOutboxRowsMock).toHaveBeenCalledTimes(2);
    expect(requireResult(second.resultRef).loaded).toBe(true);
  });
});
