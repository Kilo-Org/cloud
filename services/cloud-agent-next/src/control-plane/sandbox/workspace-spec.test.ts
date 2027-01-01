import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import { initialAllocationState, type AllocationState } from './allocation.js';
import migrations from './drizzle/migrations.js';
import { deleteRoutes, hasAnyRoute, hasPreparingRoute } from './routes.js';
import { createWorkspaceTeardownState, deleteWorktree } from './workspace-teardown.js';
import {
  WORKSPACE_IDLE_TIMEOUT_MAX_MS,
  WORKSPACE_IDLE_TIMEOUT_MIN_MS,
  hasWorkspaceLayers,
  isFactoryWorkspace,
  readDeletedWorkspaceGate,
  readWorkspaceReleaseState,
  readWorkspaceSpecState,
  workspaceEnvironmentId,
  workspaceIdleTimeoutMs,
  workspaceSpecPayloadSchema,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';

function spec(payerId: string) {
  return {
    mode: 'repository' as const,
    directory: 'worktree',
    owner: { userId: 'usr_owner', orgId: null },
    payer: { type: 'user' as const, id: payerId },
    provider: 'kilo-managed' as const,
    providerBinding: {},
    allocation: 'cloudflare-containers-standard-3',
    repositories: [{ fullName: 'acme/repo' }],
  };
}

describe('workspaceSpecPayloadSchema repositories', () => {
  it('accepts the maximum environment repository count and rejects one more', () => {
    const repositories = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ fullName: `acme/repo-${index}` }));
    expect(
      workspaceSpecPayloadSchema.safeParse({
        ...spec('usr_owner'),
        repositories: repositories(ENVIRONMENT_LIMITS.MAX_REPOSITORIES),
      }).success
    ).toBe(true);
    expect(
      workspaceSpecPayloadSchema.safeParse({
        ...spec('usr_owner'),
        repositories: repositories(ENVIRONMENT_LIMITS.MAX_REPOSITORIES + 1),
      }).success
    ).toBe(false);
  });
});

describe('workspaceSpecPayloadSchema payer', () => {
  it('accepts payer identifiers up to the canonical 256-character bound', () => {
    const id = 'a'.repeat(256);
    expect(workspaceSpecPayloadSchema.parse(spec(id)).payer).toEqual({ type: 'user', id });
  });

  it.each([[''], ['a'.repeat(257)]])('rejects invalid payer identifier %#', id => {
    expect(workspaceSpecPayloadSchema.safeParse(spec(id)).success).toBe(false);
  });
});

describe('workspace environment identity', () => {
  const pinnedId = '11111111-1111-4111-8111-111111111111';
  const staleMirrorId = '22222222-2222-4222-8222-222222222222';
  const pinned = {
    environmentId: pinnedId,
    owner: { type: 'user' as const, id: 'usr_owner' },
    configurationRevision: 1,
    repository: { platform: 'github' as const, repoFullName: 'acme/repo' },
  };

  it('prefers the pinned environment reference over a stale mirrored identifier', () => {
    const parsed = workspaceSpecPayloadSchema.parse({
      ...spec('usr_owner'),
      environment: pinned,
      environmentId: staleMirrorId,
    });
    expect(workspaceEnvironmentId(parsed)).toBe(pinnedId);
    expect(hasWorkspaceLayers(parsed)).toBe(true);
  });

  it('falls back to the legacy mirrored identifier for rows without a pinned reference', () => {
    const parsed = workspaceSpecPayloadSchema.parse({
      ...spec('usr_owner'),
      environmentId: staleMirrorId,
    });
    expect(workspaceEnvironmentId(parsed)).toBe(staleMirrorId);
    expect(hasWorkspaceLayers(parsed)).toBe(true);
  });
});

