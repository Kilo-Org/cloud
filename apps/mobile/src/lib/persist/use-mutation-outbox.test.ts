/* eslint-disable require-await, @typescript-eslint/require-await -- the fake outbox module factories settle without await */
/* eslint-disable max-lines -- the key-reuse, write-helper, load-gating, and key-preservation suites share one harness in this file */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chainSave } from '@/lib/hooks/save-chain';
import { type OutboxRow } from '@/lib/persist/mutation-outbox';
import {
  _resetMutationOutboxStoresForTests,
  getMutationOutboxStore,
} from './mutation-outbox-store';
import { useMutationOutbox } from './use-mutation-outbox';

const identityMock = vi.hoisted<{
  value: { userId: string | undefined; isLoading: boolean };
}>(() => ({
  value: { userId: undefined, isLoading: false },
}));

const listOutboxRowsMock = vi.hoisted(() => vi.fn(async (): Promise<OutboxRow[] | null> => []));
const writeOutboxRowMock = vi.hoisted(() => vi.fn());
const removeOutboxRowMock = vi.hoisted(() =>
  vi.fn<(userId: string, fingerprint: string) => Promise<boolean>>(async () => true)
);

const durableRows = new Map<string, OutboxRow>();
let pauseWrite: Promise<void> | null = null;

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => identityMock.value,
}));

vi.mock('@/lib/persist/mutation-outbox', () => ({
  listOutboxRows: listOutboxRowsMock,
  writeOutboxRow: writeOutboxRowMock,
  removeOutboxRow: removeOutboxRowMock,
}));

type OutboxResult = ReturnType<typeof useMutationOutbox>;

type MountedRenderer = { unmount: () => void };

const mountedRenderers = new Set<MountedRenderer>();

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

function SlotHarness({ resultRef }: { resultRef: { current: OutboxResult | null } }): null {
  const result = useMutationOutbox();
  resultRef.current = result;
  return null;
}

function SwitchHarness({
  slot,
  refs,
}: {
  slot: 'first' | 'second';
  refs: {
    first: { current: OutboxResult | null };
    second: { current: OutboxResult | null };
  };
}) {
  return createElement(SlotHarness, {
    key: slot,
    resultRef: slot === 'first' ? refs.first : refs.second,
  });
}

function mountOutbox(): {
  resultRef: { current: OutboxResult | null };
  rerender: () => void;
  unmount: () => void;
} {
  const resultRef: { current: OutboxResult | null } = { current: null };
  const created: TestRenderer.ReactTestRenderer[] = [];
  act(() => {
    created.push(TestRenderer.create(createElement(Harness, { resultRef })));
  });
  const [active] = created;
  if (active === undefined) {
    throw new Error('useMutationOutbox did not mount');
  }
  const mounted: MountedRenderer = {
    unmount: () => {
      if (mountedRenderers.delete(mounted)) {
        active.unmount();
      }
    },
  };
  mountedRenderers.add(mounted);
  return {
    resultRef,
    rerender: () => {
      act(() => {
        active.update(createElement(Harness, { resultRef }));
      });
    },
    unmount: mounted.unmount,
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
  vi.clearAllMocks();
  _resetMutationOutboxStoresForTests();
  durableRows.clear();
  pauseWrite = null;
  identityMock.value = { userId: 'u1', isLoading: false };
  listOutboxRowsMock.mockResolvedValue([]);
  writeOutboxRowMock.mockImplementation(async (userId: string, row: OutboxRow) => {
    const rowKey = `${userId}\u0000${row.fingerprint}`;
    return chainSave(`outbox:${rowKey}`, async () => {
      if (pauseWrite !== null) {
        const gate = pauseWrite;
        pauseWrite = null;
        await gate;
      }
      const existing = durableRows.get(rowKey);
      const operationKey =
        existing?.taxonomy === row.taxonomy ? existing.operationKey : row.operationKey;
      durableRows.set(rowKey, { ...row, operationKey });
      return operationKey;
    });
  });
  removeOutboxRowMock.mockImplementation(async (userId: string, fingerprint: string) => {
    durableRows.delete(`${userId}\u0000${fingerprint}`);
    return true;
  });
});

