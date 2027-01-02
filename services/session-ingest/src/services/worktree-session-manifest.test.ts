import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  appendWorktreeSessionManifestEntry,
  readWorktreeSessionManifest,
  removeWorktreeSessionManifestSessions,
  lockWorktreeManifests,
  removeDeletedSessionsFromManifests,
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

type ManifestEntry = typeof first;

type RecordedSelect = {
  projection: Record<string, unknown>;
  where: unknown;
  orderBy: unknown;
  limitCalled: boolean;
  lock: string | undefined;
};

function createFakeTransaction(initial: Record<string, unknown>) {
  const dialect = new PgDialect();
  const worktrees = new Map<string, unknown>(Object.entries(initial));
  const selects: RecordedSelect[] = [];
  const statements: string[] = [];
  const executed: { sql: string; params: unknown[] }[] = [];

  function resolveRows(record: RecordedSelect) {
    const query = dialect.sqlToQuery(record.where as never);
    const ids = query.params.map(String);
    const ordered = record.orderBy === undefined ? ids : [...ids].sort();
    return ordered
      .filter(id => worktrees.has(String(id)))
      .map(id => ({
        worktreeId: id,
        sessionManifest: worktrees.get(String(id)),
        session_manifest: worktrees.get(String(id)),
      }));
  }

  const tx = {
    select(projection: Record<string, unknown>) {
      const record: RecordedSelect = {
        projection,
        where: undefined,
        orderBy: undefined,
        limitCalled: false,
        lock: undefined,
      };
      const chain = {
        from() {
          return chain;
        },
        where(condition: unknown) {
          record.where = condition;
          return chain;
        },
        orderBy(ordering: unknown) {
          record.orderBy = ordering;
          return chain;
        },
        limit() {
          record.limitCalled = true;
          return chain;
        },
        for(mode: string) {
          record.lock = mode;
          selects.push(record);
          statements.push('select');
          return Promise.resolve(resolveRows(record));
        },
      };
      return chain;
    },
    update() {
      const chain = {
        set() {
          return chain;
        },
        where() {
          statements.push('update');
          return Promise.resolve();
        },
      };
      return chain;
    },
    execute(query: unknown) {
      const compiled = dialect.sqlToQuery(query as never);
      statements.push('execute');
      executed.push({ sql: compiled.sql, params: compiled.params });
      if (compiled.sql.trimStart().startsWith('UPDATE')) {
        const updates = JSON.parse(String(compiled.params[0])) as {
          worktree_id: string;
          session_manifest: unknown;
        }[];
        for (const update of updates) worktrees.set(update.worktree_id, update.session_manifest);
      }
      return Promise.resolve();
    },
  };

  return {
    tx: tx as never,
    worktrees,
    selects,
    statements,
    executed,
    dialect,
  };
}