describe('workspace idle timeout accessor', () => {
  const parsed = workspaceSpecPayloadSchema.parse(spec('usr_owner'));
  const record = (idleTimeoutMs: number | null, specIdleTimeoutMs: number | null) =>
    ({
      idleTimeoutMs,
      spec: { ...parsed, idleTimeoutMs: specIdleTimeoutMs },
    }) as WorkspaceSpecRecord;

  it('prefers the table column over a stale spec copy', () => {
    expect(workspaceIdleTimeoutMs(record(WORKSPACE_IDLE_TIMEOUT_MAX_MS, 60_000))).toBe(
      WORKSPACE_IDLE_TIMEOUT_MAX_MS
    );
  });

  it('falls back to the spec copy for a legacy row with a null column', () => {
    expect(workspaceIdleTimeoutMs(record(null, 600_000))).toBe(600_000);
    expect(workspaceIdleTimeoutMs(null)).toBeNull();
  });

  it('preserves the legacy spec timeout fallback without full parsing', async () => {
    const { db, sqlite } = await createSqliteFixture();
    insertWorkspace(sqlite, {
      desiredState: 'stopped',
      idleTimeoutMs: 120_000,
      specJson: '{not-json',
    });
    expect(readWorkspaceSpecState(db)).toEqual({
      contract: 'sandbox_v1',
      desiredState: 'stopped',
      allocationGeneration: 'gen-1',
    });
    expect(readDeletedWorkspaceGate(db)).toBeNull();
    expect(isFactoryWorkspace(db)).toBe(false);
    expect(readWorkspaceReleaseState(db)).toEqual({
      contract: 'sandbox_v1',
      desiredState: 'stopped',
      idleTimeoutMs: 120_000,
    });

    sqlite.prepare('DELETE FROM workspace_spec').run();
    insertWorkspace(sqlite, {
      desiredState: 'deleted',
      idleTimeoutMs: null,
      specJson: JSON.stringify({
        idleTimeoutMs: 900_000,
        factoryGrantId: '11111111-1111-4111-8111-111111111111',
      }),
    });
    expect(readWorkspaceReleaseState(db)).toEqual({
      contract: 'sandbox_v1',
      desiredState: 'deleted',
      idleTimeoutMs: 900_000,
    });
    expect(readDeletedWorkspaceGate(db)).toEqual({
      workspaceId: 'ws-1',
      contract: 'sandbox_v1',
      desiredState: 'deleted',
      requiresExactStop: true,
    });
    expect(isFactoryWorkspace(db)).toBe(true);

    sqlite.prepare('DELETE FROM workspace_spec').run();
    insertWorkspace(sqlite, {
      desiredState: 'deleted',
      idleTimeoutMs: 120_000,
      specJson: '{not-json',
    });
    expect(readDeletedWorkspaceGate(db)).toEqual({
      workspaceId: 'ws-1',
      contract: 'sandbox_v1',
      desiredState: 'deleted',
      requiresExactStop: false,
    });

    sqlite.prepare('DELETE FROM workspace_spec').run();
    insertWorkspace(sqlite, {
      desiredState: 'stopped',
      idleTimeoutMs: null,
      specJson: '{not-json',
    });
    expect(readWorkspaceReleaseState(db)).toEqual({
      contract: 'sandbox_v1',
      desiredState: 'stopped',
      idleTimeoutMs: null,
    });
  });

  it('validates the payload against the same canonical timeout bounds', () => {
    expect(WORKSPACE_IDLE_TIMEOUT_MIN_MS).toBe(60_000);
    expect(WORKSPACE_IDLE_TIMEOUT_MAX_MS).toBe(1_800_000);
    expect(
      workspaceSpecPayloadSchema.safeParse({ ...spec('usr_owner'), idleTimeoutMs: 59_999 }).success
    ).toBe(false);
    expect(
      workspaceSpecPayloadSchema.safeParse({ ...spec('usr_owner'), idleTimeoutMs: 60_000 }).success
    ).toBe(true);
    expect(
      workspaceSpecPayloadSchema.safeParse({ ...spec('usr_owner'), idleTimeoutMs: 1_800_000 })
        .success
    ).toBe(true);
    expect(
      workspaceSpecPayloadSchema.safeParse({ ...spec('usr_owner'), idleTimeoutMs: 1_800_001 })
        .success
    ).toBe(false);
  });
});

