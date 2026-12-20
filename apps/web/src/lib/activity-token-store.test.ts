import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { canonicalizeStoredActivityTokens } from './activity-token-store';

type StoredRow = {
  id: string;
  token: string;
  sessionId: string | null;
  grantId: string | null;
  grantRevision: number | null;
  retiredAt: string | null;
  operationSequence: number;
  updatedAt: string | null;
};

function fakeTx(rows: StoredRow[]) {
  const deletedIds: string[] = [];
  const executed: string[] = [];
  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => rows,
        }),
      }),
    }),
    delete: () => ({
      where: async (condition: unknown) => {
        deletedIds.push(String(condition));
      },
    }),
    execute: async (query: unknown) => {
      executed.push(String(query));
    },
  };
  return { tx: tx as unknown as DrizzleTransaction, deletedIds, executed };
}

const TOKEN = 'ab'.repeat(32);

function storedRow(values: Partial<StoredRow> & { id: string; token: string }): StoredRow {
  return {
    sessionId: null,
    grantId: null,
    grantRevision: null,
    retiredAt: null,
    operationSequence: 0,
    updatedAt: '2026-11-28T00:00:00.000Z',
    ...values,
  };
}

describe('canonicalizeStoredActivityTokens', () => {
  it('keeps a grant-bound row when a newer legacy spelling shares its installation', async () => {
    const rows = [
      storedRow({
        id: 'legacy-row',
        token: TOKEN.toUpperCase(),
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'grant-row',
        token: TOKEN,
        grantId: 'grant-1',
        grantRevision: 3,
        operationSequence: 4,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, deletedIds, executed } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(deletedIds).toHaveLength(1);
    expect(executed).toEqual([]);
  });

  it('keeps a grant-bound tombstone and its operation sequence over a newer legacy spelling', async () => {
    const rows = [
      storedRow({
        id: 'legacy-row',
        token: TOKEN.toUpperCase(),
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'tombstone-row',
        token: TOKEN,
        grantId: 'grant-1',
        grantRevision: 3,
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 7,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, deletedIds, executed } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(deletedIds).toHaveLength(1);
    expect(executed).toEqual([]);
  });

  it('keeps a tombstone with the higher operation sequence when legacy spellings collide', async () => {
    const rows = [
      storedRow({
        id: 'active-row',
        token: TOKEN,
        operationSequence: 2,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'tombstone-row',
        token: TOKEN.toUpperCase(),
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 5,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, deletedIds, executed } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(deletedIds).toHaveLength(1);
    expect(executed).toHaveLength(1);
  });

  it('removes the spelling that lost before renaming the survivor to its canonical token', async () => {
    const rows = [
      storedRow({
        id: 'legacy-canonical',
        token: TOKEN,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'grant-row',
        token: TOKEN.toUpperCase(),
        grantId: 'grant-1',
        grantRevision: 3,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const events: string[] = [];
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => rows,
          }),
        }),
      }),
      delete: () => ({
        where: async () => {
          events.push('delete');
        },
      }),
      execute: async () => {
        events.push('update');
      },
    } as unknown as DrizzleTransaction;

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(events).toEqual(['delete', 'update']);
  });
});
