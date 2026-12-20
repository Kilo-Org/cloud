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

function sqlValues(query: unknown): unknown[] {
  if (Array.isArray(query)) return query.flatMap(sqlValues);
  if (query === null || typeof query !== 'object') return [query];
  if ('queryChunks' in query && Array.isArray(query.queryChunks)) {
    return query.queryChunks.flatMap(sqlValues);
  }
  if ('encoder' in query && 'value' in query) return [query.value];
  return [];
}

function fakeTx(rows: StoredRow[]) {
  const stored = rows.map(row => ({ ...row }));
  const deleted: StoredRow[] = [];
  const updates: Array<{ id: string; token: string; operationSequence: number }> = [];
  const events: string[] = [];
  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => stored,
        }),
      }),
    }),
    delete: () => ({
      where: async (condition: unknown) => {
        events.push('delete');
        const ids = new Set(
          sqlValues(condition).filter((value): value is string => typeof value === 'string')
        );
        for (let index = stored.length - 1; index >= 0; index -= 1) {
          const row = stored[index]!;
          if (!ids.has(row.id)) continue;
          deleted.push(row);
          stored.splice(index, 1);
        }
      },
    }),
    execute: async (query: unknown) => {
      events.push('update');
      const [token, operationSequence, id] = sqlValues(query);
      const row = stored.find(candidate => candidate.id === id);
      if (row === undefined) throw new Error('update target missing');
      row.token = token as string;
      row.operationSequence = operationSequence as number;
      updates.push({
        id: id as string,
        token: token as string,
        operationSequence: operationSequence as number,
      });
    },
  };
  return { tx: tx as unknown as DrizzleTransaction, rows: stored, deleted, updates, events };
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
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({ id: 'grant-row', token: TOKEN, operationSequence: 4 }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['legacy-row']);
    expect(updates).toEqual([]);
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
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'tombstone-row',
        token: TOKEN,
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 7,
      }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['legacy-row']);
    expect(updates).toEqual([]);
  });

  it('does not let a legacy spelling raise a grant-bound row operation sequence', async () => {
    const rows = [
      storedRow({
        id: 'grant-row',
        token: TOKEN,
        grantId: 'grant-1',
        grantRevision: 3,
        operationSequence: 2,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
      storedRow({
        id: 'newer-legacy-row',
        token: TOKEN.toUpperCase(),
        operationSequence: 9,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({ id: 'grant-row', token: TOKEN, operationSequence: 2 }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['newer-legacy-row']);
    expect(updates).toEqual([]);
  });

  it('does not let an older grant raise a newer grant operation sequence', async () => {
    const rows = [
      storedRow({
        id: 'newer-grant-row',
        token: TOKEN,
        grantId: 'grant-2',
        grantRevision: 5,
        operationSequence: 2,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
      storedRow({
        id: 'older-grant-row',
        token: TOKEN.toUpperCase(),
        grantId: 'grant-1',
        grantRevision: 2,
        operationSequence: 9,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({ id: 'newer-grant-row', token: TOKEN, operationSequence: 2 }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['older-grant-row']);
    expect(updates).toEqual([]);
  });

  it('carries the highest operation sequence from removed rows of the same grant', async () => {
    const rows = [
      storedRow({
        id: 'numbered-revision-row',
        token: TOKEN,
        grantId: 'grant-1',
        grantRevision: 3,
        operationSequence: 2,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
      storedRow({
        id: 'missing-revision-row',
        token: TOKEN.toUpperCase(),
        grantId: 'grant-1',
        grantRevision: null,
        operationSequence: 9,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'numbered-revision-row',
        token: TOKEN,
        grantRevision: 3,
        operationSequence: 9,
      }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['missing-revision-row']);
    expect(updates).toEqual([{ id: 'numbered-revision-row', token: TOKEN, operationSequence: 9 }]);
  });

  it('keeps the higher operation sequence when active spellings collide', async () => {
    const rows = [
      storedRow({
        id: 'newer-low-sequence-row',
        token: TOKEN,
        operationSequence: 2,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'older-high-sequence-row',
        token: TOKEN.toUpperCase(),
        operationSequence: 5,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'older-high-sequence-row',
        token: TOKEN,
        operationSequence: 5,
      }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['newer-low-sequence-row']);
    expect(updates).toEqual([
      { id: 'older-high-sequence-row', token: TOKEN, operationSequence: 5 },
    ]);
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
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'tombstone-row',
        token: TOKEN,
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 5,
      }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['active-row']);
    expect(updates).toEqual([{ id: 'tombstone-row', token: TOKEN, operationSequence: 5 }]);
  });

  it('keeps a retirement over an active spelling at the same sequence', async () => {
    const rows = [
      storedRow({
        id: 'active-row',
        token: TOKEN,
        grantId: 'grant-1',
        grantRevision: 3,
        operationSequence: 3,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'tombstone-row',
        token: TOKEN.toUpperCase(),
        grantId: 'grant-1',
        grantRevision: 3,
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 3,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'tombstone-row',
        token: TOKEN,
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 3,
      }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['active-row']);
    expect(updates).toEqual([{ id: 'tombstone-row', token: TOKEN, operationSequence: 3 }]);
  });

  it('keeps the newer grant revision when both spellings are grant bound', async () => {
    const rows = [
      storedRow({
        id: 'older-grant-row',
        token: TOKEN,
        grantId: 'grant-1',
        grantRevision: 2,
        operationSequence: 4,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'newer-grant-row',
        token: TOKEN.toUpperCase(),
        grantId: 'grant-1',
        grantRevision: 5,
        operationSequence: 4,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'newer-grant-row',
        token: TOKEN,
        grantRevision: 5,
        operationSequence: 4,
      }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['older-grant-row']);
    expect(updates).toEqual([{ id: 'newer-grant-row', token: TOKEN, operationSequence: 4 }]);
  });

  it('keeps a numbered grant revision over a missing one', async () => {
    const rows = [
      storedRow({
        id: 'missing-revision-row',
        token: TOKEN,
        grantId: 'grant-1',
        grantRevision: null,
        operationSequence: 4,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'numbered-revision-row',
        token: TOKEN.toUpperCase(),
        grantId: 'grant-1',
        grantRevision: 0,
        operationSequence: 4,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'numbered-revision-row',
        token: TOKEN,
        grantRevision: 0,
        operationSequence: 4,
      }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['missing-revision-row']);
    expect(updates).toEqual([{ id: 'numbered-revision-row', token: TOKEN, operationSequence: 4 }]);
  });

  it('keeps the newest row when ownership and operation sequence tie', async () => {
    const rows = [
      storedRow({
        id: 'z-older-row',
        token: TOKEN.toUpperCase(),
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
      storedRow({
        id: 'a-newer-row',
        token: TOKEN,
        updatedAt: '2026-11-28T00:00:02.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({ id: 'a-newer-row', token: TOKEN, operationSequence: 0 }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['z-older-row']);
    expect(updates).toEqual([]);
  });

  it('keeps the greater id when rows tie on every other field', async () => {
    const rows = [
      storedRow({ id: 'row-a', token: TOKEN, updatedAt: '2026-11-28T00:00:01.000Z' }),
      storedRow({ id: 'row-z', token: TOKEN.toUpperCase(), updatedAt: '2026-11-28T00:00:01.000Z' }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({ id: 'row-z', token: TOKEN, operationSequence: 0 }),
    ]);
    expect(deleted.map(row => row.id)).toEqual(['row-a']);
    expect(updates).toEqual([{ id: 'row-z', token: TOKEN, operationSequence: 0 }]);
  });

  it('keeps one row for each followed session', async () => {
    const rows = [
      storedRow({
        id: 'session-a-row',
        token: TOKEN.toUpperCase(),
        sessionId: 'session-a',
        updatedAt: '2026-11-28T00:00:02.000Z',
      }),
      storedRow({
        id: 'session-b-row',
        token: TOKEN,
        sessionId: 'session-b',
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(remaining).toEqual([
      expect.objectContaining({ id: 'session-a-row', token: TOKEN, sessionId: 'session-a' }),
      expect.objectContaining({ id: 'session-b-row', token: TOKEN, sessionId: 'session-b' }),
    ]);
    expect(deleted).toEqual([]);
    expect(updates).toEqual([{ id: 'session-a-row', token: TOKEN, operationSequence: 0 }]);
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
    const { tx, rows: remaining, events } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(events).toEqual(['delete', 'update']);
    expect(remaining).toEqual([expect.objectContaining({ id: 'grant-row', token: TOKEN })]);
  });
});