describe('batched worktree manifest locking and removal', () => {
  it('issues zero queries for empty input', async () => {
    const fake = createFakeTransaction({});
    const locked = await lockWorktreeManifests(fake.tx, []);
    expect(locked.size).toBe(0);
    expect(fake.statements).toEqual([]);

    await removeDeletedSessionsFromManifests(fake.tx, []);
    expect(fake.statements).toEqual([]);
  });

  it('locks deduplicated worktree ids in ascending order with one query', async () => {
    const fake = createFakeTransaction({
      wb: [second],
      wa: [first],
    });
    const locked = await lockWorktreeManifests(fake.tx, ['wb', 'wa', 'wb']);
    expect(fake.statements).toEqual(['select']);
    expect(locked).toEqual(
      new Map([
        ['wa', [first]],
        ['wb', [second]],
      ])
    );

    const [record] = fake.selects;
    expect(record.lock).toBe('update');
    expect(record.limitCalled).toBe(false);
    expect(Object.keys(record.projection)).toEqual(['worktreeId', 'sessionManifest']);

    const whereQuery = fake.dialect.sqlToQuery(record.where as never);
    expect(whereQuery.sql).toContain('"worktree_id" in');
    expect(whereQuery.params).toEqual(['wa', 'wb']);
    const orderQuery = fake.dialect.sqlToQuery(record.orderBy as never);
    expect(orderQuery.sql).toContain('"worktree_id" asc');
  });

  it('reuses locked manifests without re-selecting and writes one jsonb update', async () => {
    const fake = createFakeTransaction({
      wa: [first, second],
      wb: [first],
    });
    const locked = await lockWorktreeManifests(fake.tx, ['wa', 'wb']);
    fake.statements.length = 0;
    fake.executed.length = 0;

    await removeDeletedSessionsFromManifests(
      fake.tx,
      [
        { session_id: first.sessionId, cloud_agent_worktree_id: 'wa' },
        { session_id: first.sessionId, cloud_agent_worktree_id: 'wb' },
      ],
      locked
    );

    expect(fake.selects).toHaveLength(1);
    expect(fake.statements).toEqual(['execute']);
    expect(fake.executed).toHaveLength(1);
    expect(fake.executed[0].sql).toContain('UPDATE');
    expect(fake.executed[0].sql).toContain('cloud_agent_worktrees');
    expect(fake.executed[0].sql).toContain('jsonb_to_recordset');
    expect(fake.executed[0].sql).toContain('updated_at = now()');
    expect(fake.executed[0].params).toHaveLength(1);
    expect(JSON.parse(String(fake.executed[0].params[0]))).toEqual([
      { worktree_id: 'wa', session_manifest: [second] },
      { worktree_id: 'wb', session_manifest: [] },
    ]);
    expect(fake.worktrees.get('wa')).toEqual([second]);
    expect(fake.worktrees.get('wb')).toEqual([]);
  });

  it('locks only missing ids and skips unchanged or disappeared workspaces', async () => {
    const fake = createFakeTransaction({
      wa: [first, second],
      wb: [first, second],
    });
    const locked = new Map<string, unknown>([['wa', [first, second]]]);

    await removeDeletedSessionsFromManifests(
      fake.tx,
      [
        { session_id: 'ses_other', cloud_agent_worktree_id: 'wa' },
        { session_id: second.sessionId, cloud_agent_worktree_id: 'wb' },
        { session_id: second.sessionId, cloud_agent_worktree_id: 'gone' },
        { session_id: second.sessionId, cloud_agent_worktree_id: null },
      ],
      locked
    );

    expect(fake.selects).toHaveLength(1);
    expect(fake.selects[0].lock).toBe('update');
    const whereQuery = fake.dialect.sqlToQuery(fake.selects[0].where as never);
    expect(whereQuery.params).toEqual(['gone', 'wb']);
    const orderQuery = fake.dialect.sqlToQuery(fake.selects[0].orderBy as never);
    expect(orderQuery.sql).toContain('"worktree_id" asc');
    expect(fake.executed).toHaveLength(1);
    expect(JSON.parse(String(fake.executed[0].params[0]))).toEqual([
      { worktree_id: 'wb', session_manifest: [first] },
    ]);
  });

  it('skips unchanged manifests and warns on invalid ones', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const fake = createFakeTransaction({
        wa: [first],
        wb: { not: 'a manifest' },
      });
      const locked = await lockWorktreeManifests(fake.tx, ['wa', 'wb']);
      fake.statements.length = 0;

      await removeDeletedSessionsFromManifests(
        fake.tx,
        [
          { session_id: 'ses_missing', cloud_agent_worktree_id: 'wa' },
          { session_id: first.sessionId, cloud_agent_worktree_id: 'wb' },
        ],
        locked
      );

      expect(fake.statements).toEqual([]);
      expect(fake.executed).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0][0]))).toEqual({
        event: 'worktree_session_manifest_invalid',
        worktreeId: 'wb',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('handles two-argument callers in O(1) statements regardless of workspace count', async () => {
    const count = 50;
    const initial: Record<string, ManifestEntry[]> = {};
    const rows: { session_id: string; cloud_agent_worktree_id: string }[] = [];
    for (let i = 0; i < count; i++) {
      const worktreeId = `workspace_${String(i).padStart(3, '0')}`;
      initial[worktreeId] = [first, second];
      rows.push({ session_id: second.sessionId, cloud_agent_worktree_id: worktreeId });
    }
    const fake = createFakeTransaction(initial);

    await removeDeletedSessionsFromManifests(fake.tx, rows);

    expect(fake.statements.filter(statement => statement === 'select')).toHaveLength(1);
    expect(fake.statements.filter(statement => statement === 'execute')).toHaveLength(1);
    expect(fake.statements).toHaveLength(2);
    expect(JSON.parse(String(fake.executed[0].params[0]))).toHaveLength(count);
    expect(fake.worktrees.get('workspace_000')).toEqual([first]);
  });

  it('preserves special characters, unicode, and empty manifests in JSONB', async () => {
    const tricky = {
      sessionId: 'ses_44444444444444444444444444',
      cloudAgentSessionId: 'workspace_"quoted"\\slash_\u00e9\u4e2d',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const fake = createFakeTransaction({
      wa: [tricky],
      wb: [first],
    });
    const locked = await lockWorktreeManifests(fake.tx, ['wa', 'wb']);
    fake.executed.length = 0;

    await removeDeletedSessionsFromManifests(
      fake.tx,
      [
        { session_id: tricky.sessionId, cloud_agent_worktree_id: 'wa' },
        { session_id: first.sessionId, cloud_agent_worktree_id: 'wb' },
      ],
      locked
    );

    expect(fake.executed).toHaveLength(1);
    expect(JSON.parse(String(fake.executed[0].params[0]))).toEqual([
      { worktree_id: 'wa', session_manifest: [] },
      { worktree_id: 'wb', session_manifest: [] },
    ]);
    expect(fake.worktrees.get('wa')).toEqual([]);
    expect(fake.worktrees.get('wb')).toEqual([]);
  });
});
