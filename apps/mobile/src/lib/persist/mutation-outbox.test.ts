/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV factories settle without await because they resolve immediately */
import * as Sentry from '@sentry/react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The outbox module imports the native encrypted-kv chain; the fake below is
// an in-memory Map-backed KV that mirrors the real upsert/list semantics.
const kvStore = new Map<string, { scope: string; k: string; v: string; updatedAt: number }>();
let nextUpdatedAt = 1;

const kvMock = vi.hoisted(() => ({
  getItem: vi.fn(async (_scope: string, _k: string): Promise<string | null> => null),
  setItem: vi.fn(async (_scope: string, _k: string, _v: string): Promise<void> => undefined),
  removeItem: vi.fn(async (_scope: string, _k: string): Promise<void> => undefined),
  listEntries: vi.fn(async (_scope: string): Promise<{ k: string; updatedAt: number }[]> => []),
  listValues: vi.fn(async (_scope: string): Promise<string[]> => []),
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
}));

/* eslint-disable import/first */
import {
  isOutboxRow,
  listOutboxRows,
  type OutboxRow,
  outboxScope,
  removeOutboxRow,
  writeOutboxRow,
} from './mutation-outbox';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { inFlightSaveCount } from '@/lib/hooks/save-chain';
/* eslint-enable import/first */

function storageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

function seedStoredValue(scope: string, k: string, v: string): void {
  kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
  nextUpdatedAt += 1;
}