afterEach(() => {
  for (const mounted of mountedRenderers) {
    mounted.unmount();
  }
  mountedRenderers.clear();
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
  it('writeSafeRetry forces the safe-retry taxonomy and returns the key', async () => {
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    const key = await requireResult(resultRef).writeSafeRetry({
      operationKey: 'op-key-1',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });

    expect(key).toBe('op-key-1');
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

    await requireResult(resultRef).writeReconcileFirst({
      operationKey: 'op-key-1',
      fingerprint: 'fp-1',
      scope: 'personal',
      input: { repoFullName: 'kilo/repo' },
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

    await requireResult(resultRef).remove('fp-1');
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
    await result.remove('fp');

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
    const storedRow = safeRetryRow({ fingerprint: 'fp-1', operationKey: 'stored-key' });
    durableRows.set('u1\u0000fp-1', storedRow);
    listOutboxRowsMock.mockResolvedValue([storedRow]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    const key = await requireResult(resultRef).writeSafeRetry({
      operationKey: 'fresh-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });

    expect(key).toBe('stored-key');
    expect(durableRows.get('u1\u0000fp-1')).toMatchObject({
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

    const key = await requireResult(resultRef).writeSafeRetry({
      operationKey: 'fresh-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });

    expect(key).toBe('fresh-key');
    expect(writeOutboxRowMock).toHaveBeenCalledWith('u1', {
      taxonomy: 'safe-retry',
      operationKey: 'fresh-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
  });

  it('writeReconcileFirst preserves a stored reconcile-first key instead of a fresh key', async () => {
    const storedRow = safeRetryRow({
      fingerprint: 'fp-1',
      taxonomy: 'reconcile-first',
      operationKey: 'stored-key',
      scope: 'personal',
    });
    durableRows.set('u1\u0000fp-1', storedRow);
    listOutboxRowsMock.mockResolvedValue([storedRow]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    await requireResult(resultRef).writeReconcileFirst({
      operationKey: 'fresh-key',
      fingerprint: 'fp-1',
      scope: 'personal',
      input: { repoFullName: 'kilo/repo' },
    });

    expect(durableRows.get('u1\u0000fp-1')).toMatchObject({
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

    await requireResult(resultRef).writeReconcileFirst({
      operationKey: 'fresh-key',
      fingerprint: 'fp-1',
      scope: 'personal',
      input: { repoFullName: 'kilo/repo' },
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

describe('useMutationOutbox shared store across mounted instances', () => {
  it('performs one launch load and exposes the same rows to every instance', async () => {
    listOutboxRowsMock.mockResolvedValue([
      safeRetryRow({ fingerprint: 'fp-1', operationKey: 'stored-key' }),
      safeRetryRow({ fingerprint: 'fp-2', taxonomy: 'reconcile-first', scope: 'personal' }),
    ]);
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    expect(listOutboxRowsMock).toHaveBeenCalledTimes(1);
    expect(requireResult(first.resultRef).getStoredOperationKey('fp-1')).toBe('stored-key');
    expect(requireResult(second.resultRef).getStoredOperationKey('fp-1')).toBe('stored-key');
    expect(requireResult(second.resultRef).needsReconcile.map(r => r.fingerprint)).toEqual([
      'fp-2',
    ]);
  });

  it('publishes a reconcile-first write from one instance to another', async () => {
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    await act(async () => {
      await requireResult(first.resultRef).writeReconcileFirst({
        operationKey: 'op-key-new',
        fingerprint: 'fp-new',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
    });

    expect(requireResult(second.resultRef).needsReconcile).toEqual([
      {
        taxonomy: 'reconcile-first',
        operationKey: 'op-key-new',
        fingerprint: 'fp-new',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      },
    ]);
  });

  it('preserves a key written by one instance when another writes the same fingerprint', async () => {
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    await act(async () => {
      await requireResult(first.resultRef).writeSafeRetry({
        operationKey: 'first-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
    });
    expect(requireResult(second.resultRef).getStoredOperationKey('fp-1')).toBe('first-key');

    let secondKey = '';
    await act(async () => {
      secondKey = await requireResult(second.resultRef).writeSafeRetry({
        operationKey: 'second-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
    });

    expect(secondKey).toBe('first-key');
    expect(durableRows.get('u1\u0000fp-1')).toMatchObject({
      taxonomy: 'safe-retry',
      operationKey: 'first-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
  });

  it('removes a row from every instance only when the durable delete commits', async () => {
    listOutboxRowsMock.mockResolvedValue([
      safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first', scope: 'personal' }),
    ]);
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    removeOutboxRowMock.mockResolvedValue(false);
    let removed = true;
    await act(async () => {
      removed = await requireResult(first.resultRef).remove('fp-1');
    });
    expect(removed).toBe(false);
    expect(requireResult(second.resultRef).needsReconcile.map(r => r.fingerprint)).toEqual([
      'fp-1',
    ]);

    removeOutboxRowMock.mockResolvedValue(true);
    await act(async () => {
      removed = await requireResult(first.resultRef).remove('fp-1');
    });
    expect(removed).toBe(true);
    expect(requireResult(second.resultRef).needsReconcile).toEqual([]);
  });

  it('coalesces concurrent refresh loads and publishes them to every instance', async () => {
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    const reload = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => reload.promise);
    await act(async () => {
      requireResult(first.resultRef).refresh();
      requireResult(second.resultRef).refresh();
    });
    expect(listOutboxRowsMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      reload.resolve([
        safeRetryRow({ fingerprint: 'fp-1', taxonomy: 'reconcile-first', scope: 'personal' }),
      ]);
    });
    await flushMicrotasks();

    expect(requireResult(first.resultRef).needsReconcile.map(r => r.fingerprint)).toEqual(['fp-1']);
    expect(requireResult(second.resultRef).needsReconcile.map(r => r.fingerprint)).toEqual([
      'fp-1',
    ]);
  });

  it('retires the shared store once the last instance unmounts', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([safeRetryRow({ fingerprint: 'fp-old' })]);
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    first.unmount();
    expect(requireResult(second.resultRef).getStoredOperationKey('fp-old')).toBe('op-key-1');

    second.unmount();
    const retired = getMutationOutboxStore('u1');
    expect(retired.isRetired()).toBe(true);
    // Retired stores keep no rows or input payloads in memory.
    expect(retired.getSnapshot()).toEqual({ rows: [], loaded: false });
    listOutboxRowsMock.mockResolvedValueOnce([]);
    const third = mountOutbox();
    await flushMicrotasks();

    expect(listOutboxRowsMock).toHaveBeenCalledTimes(2);
    expect(requireResult(third.resultRef).getStoredOperationKey('fp-old')).toBeNull();
  });
});

describe('useMutationOutbox concurrent store operations', () => {
  it('serializes concurrent safe-retry writes so the first key is preserved', async () => {
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    const firstPersist = deferred<undefined>();
    pauseWrite = firstPersist.promise;

    let firstWrite: Promise<string> = Promise.resolve('');
    let secondWrite: Promise<string> = Promise.resolve('');
    await act(async () => {
      firstWrite = requireResult(first.resultRef).writeSafeRetry({
        operationKey: 'first-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
      secondWrite = requireResult(second.resultRef).writeSafeRetry({
        operationKey: 'second-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
      await Promise.resolve();
    });

    let keys: string[] = [];
    await act(async () => {
      firstPersist.resolve(undefined);
      keys = await Promise.all([firstWrite, secondWrite]);
    });

    expect(keys).toEqual(['first-key', 'first-key']);
    expect(durableRows.get('u1\u0000fp-1')).toMatchObject({
      taxonomy: 'safe-retry',
      operationKey: 'first-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
    expect(requireResult(second.resultRef).getStoredOperationKey('fp-1')).toBe('first-key');
  });

  it('returns the first key to concurrent reconcile-first writers', async () => {
    const first = mountOutbox();
    const second = mountOutbox();
    await flushMicrotasks();

    const firstPersist = deferred<undefined>();
    pauseWrite = firstPersist.promise;

    let firstWrite: Promise<string> = Promise.resolve('first-key');
    let secondWrite: Promise<string> = Promise.resolve('second-key');
    await act(async () => {
      firstWrite = requireResult(first.resultRef).writeReconcileFirst({
        operationKey: 'first-key',
        fingerprint: 'fp-1',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
      secondWrite = requireResult(second.resultRef).writeReconcileFirst({
        operationKey: 'second-key',
        fingerprint: 'fp-1',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
      await Promise.resolve();
    });

    let keys: string[] = [];
    await act(async () => {
      firstPersist.resolve(undefined);
      keys = await Promise.all([firstWrite, secondWrite]);
    });

    expect(keys).toEqual(['first-key', 'first-key']);
    expect(durableRows.get('u1\u0000fp-1')).toMatchObject({
      taxonomy: 'reconcile-first',
      operationKey: 'first-key',
      fingerprint: 'fp-1',
      scope: 'personal',
      input: { repoFullName: 'kilo/repo' },
    });
  });

  it('does not let a stale refresh overwrite a newer write', async () => {
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    const staleLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => staleLoad.promise);
    await act(async () => {
      requireResult(resultRef).refresh();
      await Promise.resolve();
    });

    const written: OutboxRow = {
      taxonomy: 'reconcile-first',
      operationKey: 'op-key-new',
      fingerprint: 'fp-new',
      scope: 'personal',
      input: { repoFullName: 'kilo/repo' },
    };
    await act(async () => {
      await requireResult(resultRef).writeReconcileFirst({
        operationKey: written.operationKey,
        fingerprint: written.fingerprint,
        scope: 'personal',
        input: written.input,
      });
    });
    expect(requireResult(resultRef).needsReconcile).toEqual([written]);

    listOutboxRowsMock.mockResolvedValueOnce([written]);
    await act(async () => {
      staleLoad.resolve([]);
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(listOutboxRowsMock).toHaveBeenCalledTimes(3);
    expect(requireResult(resultRef).needsReconcile).toEqual([written]);
  });

  it('does not resurrect a removed row operationKey when a write queues behind the delete', async () => {
    const storedRow = safeRetryRow({ fingerprint: 'fp-1', operationKey: 'old-key' });
    durableRows.set('u1\u0000fp-1', storedRow);
    listOutboxRowsMock.mockResolvedValue([storedRow]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();

    const removeGate = deferred<undefined>();
    removeOutboxRowMock.mockImplementationOnce((userId: string, fingerprint: string) =>
      chainSave(`outbox:${userId}\u0000${fingerprint}`, async () => {
        await removeGate.promise;
        durableRows.delete(`${userId}\u0000${fingerprint}`);
        return true;
      })
    );

    let removing: Promise<boolean> = Promise.resolve(false);
    let writing: Promise<string> = Promise.resolve('');
    await act(async () => {
      removing = requireResult(resultRef).remove('fp-1');
      writing = requireResult(resultRef).writeSafeRetry({
        operationKey: 'new-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      });
      await Promise.resolve();
    });

    let results: [boolean, string] = [false, ''];
    await act(async () => {
      removeGate.resolve(undefined);
      results = await Promise.all([removing, writing]);
    });

    expect(results).toEqual([true, 'new-key']);
    expect(durableRows.get('u1\u0000fp-1')).toMatchObject({
      taxonomy: 'safe-retry',
      operationKey: 'new-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });
    expect(requireResult(resultRef).getStoredOperationKey('fp-1')).toBe('new-key');
  });

  it('does not let a stale refresh resurrect a removed row', async () => {
    const row = safeRetryRow({
      fingerprint: 'fp-1',
      taxonomy: 'reconcile-first',
      scope: 'personal',
    });
    listOutboxRowsMock.mockResolvedValueOnce([row]);
    const { resultRef } = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(resultRef).needsReconcile).toEqual([row]);

    const staleLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => staleLoad.promise);
    await act(async () => {
      requireResult(resultRef).refresh();
      await Promise.resolve();
    });

    await act(async () => {
      await requireResult(resultRef).remove('fp-1');
    });
    expect(requireResult(resultRef).needsReconcile).toEqual([]);

    listOutboxRowsMock.mockResolvedValueOnce([]);
    await act(async () => {
      staleLoad.resolve([row]);
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(listOutboxRowsMock).toHaveBeenCalledTimes(3);
    expect(requireResult(resultRef).needsReconcile).toEqual([]);
  });

  it('waits for a fresh load when the loaded snapshot resets as whenLoaded resumes', async () => {
    listOutboxRowsMock.mockResolvedValue([safeRetryRow({ fingerprint: 'fp-1' })]);
    const { resultRef, rerender } = mountOutbox();
    await flushMicrotasks();
    expect(requireResult(resultRef).loaded).toBe(true);

    const waiter = requireResult(resultRef).whenLoaded();
    let settled: boolean | undefined = undefined;
    const observe = async (): Promise<void> => {
      settled = await waiter;
    };
    void observe();

    identityMock.value = { userId: 'u1', isLoading: true };
    rerender();
    await Promise.resolve();
    expect(settled).toBeUndefined();
    expect(requireResult(resultRef).loaded).toBe(false);

    listOutboxRowsMock.mockResolvedValueOnce([safeRetryRow({ fingerprint: 'fp-1' })]);
    identityMock.value = { userId: 'u1', isLoading: false };
    rerender();
    await flushMicrotasks();
    await expect(waiter).resolves.toBe(true);
  });

  it('retires a store created without a subscriber and reuses it on the next lookup', async () => {
    const unused = getMutationOutboxStore('unused-user');
    await Promise.resolve();
    expect(unused.isRetired()).toBe(true);
    expect(unused.getSnapshot()).toEqual({ rows: [], loaded: false });

    const next = getMutationOutboxStore('unused-user');
    expect(next).toBe(unused);
    const stop = next.subscribe(() => undefined);
    stop();
    expect(next.isRetired()).toBe(true);
  });

  it('retires a headless store when its last pin is released', async () => {
    const store = getMutationOutboxStore('headless-user');
    const unpin = store.pin();
    store.syncIdentity(false);
    await Promise.resolve();

    expect(store.isRetired()).toBe(false);
    unpin();
    expect(store.isRetired()).toBe(true);

    const next = getMutationOutboxStore('headless-user');
    expect(next).toBe(store);
  });

  it('keeps a store pinned before syncIdentity alive across the creation microtask', async () => {
    const store = getMutationOutboxStore('retained-before-sync-user');
    const unpin = store.pin();
    await Promise.resolve();

    expect(store.isRetired()).toBe(false);
    expect(getMutationOutboxStore('retained-before-sync-user')).toBe(store);

    store.syncIdentity(false);
    await Promise.resolve();
    expect(store.isRetired()).toBe(false);

    unpin();
    expect(store.isRetired()).toBe(true);
  });

  it('keeps a pinned store alive while a subscriber is attached and until both release', async () => {
    const store = getMutationOutboxStore('shared-user');
    const stop = store.subscribe(() => undefined);
    const unpin = store.pin();
    store.syncIdentity(false);
    await Promise.resolve();

    unpin();
    expect(store.isRetired()).toBe(false);
    stop();
    expect(store.isRetired()).toBe(true);
  });

  it('retires a headless store even when a load waiter is pending', async () => {
    const load = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => load.promise);
    const store = getMutationOutboxStore('waiter-user');
    const unpin = store.pin();
    store.syncIdentity(false);
    const waiter = store.waitUntilLoaded();

    unpin();
    load.resolve([safeRetryRow()]);
    await waiter;
    expect(store.isRetired()).toBe(true);
    expect(getMutationOutboxStore('waiter-user')).toBe(store);
  });

  it('keeps a subscribed store alive while a headless pin is held', async () => {
    const store = getMutationOutboxStore('mixed-user');
    const unpin = store.pin();
    const stop = store.subscribe(() => undefined);
    store.syncIdentity(false);
    await Promise.resolve();

    stop();
    expect(store.isRetired()).toBe(false);
    unpin();
    expect(store.isRetired()).toBe(true);
  });
});

type RenderRecord = {
  userId: string | undefined;
  loaded: boolean;
  reconcile: string[];
};

function RecordingHarness({
  resultRef,
  renders,
}: {
  resultRef: { current: OutboxResult | null };
  renders: RenderRecord[];
}): null {
  const result = useMutationOutbox();
  resultRef.current = result;
  renders.push({
    userId: identityMock.value.userId,
    loaded: result.loaded,
    reconcile: result.needsReconcile.map(row => row.fingerprint),
  });
  return null;
}

function mountRecordingOutbox(): {
  resultRef: { current: OutboxResult | null };
  renders: RenderRecord[];
  rerender: () => void;
  unmount: () => void;
} {
  const resultRef: { current: OutboxResult | null } = { current: null };
  const renders: RenderRecord[] = [];
  const created: TestRenderer.ReactTestRenderer[] = [];
  act(() => {
    created.push(TestRenderer.create(createElement(RecordingHarness, { resultRef, renders })));
  });
  const [active] = created;
  if (active === undefined) {
    throw new Error('RecordingHarness did not mount');
  }
  const mounted: MountedRenderer = {
    unmount: () => {
      if (mountedRenderers.delete(mounted)) {
        active.unmount();
      }
    },
  };
  mountedRenderers.add(mounted);
  return {
    resultRef,
    renders,
    rerender: () => {
      act(() => {
        active.update(createElement(RecordingHarness, { resultRef, renders }));
      });
    },
    unmount: mounted.unmount,
  };
}

describe('useMutationOutbox identity switching', () => {
  it('starts the new identity unloaded instead of serving the previous snapshot in render', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-a', taxonomy: 'reconcile-first', scope: 'personal' }),
    ]);
    const { renders, rerender } = mountRecordingOutbox();
    await flushMicrotasks();
    expect(renders.at(-1)).toEqual({
      userId: 'u1',
      loaded: true,
      reconcile: ['fp-a'],
    });
    const afterU1 = renders.length;

    identityMock.value = { userId: 'u2', isLoading: false };
    rerender();
    await flushMicrotasks();

    const firstU2 = renders.slice(afterU1).find(render => render.userId === 'u2');
    expect(firstU2).toEqual({ userId: 'u2', loaded: false, reconcile: [] });
  });

  it('fails stale operations instead of retargeting them to the new account', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-a', operationKey: 'a-key' }),
    ]);
    const { resultRef, rerender } = mountOutbox();
    await flushMicrotasks();
    const oldResult = requireResult(resultRef);
    expect(oldResult.getStoredOperationKey('fp-a')).toBe('a-key');

    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-b', operationKey: 'b-key' }),
    ]);
    identityMock.value = { userId: 'u2', isLoading: false };
    rerender();
    await flushMicrotasks();
    const newResult = requireResult(resultRef);
    expect(newResult.getStoredOperationKey('fp-b')).toBe('b-key');
    writeOutboxRowMock.mockClear();
    removeOutboxRowMock.mockClear();

    expect(oldResult.getStoredOperationKey('fp-b')).toBeNull();
    await expect(oldResult.whenLoaded()).resolves.toBe(false);
    await expect(
      oldResult.writeSafeRetry({ operationKey: 'old', fingerprint: 'fp-old', input: null })
    ).rejects.toThrow();
    await expect(
      oldResult.writeReconcileFirst({
        operationKey: 'old',
        fingerprint: 'fp-old',
        scope: 'personal',
        input: null,
      })
    ).rejects.toThrow();
    await expect(oldResult.remove('fp-b')).resolves.toBe(false);
    expect(writeOutboxRowMock).not.toHaveBeenCalled();
    expect(removeOutboxRowMock).not.toHaveBeenCalled();
  });

  it('fails callbacks captured before an identity round trip back to the same user', async () => {
    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-first', operationKey: 'first-key' }),
    ]);
    const { resultRef, rerender } = mountOutbox();
    await flushMicrotasks();
    const firstResult = requireResult(resultRef);
    expect(firstResult.getStoredOperationKey('fp-first')).toBe('first-key');

    listOutboxRowsMock.mockResolvedValueOnce([]);
    identityMock.value = { userId: 'u2', isLoading: false };
    rerender();
    await flushMicrotasks();

    listOutboxRowsMock.mockResolvedValueOnce([
      safeRetryRow({ fingerprint: 'fp-second', operationKey: 'second-key' }),
    ]);
    identityMock.value = { userId: 'u1', isLoading: false };
    rerender();
    await flushMicrotasks();
    const secondResult = requireResult(resultRef);
    expect(secondResult.getStoredOperationKey('fp-second')).toBe('second-key');
    expect(secondResult.getStoredOperationKey('fp-first')).toBeNull();
    writeOutboxRowMock.mockClear();
    removeOutboxRowMock.mockClear();
    listOutboxRowsMock.mockClear();

    expect(firstResult.getStoredOperationKey('fp-second')).toBeNull();
    await expect(firstResult.whenLoaded()).resolves.toBe(false);
    await expect(
      firstResult.writeSafeRetry({ operationKey: 'stale', fingerprint: 'fp-stale', input: null })
    ).rejects.toThrow();
    await expect(
      firstResult.writeReconcileFirst({
        operationKey: 'stale',
        fingerprint: 'fp-stale',
        scope: 'personal',
        input: null,
      })
    ).rejects.toThrow();
    await expect(firstResult.remove('fp-second')).resolves.toBe(false);
    firstResult.refresh();
    expect(writeOutboxRowMock).not.toHaveBeenCalled();
    expect(removeOutboxRowMock).not.toHaveBeenCalled();
    expect(listOutboxRowsMock).not.toHaveBeenCalled();
  });

  it('does not resume an in-flight whenLoaded against the new account', async () => {
    const firstLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => firstLoad.promise);
    const { resultRef, rerender } = mountOutbox();
    let settled: boolean | undefined = undefined;
    const waiter = requireResult(resultRef).whenLoaded();
    const observe = async (): Promise<void> => {
      settled = await waiter;
    };
    void observe();

    listOutboxRowsMock.mockResolvedValueOnce([safeRetryRow({ fingerprint: 'fp-b' })]);
    identityMock.value = { userId: 'u2', isLoading: false };
    rerender();
    await flushMicrotasks();
    await act(async () => {
      firstLoad.resolve([]);
    });
    await flushMicrotasks();

    expect(settled).toBe(false);
  });

  it('fails a detached whenLoaded waiter when a new hook revives the same store', async () => {
    const firstLoad = deferred<OutboxRow[]>();
    listOutboxRowsMock.mockImplementationOnce(async () => firstLoad.promise);
    const firstRef: { current: OutboxResult | null } = { current: null };
    const secondRef: { current: OutboxResult | null } = { current: null };
    const created: TestRenderer.ReactTestRenderer[] = [];
    act(() => {
      created.push(
        TestRenderer.create(
          createElement(SwitchHarness, {
            slot: 'first',
            refs: { first: firstRef, second: secondRef },
          })
        )
      );
    });
    const [active] = created;
    if (active === undefined) {
      throw new Error('useMutationOutbox did not mount');
    }
    const mounted: MountedRenderer = {
      unmount: () => {
        if (mountedRenderers.delete(mounted)) {
          active.unmount();
        }
      },
    };
    mountedRenderers.add(mounted);

    const waiter = requireResult(firstRef).whenLoaded();
    let settled: boolean | undefined = undefined;
    const observe = async (): Promise<void> => {
      settled = await waiter;
    };
    void observe();

    listOutboxRowsMock.mockResolvedValueOnce([]);
    act(() => {
      active.update(
        createElement(SwitchHarness, {
          slot: 'second',
          refs: { first: firstRef, second: secondRef },
        })
      );
    });
    await flushMicrotasks();

    expect(requireResult(secondRef).loaded).toBe(true);
    expect(settled).toBe(false);
  });
});

describe('useMutationOutbox detached callbacks', () => {
  it('still performs durable writes and deletes for the original account after unmount', async () => {
    const storedRow = safeRetryRow({ fingerprint: 'fp-1', operationKey: 'stored-key' });
    durableRows.set('u1\u0000fp-1', storedRow);
    listOutboxRowsMock.mockResolvedValueOnce([storedRow]);
    const { resultRef, unmount } = mountOutbox();
    await flushMicrotasks();
    const result = requireResult(resultRef);
    unmount();
    writeOutboxRowMock.mockClear();
    removeOutboxRowMock.mockClear();

    await expect(
      result.writeSafeRetry({
        operationKey: 'fresh-key',
        fingerprint: 'fp-1',
        input: { prompt: 'hello' },
      })
    ).resolves.toBe('stored-key');
    expect(durableRows.get('u1\u0000fp-1')).toMatchObject({
      taxonomy: 'safe-retry',
      operationKey: 'stored-key',
      fingerprint: 'fp-1',
      input: { prompt: 'hello' },
    });

    await expect(
      result.writeReconcileFirst({
        operationKey: 'r-key',
        fingerprint: 'fp-2',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      })
    ).resolves.toBe('r-key');
    expect(writeOutboxRowMock).toHaveBeenLastCalledWith('u1', {
      taxonomy: 'reconcile-first',
      operationKey: 'r-key',
      fingerprint: 'fp-2',
      scope: 'personal',
      input: { repoFullName: 'kilo/repo' },
    });

    removeOutboxRowMock.mockResolvedValueOnce(false);
    await expect(result.remove('fp-1')).resolves.toBe(false);
    expect(removeOutboxRowMock).toHaveBeenCalledWith('u1', 'fp-1');

    removeOutboxRowMock.mockResolvedValueOnce(true);
    await expect(result.remove('fp-2')).resolves.toBe(true);
  });

  it('publishes a post-unmount write to a remounted hook for the same user', async () => {
    const first = mountOutbox();
    await flushMicrotasks();
    const retained = requireResult(first.resultRef);
    first.unmount();

    listOutboxRowsMock.mockResolvedValueOnce([]);
    const second = mountOutbox();
    await flushMicrotasks();

    await act(async () => {
      await retained.writeReconcileFirst({
        operationKey: 'reconcile-key',
        fingerprint: 'fp-remounted',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      });
    });

    expect(requireResult(second.resultRef).needsReconcile).toEqual([
      {
        taxonomy: 'reconcile-first',
        operationKey: 'reconcile-key',
        fingerprint: 'fp-remounted',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      },
    ]);
  });
});
