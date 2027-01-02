import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeTransaction } from './worktree-deletion';
import {
  appendWorktreeSessionManifestEntry,
  lockWorktreeManifests,
  readWorktreeSessionManifest,
  removeDeletedSessionsFromManifests,
  removeWorktreeSessionManifestSessions,
  sessionManifestContainsSession,
} from './worktree-session-manifest';

const first = {
  sessionId: 'ses_11111111111111111111111111',
  cloudAgentSessionId: 'agent_legacy_session',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const second = {
  sessionId: 'ses_22222222222222222222222222',
  cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222' as const,
  createdAt: '2026-01-02T00:00:00.000Z',
};

describe('worktree session manifest', () => {
  it('preserves legacy IDs and reports an unreadable manifest as empty', () => {
    expect(readWorktreeSessionManifest([first, second])).toEqual({
      entries: [first, second],
      valid: true,
    });
    expect(readWorktreeSessionManifest(null)).toEqual({ entries: [], valid: false });
    expect(readWorktreeSessionManifest([{ ...first, cloudAgentSessionId: '' }])).toEqual({
      entries: [],
      valid: false,
    });
  });

  it('appends in creation order and never rewrites an existing entry', () => {
    const one = appendWorktreeSessionManifestEntry([], first);
    const two = appendWorktreeSessionManifestEntry(one, second);
    const replay = appendWorktreeSessionManifestEntry(two, {
      ...first,
      createdAt: '2026-02-01T00:00:00.000Z',
    });
    expect(two).toEqual([first, second]);
    expect(replay).toEqual([first, second]);
  });

  it('encodes arbitrary ids into a bound JSONB containment probe', () => {
    const dialect = new PgDialect();
    for (const field of ['sessionId', 'cloudAgentSessionId'] as const) {
      const value = `ses_${field}'"\\}]`;
      const query = dialect.sqlToQuery(sessionManifestContainsSession(field, value));
      expect(query.sql).toContain('@>');
      expect(query.sql).toContain('::jsonb');
      expect(query.sql).not.toContain('jsonb_array_elements');
      expect(query.sql).not.toContain(value);
      expect(query.params).toEqual([JSON.stringify([{ [field]: value }])]);
    }
  });

  it('treats lone surrogates and NUL as matches-nothing rather than a failing jsonb cast', () => {
    const dialect = new PgDialect();
    for (const value of ['ses_\ud800', 'ses_\udc00', 'ses_\0']) {
      const query = dialect.sqlToQuery(sessionManifestContainsSession('sessionId', value));
      expect(query.sql).not.toContain('::jsonb');
      expect(query.params).toEqual([]);
    }
  });

  it('removes only the named sessions and keeps the remaining order', () => {
    const third = {
      ...second,
      sessionId: 'ses_33333333333333333333333333',
      createdAt: '2026-01-03T00:00:00.000Z',
    };
    expect(
      removeWorktreeSessionManifestSessions([first, second, third], [second.sessionId])
    ).toEqual([first, third]);
    expect(
      removeWorktreeSessionManifestSessions([first], ['ses_99999999999999999999999999'])
    ).toEqual([first]);
  });
});

type RecordedStatement = {
  kind: 'select' | 'update' | 'execute';
  sql: string;
  params: unknown[];
  orderBy?: string;
  lock?: unknown;
  set?: Record<string, unknown>;
};

type SelectBuilder = {
  from: () => SelectBuilder;
  where: (value: unknown) => SelectBuilder;
  orderBy: (value: unknown) => SelectBuilder;
  limit: () => SelectBuilder;
  for: (value: unknown) => SelectBuilder;
  then: (
    resolve: (value: unknown) => unknown,
    reject?: (reason: unknown) => unknown
  ) => Promise<unknown>;
};

type UpdateBuilder = {
  set: (next: Record<string, unknown>) => UpdateBuilder;
  where: (condition: unknown) => Promise<void>;
};

function createRecordingTransaction(initial: Record<string, unknown>) {
  const manifests = new Map<string, unknown>(
    Object.entries(initial).map(([id, manifest]) => [id, structuredClone(manifest)])
  );
  const statements: RecordedStatement[] = [];
  const dialect = new PgDialect();

  const queryOf = (expression: unknown) => {
    if (expression && typeof expression === 'object' && 'queryChunks' in expression) {
      return dialect.sqlToQuery(expression as SQL);
    }
    return undefined;
  };
  const collectStrings = (value: unknown, output: string[]) => {
    if (typeof value === 'string') output.push(value);
    else if (Array.isArray(value)) for (const item of value) collectStrings(item, output);
  };
  const matchingWorktreeIds = (condition: unknown) => {
    const query = queryOf(condition);
    if (!query) return [];
    const values: string[] = [];
    for (const param of query.params) collectStrings(param, values);
    return [...new Set(values.filter(value => manifests.has(value)))].sort();
  };

  const select = () => {
    let condition: unknown;
    let orderBy: unknown;
    let lock: unknown;
    const builder: SelectBuilder = {
      from: () => builder,
      where: (value: unknown) => {
        condition = value;
        return builder;
      },
      orderBy: (value: unknown) => {
        orderBy = value;
        return builder;
      },
      limit: () => builder,
      for: (value: unknown) => {
        lock = value;
        return builder;
      },
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
        const query = queryOf(condition);
        const order = queryOf(orderBy);
        statements.push({
          kind: 'select',
          sql: query?.sql ?? '',
          params: query?.params ?? [],
          orderBy: order?.sql,
          lock,
        });
        const rows = matchingWorktreeIds(condition).map(worktree_id => ({
          worktree_id,
          session_manifest: structuredClone(manifests.get(worktree_id)),
        }));
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return builder;
  };

  const update = () => {
    let values: Record<string, unknown> = {};
    const builder: UpdateBuilder = {
      set: (next: Record<string, unknown>) => {
        values = next;
        return builder;
      },
      where: (condition: unknown) => {
        const query = queryOf(condition);
        statements.push({
          kind: 'update',
          sql: query?.sql ?? '',
          params: query?.params ?? [],
          set: values,
        });
        if ('session_manifest' in values) {
          for (const worktreeId of matchingWorktreeIds(condition)) {
            manifests.set(worktreeId, structuredClone(values.session_manifest));
          }
        }
        return Promise.resolve();
      },
    };
    return builder;
  };

  const execute = (expression: unknown) => {
    const query = queryOf(expression) ?? { sql: '', params: [] };
    statements.push({ kind: 'execute', sql: query.sql, params: query.params });
    for (const param of query.params) {
      if (typeof param !== 'string') continue;
      try {
        const parsed: unknown = JSON.parse(param);
        if (!Array.isArray(parsed)) continue;
        for (const update of parsed) {
          if (
            update !== null &&
            typeof update === 'object' &&
            'worktree_id' in update &&
            'session_manifest' in update &&
            typeof update.worktree_id === 'string'
          ) {
            if (manifests.has(update.worktree_id)) {
              manifests.set(update.worktree_id, structuredClone(update.session_manifest));
            }
          }
        }
      } catch {
        // Not a JSON batch payload.
      }
    }
    return Promise.resolve({ rows: [] });
  };

  return {
    tx: { select, update, execute } as unknown as WorktreeTransaction,
    statements,
    manifests,
  };
}

const entry = (index: number) => ({
  sessionId: `ses_${String(index).padStart(26, '0')}`,
  cloudAgentSessionId: `workspace_${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
  createdAt: `2026-01-${String(index).padStart(2, '0')}T00:00:00.000Z`,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('worktree manifest batch operations', () => {
  it('skips locking queries for empty input and deduplicates ids in one ordered lock', async () => {
    const empty = createRecordingTransaction({});
    await lockWorktreeManifests(empty.tx, []);
    expect(empty.statements).toEqual([]);

    const recorded = createRecordingTransaction({ worktree_b: [], worktree_a: [] });
    await lockWorktreeManifests(recorded.tx, ['worktree_b', 'missing', 'worktree_a', 'worktree_b']);
    expect(recorded.statements).toHaveLength(1);
    const [lock] = recorded.statements;
    expect(lock?.kind).toBe('select');
    expect(lock?.lock).toBe('update');
    expect(lock?.orderBy).toMatch(/asc/i);
    expect(lock?.params).toEqual([['missing', 'worktree_a', 'worktree_b']]);
  });

  it('skips manifest queries for empty and null-workspace inputs', async () => {
    const recorded = createRecordingTransaction({ worktree_a: [] });
    await removeDeletedSessionsFromManifests(recorded.tx, []);
    await removeDeletedSessionsFromManifests(recorded.tx, [
      { session_id: entry(1).sessionId, cloud_agent_worktree_id: null },
    ]);
    expect(recorded.statements).toEqual([]);
  });

  it('reads locked workspaces once and updates only changed rows once', async () => {
    const a1 = entry(1);
    const a2 = entry(2);
    const b1 = entry(3);
    const b2 = entry(4);
    const b3 = entry(5);
    const c1 = entry(6);
    const invalidManifest = { broken: true };
    const recorded = createRecordingTransaction({
      worktree_a: [a1, a2],
      worktree_b: [b1, b2, b3],
      worktree_c: [c1],
      worktree_invalid: invalidManifest,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await removeDeletedSessionsFromManifests(recorded.tx, [
      { session_id: a2.sessionId, cloud_agent_worktree_id: 'worktree_a' },
      { session_id: a2.sessionId, cloud_agent_worktree_id: 'worktree_a' },
      { session_id: b2.sessionId, cloud_agent_worktree_id: 'worktree_b' },
      { session_id: b1.sessionId, cloud_agent_worktree_id: 'worktree_b' },
      { session_id: entry(9).sessionId, cloud_agent_worktree_id: 'worktree_c' },
      { session_id: entry(10).sessionId, cloud_agent_worktree_id: 'worktree_invalid' },
      { session_id: entry(11).sessionId, cloud_agent_worktree_id: 'worktree_missing' },
      { session_id: entry(12).sessionId, cloud_agent_worktree_id: null },
    ]);

    expect(recorded.manifests.get('worktree_a')).toEqual([a1]);
    expect(recorded.manifests.get('worktree_b')).toEqual([b3]);
    expect(recorded.manifests.get('worktree_c')).toEqual([c1]);
    expect(recorded.manifests.get('worktree_invalid')).toEqual(invalidManifest);

    expect(recorded.statements.map(statement => statement.kind)).toEqual(['select', 'execute']);
    const [read, update] = recorded.statements;
    expect(read?.lock).toBe('update');
    expect(read?.orderBy).toMatch(/asc/i);
    expect(read?.params).toEqual([
      ['worktree_a', 'worktree_b', 'worktree_c', 'worktree_invalid', 'worktree_missing'],
    ]);
    expect(update?.params).toHaveLength(1);
    expect(update?.sql).toContain('jsonb_to_recordset');
    expect(update?.sql).toContain('updated_at = now()');
    expect(JSON.parse(String(update?.params[0]))).toEqual([
      { worktree_id: 'worktree_a', session_manifest: [a1] },
      { worktree_id: 'worktree_b', session_manifest: [b3] },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'worktree_session_manifest_invalid',
      worktreeId: 'worktree_invalid',
    });
  });

  it('keeps lock, read, and update statement counts constant as workspaces grow', async () => {
    for (const count of [2, 12]) {
      const worktreeIds = Array.from(
        { length: count },
        (_, index) => `worktree_${String(index).padStart(2, '0')}`
      );
      const remaining = entry(1);
      const initial = Object.fromEntries(
        worktreeIds.map(worktreeId => [worktreeId, [remaining, entry(2)]])
      );
      const recorded = createRecordingTransaction(initial);

      await lockWorktreeManifests(recorded.tx, worktreeIds);
      await removeDeletedSessionsFromManifests(
        recorded.tx,
        worktreeIds.flatMap(worktreeId => {
          const row = { session_id: entry(2).sessionId, cloud_agent_worktree_id: worktreeId };
          return [row, row];
        })
      );

      expect(recorded.statements.filter(statement => statement.kind === 'select')).toHaveLength(2);
      expect(recorded.statements.filter(statement => statement.kind === 'update')).toHaveLength(0);
      expect(recorded.statements.filter(statement => statement.kind === 'execute')).toHaveLength(1);
      for (const worktreeId of worktreeIds) {
        expect(recorded.manifests.get(worktreeId)).toEqual([remaining]);
      }
    }
  });
});