function safeRetryRow(overrides: Partial<OutboxRow> = {}): OutboxRow {
  return {
    taxonomy: 'safe-retry',
    operationKey: 'op-key-1',
    fingerprint: 'fp-1',
    input: { prompt: 'hello' },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  kvStore.clear();
  nextUpdatedAt = 1;
  kvMock.getItem.mockImplementation(
    async (scope, k) => kvStore.get(storageKey(scope, k))?.v ?? null
  );
  kvMock.setItem.mockImplementation(async (scope, k, v) => {
    kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
    nextUpdatedAt += 1;
  });
  kvMock.removeItem.mockImplementation(async (scope, k) => {
    kvStore.delete(storageKey(scope, k));
  });
  kvMock.listEntries.mockImplementation(async scope =>
    [...kvStore.values()]
      .filter(entry => entry.scope === scope)
      .toSorted((a, b) => a.updatedAt - b.updatedAt)
      .map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
  );
  kvMock.listValues.mockImplementation(async scope =>
    [...kvStore.values()]
      .filter(entry => entry.scope === scope)
      .toSorted((a, b) => a.updatedAt - b.updatedAt)
      .map(entry => entry.v)
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('outbox scope and shape guard', () => {
  it('builds the account-scoped storage key', () => {
    expect(outboxScope('u1')).toBe('outbox:u1');
  });

  it('accepts safe-retry and reconcile-first rows', () => {
    expect(isOutboxRow(safeRetryRow())).toBe(true);
    expect(isOutboxRow(safeRetryRow({ taxonomy: 'reconcile-first' }))).toBe(true);
  });

  it('rejects a never-replay row (never enqueued)', () => {
    expect(isOutboxRow(safeRetryRow({ taxonomy: 'never-replay' as never }))).toBe(false);
  });

  it('rejects malformed rows', () => {
    expect(isOutboxRow(null)).toBe(false);
    expect(isOutboxRow({ taxonomy: 'safe-retry', operationKey: 'k' })).toBe(false);
    expect(isOutboxRow({ taxonomy: 'safe-retry', fingerprint: 'fp' })).toBe(false);
    expect(isOutboxRow({ taxonomy: 'bogus', operationKey: 'k', fingerprint: 'fp' })).toBe(false);
  });

  it('accepts a string scope and rejects a non-string scope', () => {
    expect(isOutboxRow(safeRetryRow({ scope: 'personal' }))).toBe(true);
    expect(isOutboxRow(safeRetryRow({ scope: 42 as never }))).toBe(false);
  });
});

describe('round trip and absent load', () => {
  it('round-trips a safe-retry row through the encrypted kv', async () => {
    const row = safeRetryRow();
    await writeOutboxRow('u1', row);
    await expect(listOutboxRows('u1')).resolves.toEqual([row]);
  });

  it('round-trips a reconcile-first row', async () => {
    const row = safeRetryRow({ taxonomy: 'reconcile-first' });
    await writeOutboxRow('u1', row);
    await expect(listOutboxRows('u1')).resolves.toEqual([row]);
  });

  it('round-trips a reconcile-first row with its scope', async () => {
    const row = safeRetryRow({ taxonomy: 'reconcile-first', scope: 'personal' });
    await writeOutboxRow('u1', row);
    await expect(listOutboxRows('u1')).resolves.toEqual([row]);
  });

  it('lists an empty array for a user with no rows without reporting Sentry', async () => {
    await expect(listOutboxRows('u1')).resolves.toEqual([]);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('keeps scopes separate per user', async () => {
    await writeOutboxRow('u1', safeRetryRow({ fingerprint: 'fp' }));
    await writeOutboxRow('u2', safeRetryRow({ fingerprint: 'fp', operationKey: 'op-key-2' }));
    await expect(listOutboxRows('u1')).resolves.toMatchObject([{ operationKey: 'op-key-1' }]);
    await expect(listOutboxRows('u2')).resolves.toMatchObject([{ operationKey: 'op-key-2' }]);
  });

  it('no-ops every API when the userId is unknown', async () => {
    await writeOutboxRow('', safeRetryRow());
    await expect(removeOutboxRow('', 'fp')).resolves.toBe(true);
    await expect(listOutboxRows('')).resolves.toEqual([]);
    expect(kvMock.setItem).not.toHaveBeenCalled();
    expect(kvMock.removeItem).not.toHaveBeenCalled();
    expect(kvMock.listValues).not.toHaveBeenCalled();
  });
});

describe('process kill and relaunch', () => {
  it('recovers a written safe-retry row after a simulated relaunch and keeps its stored operationKey', async () => {
    // Crash mid-flight: the row was persisted before the POST.
    await writeOutboxRow('u1', safeRetryRow({ operationKey: 'op-key-1', fingerprint: 'fp-1' }));

    // Relaunch: the launch load lists the rows again from the encrypted KV.
    const rows = await listOutboxRows('u1');

    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      taxonomy: 'safe-retry',
      operationKey: 'op-key-1',
      fingerprint: 'fp-1',
    });
  });
});

describe('remove and list', () => {
  it('removes a stored row', async () => {
    await writeOutboxRow('u1', safeRetryRow({ fingerprint: 'fp' }));
    await removeOutboxRow('u1', 'fp');
    await expect(listOutboxRows('u1')).resolves.toEqual([]);
  });

  it('resolves true for a committed remove', async () => {
    await writeOutboxRow('u1', safeRetryRow({ fingerprint: 'fp' }));
    await expect(removeOutboxRow('u1', 'fp')).resolves.toBe(true);
    await expect(listOutboxRows('u1')).resolves.toEqual([]);
  });

  it('lists every row for one user', async () => {
    await writeOutboxRow('u1', safeRetryRow({ fingerprint: 'fp-1' }));
    await writeOutboxRow('u1', safeRetryRow({ fingerprint: 'fp-2', taxonomy: 'reconcile-first' }));
    const rows = await listOutboxRows('u1');
    expect(rows?.map(r => r.fingerprint).toSorted()).toEqual(['fp-1', 'fp-2']);
  });

  it('skips corrupt entries when listing', async () => {
    seedStoredValue('outbox:u1', 'fp-1', 'not-json{{{');
    await writeOutboxRow('u1', safeRetryRow({ fingerprint: 'fp-2' }));
    const rows = await listOutboxRows('u1');
    expect(rows?.map(r => r.fingerprint)).toEqual(['fp-2']);
  });

  it('loads all rows with one listValues query instead of per-row reads', async () => {
    seedStoredValue('outbox:u1', 'fp-1', JSON.stringify(safeRetryRow({ fingerprint: 'fp-1' })));
    seedStoredValue(
      'outbox:u1',
      'fp-2',
      JSON.stringify(safeRetryRow({ fingerprint: 'fp-2', taxonomy: 'reconcile-first' }))
    );
    seedStoredValue('outbox:u1', 'fp-corrupt', 'not-json{{{');

    const rows = await listOutboxRows('u1');

    expect(rows?.map(r => r.fingerprint)).toEqual(['fp-1', 'fp-2']);
    expect(kvMock.listValues).toHaveBeenCalledTimes(1);
    expect(kvMock.listValues).toHaveBeenCalledWith('outbox:u1');
    expect(kvMock.listEntries).not.toHaveBeenCalled();
  });

  it('returns null when the store read fails, never an empty list', async () => {
    // A failed read must not read as "no stored rows": a caller that trusts an
    // empty list mints a fresh operation key and can duplicate the mutation.
    kvMock.listValues.mockRejectedValueOnce(new Error('kv down'));
    await expect(listOutboxRows('u1')).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'mutation-outbox', 'error.operation': 'list' },
    });
  });
});