async function createSqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kvStore = new Map<string, unknown>();
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  let scopeGrantSelects = 0;
  const kv = {
    get<T>(key: string): T | undefined {
      return kvStore.get(key) as T | undefined;
    },
    put(key: string, value: unknown): void {
      kvStore.set(key, value);
    },
    delete(key: string): boolean {
      return kvStore.delete(key);
    },
    list(): Iterable<[string, unknown]> {
      return kvStore.entries();
    },
  };
  const storage = {
    kv,
    async get(key: string): Promise<unknown> {
      return kvStore.get(key);
    },
    async put(key: string, value: unknown): Promise<void> {
      kvStore.set(key, value);
    },
    async delete(key: string): Promise<boolean> {
      return kvStore.delete(key);
    },
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
        if (/^\s*select\b/i.test(query) && /from\s+["`]?scope_grants["`]?/i.test(query)) {
          scopeGrantSelects += 1;
        }
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  return {
    db,
    sqlite,
    kv,
    storage,
    statements,
    get scopeGrantSelects() {
      return scopeGrantSelects;
    },
  };
}

function insertWorkspace(
  sqlite: DatabaseSync,
  input: {
    desiredState: 'stopped' | 'preparing' | 'ready' | 'deleted';
    idleTimeoutMs: number | null;
    specJson: string;
    contract?: string;
    workspaceId?: string;
  }
): void {
  sqlite
    .prepare(
      `INSERT INTO workspace_spec (
        id, workspace_id, contract, harness, origin, idle_timeout_ms, spec_json,
        prepare_spec_json, spec_revision, desired_state, allocation_generation,
        prepare_attempt, prepare_deadline_at, ready_generation, setup_executed_generation,
        last_error, updated_at
      ) VALUES ('current', ?, ?, 'kilo2', NULL, ?, ?, NULL, 1, ?, 'gen-1', 0, NULL, NULL, NULL, NULL, 1)`
    )
    .run(
      input.workspaceId ?? 'ws-1',
      input.contract ?? 'sandbox_v1',
      input.idleTimeoutMs,
      input.specJson,
      input.desiredState
    );
}

function insertRoute(
  sqlite: DatabaseSync,
  input: { sessionId: string; kiloSessionId: string; state: 'ready' | 'preparing' }
): void {
  sqlite
    .prepare(
      `INSERT INTO routes (
        session_id, spec, grant, credential_source, repo_key, environment, state,
        attempt_id, attempt_deadline_at, reason, failure_subtype, billing_failure, updated_at
      ) VALUES (?, ?, NULL, NULL, NULL, NULL, ?, 'attempt-1', NULL, NULL, NULL, NULL, 1)`
    )
    .run(
      input.sessionId,
      JSON.stringify({
        sessionId: input.sessionId,
        kiloSessionId: input.kiloSessionId,
        directory: '/workspace',
        attemptId: 'attempt-1',
      }),
      input.state
    );
}

function limitsToSingleRow(statement: { sql: string; params: SQLInputValue[] }): boolean {
  const match = /\blimit\s+(\?|\d+)/i.exec(statement.sql);
  if (match === null) return false;
  return match[1] === '?' ? statement.params.at(-1) === 1 : Number(match[1]) === 1;
}

function routeDeletes(statements: readonly { sql: string; params: SQLInputValue[] }[]) {
  return statements.filter(
    statement =>
      /^\s*delete\b/i.test(statement.sql) && /from\s+["`]?routes["`]?/i.test(statement.sql)
  );
}

describe('workspace hot-path gates', () => {
  it('answers route existence with single-row queries', async () => {
    const { db, sqlite, statements } = await createSqliteFixture();
    const selects = () =>
      statements.filter(
        statement =>
          /^\s*select\b/i.test(statement.sql) && /from\s+["`]?routes["`]?/i.test(statement.sql)
      );
    expect(hasAnyRoute(db)).toBe(false);
    expect(hasPreparingRoute(db)).toBe(false);
    expect(selects()).toHaveLength(2);
    expect(selects().every(limitsToSingleRow)).toBe(true);

    insertRoute(sqlite, {
      sessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      state: 'ready',
    });
    expect(hasAnyRoute(db)).toBe(true);
    expect(hasPreparingRoute(db)).toBe(false);

    insertRoute(sqlite, {
      sessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
      kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
      state: 'preparing',
    });
    expect(hasPreparingRoute(db)).toBe(true);
    expect(selects()).toHaveLength(5);
    expect(selects().every(limitsToSingleRow)).toBe(true);
  });

  it('deletes routes in bounded parameter batches within one scope-grant scan', async () => {
    const fixture = await createSqliteFixture();
    const { db, kv, sqlite, statements } = fixture;
    const sessionIds = Array.from(
      { length: 40 },
      (_, index) => `ses_${String(index).padStart(26, 'a')}`
    );
    for (const sessionId of sessionIds) {
      insertRoute(sqlite, { sessionId, kiloSessionId: sessionId, state: 'ready' });
    }

    await deleteRoutes(db, kv, sessionIds);

    expect(fixture.scopeGrantSelects).toBe(1);
    const deletes = routeDeletes(statements);
    expect(deletes).toHaveLength(2);
    expect(deletes.every(statement => statement.params.length <= 32)).toBe(true);
    expect(
      (sqlite.prepare('SELECT COUNT(*) AS count FROM routes').get() as { count: number }).count
    ).toBe(0);
  });

  it('revokes every worktree route with one transaction and one scope-grant scan', async () => {
    const fixture = await createSqliteFixture();
    const { db, storage, sqlite } = fixture;
    const worktreeId = 'worktree_00000000-0000-4000-8000-000000000001';
    const first = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const second = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const sibling = 'ses_cccccccccccccccccccccccccc';
    for (const sessionId of [first, second, sibling]) {
      insertRoute(sqlite, { sessionId, kiloSessionId: sessionId, state: 'ready' });
    }
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: 'allocation-1',
    };
    let tail: Promise<unknown> = Promise.resolve();
    const platform = {
      sandboxId: 'sbx-test',
      env: () => ({}) as never,
      timers: () => ({ providerStopAttemptMs: 1_000 }) as never,
      waitUntil: () => {},
      enqueue<T>(task: () => Promise<T>): Promise<T> {
        const run = tail.then(task, task);
        tail = run.then(
          () => undefined,
          () => undefined
        );
        return run;
      },
      dispatch: async () => allocation,
      reschedule: async () => {},
      armBy: async () => {},
    };
    const retired: string[] = [];
    const teardown = createWorkspaceTeardownState(storage.kv);
    const owners = {
      sessions: {
        claimOwner: async () => {},
        retire: (sessionId: string) => {
          retired.push(sessionId);
        },
      },
      snapshots: { fence: () => {} },
      status: { broadcast: () => {} },
      wrapper: { bound: () => null },
      allocation: { read: async () => allocation },
      provider: {
        adapter: () => ({}),
        kind: () => 'aws-ec2',
        stopConfirmed: async () => true,
      },
      worktreeChanges: { purge: () => {} },
      artifacts: {},
      processes: { settleProcesses: () => {} },
      teardown,
    } as never;

    await expect(
      deleteWorktree(platform as never, storage, db, owners, {
        worktreeId,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [first, second],
      })
    ).resolves.toEqual({ deleted: true, sessionIds: [first, second] });

    expect(retired).toEqual([first, second]);
    expect(fixture.scopeGrantSelects).toBe(1);
    const remaining = sqlite.prepare('SELECT session_id FROM routes').all() as {
      session_id: string;
    }[];
    expect(remaining.map(row => row.session_id)).toEqual([sibling]);
  });
});
