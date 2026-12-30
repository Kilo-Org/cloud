import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  canonicalizeLoadedActivityTokens,
  canonicalizeStoredActivityTokens,
  loadStoredActivityTokenRows,
  widgetOwnershipAllows,
  widgetRetirementSession,
} from './activity-token-store';

const dialect = new PgDialect();

type StoredRow = {
  id: string;
  userId: string;
  token: string;
  kind: 'ios_widget' | 'ios_activity';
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

function fakeTx(rows: StoredRow[], options: { scanLimit?: number } = {}) {
  const stored = rows.map(row => ({ ...row }));
  const deleted: StoredRow[] = [];
  const updates: Array<{ id: string; token: string; operationSequence: number }> = [];
  const updateSql: string[] = [];
  const events: string[] = [];
  const limits: number[] = [];
  const selectConditions: unknown[] = [];
  let selects = 0;
  const tx = {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          selectConditions.push(condition);
          return {
            limit: async (limit: number) => {
              limits.push(limit);
              selects += 1;
              if (selects === 1) {
                return stored.slice(0, Math.min(limit, options.scanLimit ?? limit));
              }
              return stored.filter(row => row.sessionId === null).slice(0, limit);
            },
          };
        },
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
      updateSql.push(dialect.sqlToQuery(query as SQL).sql);
      const values = sqlValues(query);
      if (values.length === 0 || values.length % 4 !== 0) {
        throw new Error('unexpected update parameter shape');
      }
      for (let index = 0; index < values.length; index += 4) {
        const [id, token, operationSequence, clearSession] = values.slice(index, index + 4);
        const row = stored.find(candidate => candidate.id === id);
        if (row === undefined) throw new Error('update target missing');
        row.token = token as string;
        row.operationSequence = operationSequence as number;
        if (clearSession === true) row.sessionId = null;
        updates.push({
          id: id as string,
          token: token as string,
          operationSequence: operationSequence as number,
        });
      }
    },
  };
  return {
    tx: tx as unknown as DrizzleTransaction,
    rows: stored,
    deleted,
    updates,
    updateSql,
    events,
    limits,
    selectConditions,
    selectCount: () => selects,
  };
}

const TOKEN = 'ab'.repeat(32);