describe('epoch fence', () => {
  it('skips a queued write whose epoch moved before it ran', async () => {
    // The first write for the key holds the chain (slow setItem); the second
    // queues behind it and captures the same epoch. Bumping the epoch before
    // the first settles makes the second write skip its setItem.
    let releaseFirst: (() => void) | undefined = undefined;
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    kvMock.setItem.mockImplementationOnce(async (scope, k, v) => {
      await gate;
      kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
      nextUpdatedAt += 1;
    });

    const first = writeOutboxRow('u1', safeRetryRow({ fingerprint: 'fp' }));
    const second = writeOutboxRow(
      'u1',
      safeRetryRow({ fingerprint: 'fp', operationKey: 'op-key-2' })
    );
    bumpAuthEpoch();
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- resolver assigned synchronously
    releaseFirst!();
    await Promise.all([first, second]);

    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    expect(inFlightSaveCount()).toBe(0);
  });
});

describe('durable operation-key preservation', () => {
  it('preserves the first operationKey across concurrent writes for one fingerprint', async () => {
    const first = writeOutboxRow(
      'u1',
      safeRetryRow({ operationKey: 'first-key', fingerprint: 'fp-1' })
    );
    const second = writeOutboxRow(
      'u1',
      safeRetryRow({ operationKey: 'second-key', fingerprint: 'fp-1' })
    );

    await expect(Promise.all([first, second])).resolves.toEqual(['first-key', 'first-key']);
    await expect(listOutboxRows('u1')).resolves.toMatchObject([
      { fingerprint: 'fp-1', operationKey: 'first-key' },
    ]);
  });

  it('does not reuse a key stored under a different taxonomy', async () => {
    await writeOutboxRow(
      'u1',
      safeRetryRow({
        operationKey: 'safe-key',
        fingerprint: 'fp-1',
        taxonomy: 'reconcile-first',
      })
    );
    await expect(
      writeOutboxRow('u1', safeRetryRow({ operationKey: 'new-key', fingerprint: 'fp-1' }))
    ).resolves.toBe('new-key');
  });
});

describe('write rejection boundary', () => {
  it('reports and swallows a failed write so the mutation is never blocked', async () => {
    kvMock.setItem.mockRejectedValueOnce(new Error('kv down'));
    await expect(writeOutboxRow('u1', safeRetryRow())).resolves.toBe('op-key-1');
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'mutation-outbox', 'error.operation': 'write' },
    });
  });

  it('keeps the queued mutation a storage error quotes out of the report', async () => {
    kvMock.setItem.mockRejectedValueOnce(
      new Error('Failed query: insert into kv\nparams: outbox:u1,fp,"private words"')
    );
    await writeOutboxRow('u1', safeRetryRow());

    const reported = vi.mocked(Sentry.captureException).mock.calls[0]?.[0] as Error;
    expect(`${reported.message}\n${reported.stack ?? ''}`).not.toContain('private words');
  });

  it('reports and swallows a failed remove', async () => {
    kvMock.removeItem.mockRejectedValueOnce(new Error('kv down'));
    await expect(removeOutboxRow('u1', 'fp')).resolves.toBe(false);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'mutation-outbox', 'error.operation': 'remove' },
    });
  });
});
