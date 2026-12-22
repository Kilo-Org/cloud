import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { FEED_MAX_ENTRIES } from '../../src/revocation/entries';
import { readFeedEntries, revocationFeedWatermark } from '../../src/revocation/store';

const T0 = 1_800_000_000_000;
const dialect = new PgDialect();

type Row = {
  rev: number;
  kind: string | null;
  id: string | null;
  revoked_before: number | null;
  revoked_at: number | null;
  expires_at: number | null;
};

function fakeStore(rows: readonly Row[]) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const execute = vi.fn(async (query: SQL) => {
    queries.push(dialect.sqlToQuery(query));
    return { rows };
  });
  const drizzle = vi.fn(async (work: (db: { execute: typeof execute }) => PromiseLike<unknown>) =>
    work({ execute })
  );
  const transaction = vi.fn(async () => {
    throw new Error('readFeedEntries must not start a transaction');
  });
  return {
    store: { drizzle, transaction } as unknown as IdentityStore,
    queries,
    drizzle,
    transaction,
  };
}

const entryRow = (id: string): Row => ({
  rev: 7,
  kind: 'grant',
  id,
  revoked_before: null,
  revoked_at: T0,
  expires_at: T0 + 1_200_000,
});

const emptyRow: Row = {
  rev: 7,
  kind: null,
  id: null,
  revoked_before: null,
  revoked_at: null,
  expires_at: null,
};

describe('readFeedEntries', () => {
  it('reads a feed_seq delta in one standalone SELECT with no transaction', async () => {
    const { store, queries, drizzle, transaction } = fakeStore([entryRow('g-1')]);
    const result = await readFeedEntries(store, { kind: 'since', afterSeq: 5 });
    expect(result).toEqual({
      status: 'read',
      rev: 7,
      entries: [
        {
          kind: 'grant',
          id: 'g-1',
          revokedBefore: null,
          revokedAt: T0,
          expiresAt: T0 + 1_200_000,
        },
      ],
    });
    expect(drizzle).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    expect(queries).toHaveLength(1);
    const [{ sql, params }] = queries;
    expect(sql).toMatch(/LEFT JOIN LATERAL/i);
    expect(sql).toMatch(/feed_seq\s*>\s*\$\d+/);
    expect(sql).toMatch(/meta\.rev\s*>\s*\$\d+/);
    expect(sql).toMatch(
      /floor\(extract\(epoch FROM entry\.revoked_before\) \* 1000\)::float8 AS revoked_before/i
    );
    expect(sql).toMatch(
      /floor\(extract\(epoch FROM entry\.feed_expires_at\) \* 1000\)::float8 AS expires_at/i
    );
    expect(sql).toMatch(/feed_expires_at > now\(\)/i);
    expect(params).toContain(5);
    expect(params).toContain(FEED_MAX_ENTRIES + 1);
  });

  it('drops non-entry columns before strict parsing', async () => {
    const row = { ...entryRow('g-2'), extra: 'ignored' } as Row;
    const { store } = fakeStore([row]);
    await expect(readFeedEntries(store, { kind: 'since', afterSeq: 0 })).resolves.toEqual({
      status: 'read',
      rev: 7,
      entries: [
        {
          kind: 'grant',
          id: 'g-2',
          revokedBefore: null,
          revokedAt: T0,
          expiresAt: T0 + 1_200_000,
        },
      ],
    });
  });

  it('scans every live entry for an all read', async () => {
    const { store, queries } = fakeStore([entryRow('g-1')]);
    const result = await readFeedEntries(store, { kind: 'all' });
    expect(result.status).toBe('read');
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).not.toMatch(/feed_seq\s*>/);
    expect(queries[0].sql).toMatch(
      /floor\(extract\(epoch FROM entry\.feed_expires_at\) \* 1000\)::float8 AS expires_at/i
    );
    expect(queries[0].sql).toMatch(/feed_expires_at > now\(\)/i);
  });

  it('returns an empty delta and the meta rev when the lateral join is null-padded', async () => {
    const { store } = fakeStore([emptyRow]);
    await expect(readFeedEntries(store, { kind: 'since', afterSeq: 7 })).resolves.toEqual({
      status: 'read',
      rev: 7,
      entries: [],
    });
  });

  it('returns too_many when a read matches more than the cap', async () => {
    const rows = Array.from({ length: FEED_MAX_ENTRIES + 1 }, (_, index) => entryRow(`g-${index}`));
    const { store } = fakeStore(rows);
    await expect(readFeedEntries(store, { kind: 'since', afterSeq: 0 })).resolves.toEqual({
      status: 'too_many',
      limit: FEED_MAX_ENTRIES,
    });
  });

  it('rejects invalid column values in backfill rows', async () => {
    const invalid: Row[] = [
      { ...entryRow('g-1'), revoked_at: 0 },
      { ...entryRow('g-1'), expires_at: -1 },
      { ...entryRow('g-1'), revoked_before: T0 },
      { ...entryRow('g-1'), kind: 'subject', revoked_before: null },
      { ...entryRow('g-1'), id: 'a'.repeat(256) },
      { ...entryRow('g-1'), id: '𐀀'.repeat(256) },
      { ...entryRow('g-1'), kind: 'unknown', id: 'x' },
    ];
    for (const row of invalid) {
      const { store } = fakeStore([row]);
      await expect(readFeedEntries(store, { kind: 'since', afterSeq: 0 })).rejects.toThrow();
    }
  });
});

describe('revocationFeedWatermark', () => {
  function fakeTx(rows: readonly { rev: unknown }[]) {
    const tx = {
      select: () => ({
        from: () => ({
          where: async () => rows,
        }),
      }),
    } as unknown as UtsDb;
    return tx;
  }

  it('returns a number when the driver decodes int8 as BigInt', async () => {
    const rev = await revocationFeedWatermark(fakeTx([{ rev: 42n }]));
    expect(rev).toBe(42);
    expect(typeof rev).toBe('number');
  });

  it('returns zero when the singleton meta row is absent', async () => {
    await expect(revocationFeedWatermark(fakeTx([]))).resolves.toBe(0);
  });
});