function storedRow(values: Partial<StoredRow> & { id: string; token: string }): StoredRow {
  return {
    userId: 'account-a',
    kind: 'ios_activity',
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

  it('keeps widget rows of different accounts apart when folding widget sessions', async () => {
    const rows = [
      storedRow({
        id: 'retirement-row',
        userId: 'account-b',
        kind: 'ios_widget',
        token: TOKEN,
        sessionId: widgetRetirementSession('account-b'),
        retiredAt: '2026-11-28T00:00:02.000Z',
        operationSequence: 5,
      }),
      storedRow({
        id: 'active-row',
        userId: 'account-c',
        kind: 'ios_widget',
        token: TOKEN.toUpperCase(),
        grantId: 'grant-c',
        grantRevision: 3,
        operationSequence: 1,
      }),
    ];
    const { tx, rows: remaining, deleted } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN, {
      foldWidgetSessions: true,
      widgetRetirementUserId: 'account-b',
    });

    expect(deleted).toEqual([]);
    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'retirement-row',
        sessionId: widgetRetirementSession('account-b'),
        operationSequence: 5,
      }),
      expect.objectContaining({
        id: 'active-row',
        token: TOKEN,
        sessionId: null,
        operationSequence: 1,
      }),
    ]);
  });

  it('folds session-null widget spellings of different accounts into one canonical row', async () => {
    const rows = [
      storedRow({
        id: 'legacy-row',
        userId: 'account-a',
        kind: 'ios_widget',
        token: TOKEN.toUpperCase(),
        operationSequence: 4,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'grant-row',
        userId: 'account-b',
        kind: 'ios_widget',
        token: TOKEN,
        grantId: 'grant-b',
        grantRevision: 3,
        operationSequence: 1,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN, {
      foldWidgetSessions: true,
      widgetRetirementUserId: 'account-b',
    });

    expect(deleted.map(row => row.id)).toEqual(['legacy-row']);
    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'grant-row',
        userId: 'account-b',
        token: TOKEN,
        sessionId: null,
        operationSequence: 1,
      }),
    ]);
    expect(updates).toEqual([]);
  });

  it('keeps a null session distinct from an empty session key', async () => {
    const rows = [
      storedRow({
        id: 'null-row',
        token: TOKEN,
        sessionId: null,
        updatedAt: '2026-11-28T00:00:03.000Z',
      }),
      storedRow({
        id: 'empty-row',
        token: TOKEN.toUpperCase(),
        sessionId: '',
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, rows: remaining, deleted, updates } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(deleted).toEqual([]);
    expect(remaining).toEqual([
      expect.objectContaining({ id: 'null-row', token: TOKEN, sessionId: null }),
      expect.objectContaining({ id: 'empty-row', token: TOKEN, sessionId: '' }),
    ]);
    expect(updates).toEqual([{ id: 'empty-row', token: TOKEN, operationSequence: 0 }]);
  });

  it('does not clear a scoped retirement session while another account holds the pending key', async () => {
    const rows = [
      storedRow({
        id: 'retirement-row',
        userId: 'account-b',
        kind: 'ios_widget',
        token: TOKEN,
        sessionId: widgetRetirementSession('account-b'),
        retiredAt: '2026-11-28T00:00:02.000Z',
        operationSequence: 5,
      }),
      storedRow({
        id: 'active-row',
        userId: 'account-c',
        kind: 'ios_widget',
        token: TOKEN,
        retiredAt: null,
        operationSequence: 1,
      }),
    ];
    const { tx, rows: remaining, deleted } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN, {
      foldWidgetSessions: true,
      widgetRetirementUserId: 'account-b',
    });

    expect(deleted).toEqual([]);
    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'retirement-row',
        sessionId: widgetRetirementSession('account-b'),
      }),
      expect.objectContaining({
        id: 'active-row',
        sessionId: null,
        retiredAt: null,
      }),
    ]);
  });

  it('does not clear a scoped retirement session when the bounded scan omits a session-null row', async () => {
    const rows = [
      storedRow({
        id: 'retirement-row',
        userId: 'account-b',
        kind: 'ios_widget',
        token: TOKEN,
        sessionId: widgetRetirementSession('account-b'),
        retiredAt: '2026-11-28T00:00:02.000Z',
        operationSequence: 5,
      }),
      storedRow({
        id: 'active-row',
        userId: 'account-c',
        kind: 'ios_widget',
        token: TOKEN,
        retiredAt: null,
        operationSequence: 1,
      }),
    ];
    const { tx, rows: remaining, deleted, updates, events } = fakeTx(rows, { scanLimit: 1 });

    await canonicalizeStoredActivityTokens(tx, TOKEN, {
      foldWidgetSessions: true,
      widgetRetirementUserId: 'account-b',
    });

    expect(deleted).toEqual([]);
    expect(updates).toEqual([]);
    expect(events).toEqual([]);
    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'retirement-row',
        sessionId: widgetRetirementSession('account-b'),
      }),
      expect.objectContaining({
        id: 'active-row',
        sessionId: null,
        retiredAt: null,
      }),
    ]);
  });

  it('batches survivor updates and clears only the folded retirement session', async () => {
    const rows = [
      storedRow({
        id: 'retirement-row',
        userId: 'account-b',
        kind: 'ios_widget',
        token: TOKEN,
        sessionId: widgetRetirementSession('account-b'),
        retiredAt: '2026-11-28T00:00:02.000Z',
        operationSequence: 5,
      }),
      storedRow({
        id: 'session-row',
        token: TOKEN.toUpperCase(),
        sessionId: 'session-a',
        operationSequence: 2,
      }),
    ];
    const { tx, rows: remaining, updates, events } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN, {
      foldWidgetSessions: true,
      widgetRetirementUserId: 'account-b',
    });

    expect(events).toEqual(['update']);
    expect(updates).toEqual([
      { id: 'retirement-row', token: TOKEN, operationSequence: 5 },
      { id: 'session-row', token: TOKEN, operationSequence: 2 },
    ]);
    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'retirement-row',
        sessionId: null,
        operationSequence: 5,
      }),
      expect.objectContaining({
        id: 'session-row',
        sessionId: 'session-a',
        token: TOKEN,
        operationSequence: 2,
      }),
    ]);
  });

  it('casts batched operation sequences to bigint for values above the int4 range', async () => {
    const sequence = 3_000_000_000;
    const rows = [
      storedRow({
        id: 'large-sequence-row',
        token: TOKEN.toUpperCase(),
        operationSequence: sequence,
      }),
    ];
    const { tx, rows: remaining, updates, updateSql } = fakeTx(rows);

    await canonicalizeStoredActivityTokens(tx, TOKEN);

    expect(updates).toEqual([
      { id: 'large-sequence-row', token: TOKEN, operationSequence: sequence },
    ]);
    expect(remaining[0]?.operationSequence).toBe(sequence);
    expect(updateSql).toHaveLength(1);
    expect(updateSql[0]).toContain('::bigint');
    expect(updateSql[0]).not.toContain('::integer');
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

describe('loadStoredActivityTokenRows', () => {
  it('distinguishes complete scans from scans beyond the 10,000-row limit', async () => {
    const atLimit = Array.from({ length: 10_000 }, (_, index) =>
      storedRow({ id: `row-${index}`, token: TOKEN, updatedAt: null })
    );
    const complete = await loadStoredActivityTokenRows(fakeTx(atLimit).tx, TOKEN);
    expect(complete.complete).toBe(true);
    expect(complete.rows).toHaveLength(10_000);

    const overLimit = Array.from({ length: 10_001 }, (_, index) =>
      storedRow({ id: `row-${index}`, token: TOKEN, updatedAt: null })
    );
    const truncatedTx = fakeTx(overLimit);
    const truncated = await loadStoredActivityTokenRows(truncatedTx.tx, TOKEN);
    expect(truncated.complete).toBe(false);
    expect(truncated.rows).toEqual([]);
    expect(truncatedTx.limits).toEqual([10_001]);
  });

  it('stops at one foreign non-widget row instead of returning the full scan', async () => {
    const { tx, selectConditions } = fakeTx(
      [storedRow({ id: 'foreign-row', token: TOKEN, userId: 'account-b' })],
      { scanLimit: 1 }
    );
    const loaded = await loadStoredActivityTokenRows(tx, TOKEN, {
      stopAtForeignUserId: 'account-a',
    });
    const query = dialect.sqlToQuery(selectConditions[0] as SQL);

    expect(loaded.rows).toHaveLength(1);
    expect(query.sql).toContain('not exists');
    expect(query.sql).toContain('foreign_row.user_id <> $');
    expect(query.params).toContain('account-a');
  });
});

describe('canonicalizeLoadedActivityTokens', () => {
  it('canonicalizes a complete scan without extra selects and reports post-canonicalization survivors', async () => {
    const rows = [
      storedRow({
        id: 'retirement-row',
        userId: 'account-b',
        kind: 'ios_widget',
        token: TOKEN.toUpperCase(),
        sessionId: widgetRetirementSession('account-b'),
        retiredAt: '2026-11-28T00:00:02.000Z',
        operationSequence: 5,
        updatedAt: '2026-11-28T00:00:02.000Z',
      }),
      storedRow({
        id: 'duplicate-row',
        userId: 'account-b',
        kind: 'ios_widget',
        token: TOKEN,
        sessionId: widgetRetirementSession('account-b'),
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 2,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
    ];
    const { tx, rows: remaining, selectCount } = fakeTx(rows);
    const loaded = await loadStoredActivityTokenRows(tx, TOKEN);
    const selectsAfterLoad = selectCount();

    const result = await canonicalizeLoadedActivityTokens(tx, TOKEN, loaded, {
      foldWidgetSessions: true,
      widgetRetirementUserId: 'account-b',
    });

    expect(selectCount()).toBe(selectsAfterLoad);
    expect(result.foldedCount).toBe(2);
    expect(result.survivors).toEqual([
      expect.objectContaining({
        id: 'retirement-row',
        token: TOKEN,
        sessionId: null,
        operationSequence: 5,
      }),
    ]);
    expect(remaining).toEqual([
      expect.objectContaining({
        id: 'retirement-row',
        token: TOKEN,
        sessionId: null,
        operationSequence: 5,
      }),
    ]);
  });

  it('checks null-session occupancy from the full unfiltered loaded rows without extra selects', async () => {
    const rows = [
      storedRow({
        id: 'retirement-row',
        userId: 'account-b',
        kind: 'ios_widget',
        token: TOKEN.toUpperCase(),
        sessionId: widgetRetirementSession('account-b'),
        retiredAt: '2026-11-28T00:00:02.000Z',
        operationSequence: 5,
      }),
      storedRow({
        id: 'null-row',
        userId: 'account-c',
        kind: 'ios_widget',
        token: TOKEN,
        sessionId: null,
        operationSequence: 1,
      }),
    ];
    const { tx, selectCount } = fakeTx(rows);
    const loaded = await loadStoredActivityTokenRows(tx, TOKEN);
    const selectsAfterLoad = selectCount();

    const result = await canonicalizeLoadedActivityTokens(tx, TOKEN, loaded, {
      userId: 'account-b',
      kind: 'ios_widget',
      foldWidgetSessions: true,
      widgetRetirementUserId: 'account-b',
    });

    expect(selectCount()).toBe(selectsAfterLoad);
    expect(result.foldedCount).toBe(1);
    expect(result.survivors).toEqual([
      expect.objectContaining({
        id: 'retirement-row',
        token: TOKEN,
        sessionId: widgetRetirementSession('account-b'),
      }),
    ]);
  });

  it('falls back to targeted selects when the loaded scan is truncated', async () => {
    const rows = [
      storedRow({
        id: 'retirement-row',
        userId: 'account-b',
        kind: 'ios_widget',
        token: TOKEN.toUpperCase(),
        sessionId: widgetRetirementSession('account-b'),
        retiredAt: '2026-11-28T00:00:02.000Z',
        operationSequence: 5,
      }),
      storedRow({
        id: 'null-row',
        userId: 'account-c',
        kind: 'ios_widget',
        token: TOKEN,
        sessionId: null,
        operationSequence: 1,
      }),
    ];
    const { tx, selectCount } = fakeTx(rows);

    const result = await canonicalizeLoadedActivityTokens(
      tx,
      TOKEN,
      { rows: [], complete: false },
      {
        foldWidgetSessions: true,
        widgetRetirementUserId: 'account-b',
      }
    );

    expect(selectCount()).toBe(2);
    expect(result.survivors).toEqual([
      expect.objectContaining({
        id: 'retirement-row',
        sessionId: widgetRetirementSession('account-b'),
      }),
      expect.objectContaining({ id: 'null-row', sessionId: null }),
    ]);
  });
});

describe('widgetOwnershipAllows', () => {
  const row = (values: Partial<StoredRow>) => ({
    grantId: null,
    grantRevision: null,
    retiredAt: null,
    operationSequence: 3,
    ...values,
  });

  it('matches SQL coalesce semantics for legacy grants', () => {
    expect(widgetOwnershipAllows(row({ operationSequence: 3 }), null, null, 3, 'claim')).toBe(true);
    expect(widgetOwnershipAllows(row({ grantId: 'grant-row' }), null, null, 3, 'claim')).toBe(
      false
    );
    expect(widgetOwnershipAllows(row({ operationSequence: 4 }), null, null, 3, 'retire')).toBe(
      false
    );
    expect(
      widgetOwnershipAllows(
        row({ grantId: 'grant-row', operationSequence: 1 }),
        null,
        null,
        3,
        'claim'
      )
    ).toBe(false);
  });

  it('matches SQL coalesce semantics for claim and retire sequence ordering', () => {
    expect(widgetOwnershipAllows(row({ operationSequence: 3 }), 'grant-a', 2, 3, 'claim')).toBe(
      true
    );
    expect(
      widgetOwnershipAllows(
        row({
          grantId: 'grant-a',
          operationSequence: 3,
          retiredAt: '2026-11-28T00:00:00.000Z',
        }),
        'grant-a',
        2,
        3,
        'claim'
      )
    ).toBe(false);
    expect(
      widgetOwnershipAllows(
        row({
          grantId: 'grant-a',
          operationSequence: 4,
          retiredAt: '2026-11-28T00:00:00.000Z',
        }),
        'grant-a',
        2,
        3,
        'claim'
      )
    ).toBe(false);
    expect(
      widgetOwnershipAllows(
        row({
          grantId: 'grant-a',
          operationSequence: 4,
          retiredAt: '2026-11-28T00:00:00.000Z',
        }),
        'grant-a',
        2,
        3,
        'retire'
      )
    ).toBe(false);
    expect(
      widgetOwnershipAllows(
        row({
          grantId: 'grant-a',
          operationSequence: 3,
          retiredAt: '2026-11-28T00:00:00.000Z',
        }),
        'grant-a',
        2,
        3,
        'retire'
      )
    ).toBe(true);
  });

  it('matches SQL coalesce semantics for grant revisions and unknown grants', () => {
    expect(widgetOwnershipAllows(row({ grantId: 'grant-a' }), 'grant-a', null, 3, 'retire')).toBe(
      true
    );
    expect(
      widgetOwnershipAllows(
        row({ grantId: 'grant-b', grantRevision: 4 }),
        'grant-a',
        null,
        3,
        'retire'
      )
    ).toBe(false);
    expect(
      widgetOwnershipAllows(
        row({ grantId: 'grant-b', grantRevision: 4 }),
        'grant-a',
        4,
        3,
        'retire'
      )
    ).toBe(false);
    expect(
      widgetOwnershipAllows(
        row({ grantId: 'grant-b', grantRevision: 4 }),
        'grant-a',
        5,
        3,
        'retire'
      )
    ).toBe(true);
    expect(
      widgetOwnershipAllows(
        row({ grantId: 'grant-b', grantRevision: null }),
        'grant-a',
        0,
        3,
        'retire'
      )
    ).toBe(true);
  });
});
