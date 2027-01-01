import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import migrations from './drizzle/migrations.js';
import {
  ROUTES_INTERACTIVE_IDLE_CACHE_TTL_MS as ROUTES_CACHE_TTL_MS,
  deleteRoute,
  failStoredRoutesOnRestart,
  readStoredRoutes,
  routesKeepInteractiveIdle,
  writeRoute,
  type RouteDatabase,
  type RouteRecord,
} from './routes.js';
import {
  workspaceSnapshotStatus,
  writeWorkspaceSnapshot,
  type WorkspaceSnapshotIdentity,
} from './workspace-snapshot.js';
import {
  WORKSPACE_IDLE_TIMEOUT_MAX_MS,
  WORKSPACE_IDLE_TIMEOUT_MIN_MS,
  WORKSPACE_SPEC_STATUS_CACHE_TTL_MS,
  adoptWorkspaceSpec,
  hasWorkspaceLayers,
  invalidateWorkspaceSpecStatusCache,
  markWorkspaceStopped,
  readWorkspaceSpecStatus,
  workspaceEnvironmentId,
  workspaceIdleTimeoutMs,
  workspaceSpecPayloadSchema,
  type WorkspaceSpecPayload,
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

function payload(overrides: Partial<WorkspaceSpecPayload> = {}): WorkspaceSpecPayload {
  return workspaceSpecPayloadSchema.parse({ ...spec('usr_owner'), ...overrides });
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

async function sqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: string[] = [];
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push(query);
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
  return { db, sqlite, statements };
}

function workspaceSpecSelects(statements: string[]): string[] {
  return statements.filter(
    statement => /^\s*select\b/i.test(statement) && /from\s+"?workspace_spec"?\b/i.test(statement)
  );
}

function routeSelects(statements: string[]): string[] {
  return statements.filter(
    statement => /^\s*select\b/i.test(statement) && /from\s+"?routes"?\b/i.test(statement)
  );
}

function routeRecord(overrides: Partial<RouteRecord> = {}): RouteRecord {
  return {
    sessionId: 'ses-1',
    spec: { sessionId: 'ses-1', kiloSessionId: 'kilo-1', directory: '/workspace' } as never,
    grant: null,
    credentialSource: { createdOnPlatform: 'sandbox-v1' } as never,
    environment: null,
    state: 'ready',
    attemptId: 'attempt-1',
    attemptDeadlineAt: 0,
    reason: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('workspace status projection', () => {
  it('projects only status fields without parsing spec_json or validating the payload', async () => {
    const { db, sqlite, statements } = await sqliteFixture();
    adoptWorkspaceSpec(db, {
      workspaceId: 'ws-1',
      contract: 'sandbox_v1',
      origin: null,
      spec: payload({ idleTimeoutMs: 600_000 }),
    });
    sqlite
      .prepare("UPDATE workspace_spec SET idle_timeout_ms = ?, spec_json = ? WHERE id = 'current'")
      .run(
        WORKSPACE_IDLE_TIMEOUT_MAX_MS,
        JSON.stringify({ idleTimeoutMs: 600_000, repositoryPolicy: 'isolated-read-only' })
      );
    statements.length = 0;
    const parse = vi.spyOn(JSON, 'parse');
    const validate = vi.spyOn(workspaceSpecPayloadSchema, 'safeParse');

    expect(readWorkspaceSpecStatus(db)).toEqual({
      idleTimeoutMs: WORKSPACE_IDLE_TIMEOUT_MAX_MS,
      repositoryPolicy: 'isolated-read-only',
    });
    expect(parse).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();

    const selects = workspaceSpecSelects(statements);
    expect(selects).toHaveLength(1);
    expect(selects[0]).toContain('json_valid');
    expect(selects[0]).toContain('$.idleTimeoutMs');
    expect(selects[0]).toContain('$.repositoryPolicy');
    expect(selects[0]).not.toMatch(/select\s+\*/i);
    expect(selects[0]).not.toMatch(/select\s+(?:"?[\w]+"?\.)?"?spec_json"?\s+from/i);
  });

  it('tolerates corrupt spec_json and falls back to the table idle timeout column', async () => {
    const { db, sqlite } = await sqliteFixture();
    adoptWorkspaceSpec(db, {
      workspaceId: 'ws-1',
      contract: 'sandbox_v1',
      origin: null,
      spec: payload({ idleTimeoutMs: 600_000 }),
    });
    sqlite
      .prepare(
        "UPDATE workspace_spec SET idle_timeout_ms = 120000, spec_json = '{not-json' WHERE id = 'current'"
      )
      .run();

    expect(readWorkspaceSpecStatus(db)).toEqual({
      idleTimeoutMs: 120_000,
      repositoryPolicy: null,
    });
  });

  it('reads legacy fallback timeouts and enforces canonical bounds', async () => {
    const { db, sqlite } = await sqliteFixture();
    adoptWorkspaceSpec(db, {
      workspaceId: 'ws-1',
      contract: 'sandbox_v1',
      origin: null,
      spec: payload(),
    });
    const setSpec = (value: string) => {
      sqlite
        .prepare(
          "UPDATE workspace_spec SET idle_timeout_ms = NULL, spec_json = ? WHERE id = 'current'"
        )
        .run(value);
      invalidateWorkspaceSpecStatusCache(db);
    };

    setSpec(JSON.stringify({ idleTimeoutMs: 600_000 }));
    expect(readWorkspaceSpecStatus(db)?.idleTimeoutMs).toBe(600_000);

    setSpec(JSON.stringify({ idleTimeoutMs: WORKSPACE_IDLE_TIMEOUT_MIN_MS - 1 }));
    expect(readWorkspaceSpecStatus(db)?.idleTimeoutMs).toBeNull();

    setSpec(JSON.stringify({ idleTimeoutMs: WORKSPACE_IDLE_TIMEOUT_MAX_MS + 1 }));
    expect(readWorkspaceSpecStatus(db)?.idleTimeoutMs).toBeNull();
  });

  it('caches projected status per storage, expires after the TTL, and invalidates on writes', async () => {
    const { db, statements } = await sqliteFixture();
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    statements.length = 0;

    expect(readWorkspaceSpecStatus(db)).toBeNull();
    expect(workspaceSpecSelects(statements)).toHaveLength(1);
    expect(readWorkspaceSpecStatus(db)).toBeNull();
    expect(workspaceSpecSelects(statements)).toHaveLength(1);

    vi.setSystemTime(1_000_000 + WORKSPACE_SPEC_STATUS_CACHE_TTL_MS + 1);
    expect(readWorkspaceSpecStatus(db)).toBeNull();
    expect(workspaceSpecSelects(statements)).toHaveLength(2);

    adoptWorkspaceSpec(db, {
      workspaceId: 'ws-1',
      contract: 'sandbox_v1',
      origin: null,
      spec: payload({ idleTimeoutMs: 600_000 }),
    });
    expect(readWorkspaceSpecStatus(db)?.idleTimeoutMs).toBe(600_000);
    expect(workspaceSpecSelects(statements)).toHaveLength(4);

    statements.length = 0;
    markWorkspaceStopped(db);
    expect(readWorkspaceSpecStatus(db)?.idleTimeoutMs).toBe(600_000);
    expect(workspaceSpecSelects(statements)).toHaveLength(2);
    expect(readWorkspaceSpecStatus(db)?.idleTimeoutMs).toBe(600_000);
    expect(workspaceSpecSelects(statements)).toHaveLength(2);
  });

  it('suppresses snapshot status only for isolated read-only repository policy', async () => {
    const { db, sqlite } = await sqliteFixture();
    const workspaceId = 'worktree_00000000-0000-4000-8000-000000000001';
    const identity: WorkspaceSnapshotIdentity = {
      sandboxId: 'sbx-1',
      workspaceId,
      directory: '/workspace/app',
      userId: 'user-1',
    };
    adoptWorkspaceSpec(db, {
      workspaceId,
      contract: 'sandbox_v1',
      origin: null,
      spec: payload(),
    });
    writeWorkspaceSnapshot(db as unknown as RouteDatabase, {
      sandboxId: 'sbx-1',
      workspaceId,
      directory: '/workspace/app',
      userId: 'user-1',
      provider: 'cloudflare-containers',
      sourceAllocationId: 'alloc-1',
      snapshotId: 'snap-1',
      baseImage: 'image-1',
      runtimeIdentity: '{"mode":"preinstalled","image":"all-in-one"}',
      capturedAt: 1_000,
    });

    expect(workspaceSnapshotStatus(db, identity)).toEqual({
      workspaceSnapshot: { capturedAt: 1_000 },
    });

    sqlite
      .prepare("UPDATE workspace_spec SET spec_json = ? WHERE id = 'current'")
      .run(JSON.stringify({ repositoryPolicy: 'isolated-read-only' }));
    invalidateWorkspaceSpecStatusCache(db);
    expect(workspaceSnapshotStatus(db, identity)).toEqual({});
    expect(workspaceSnapshotStatus(db, null)).toEqual({});
  });
});

describe('routes interactive idle cache', () => {
  it('caches the policy, expires after the TTL, and invalidates on writes and restarts', async () => {
    const { db, statements } = await sqliteFixture();
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    statements.length = 0;

    expect(routesKeepInteractiveIdle(db)).toBe(true);
    expect(routeSelects(statements)).toHaveLength(1);
    expect(routesKeepInteractiveIdle(db)).toBe(true);
    expect(routeSelects(statements)).toHaveLength(1);

    writeRoute(db, routeRecord());
    expect(routesKeepInteractiveIdle(db)).toBe(false);
    const afterWrite = routeSelects(statements).length;
    expect(afterWrite).toBe(2);
    expect(routesKeepInteractiveIdle(db)).toBe(false);
    expect(routeSelects(statements)).toHaveLength(afterWrite);

    vi.setSystemTime(2_000_000 + ROUTES_CACHE_TTL_MS + 1);
    expect(routesKeepInteractiveIdle(db)).toBe(false);
    expect(routeSelects(statements)).toHaveLength(afterWrite + 1);

    writeRoute(db, routeRecord({ state: 'preparing' }));
    expect(routesKeepInteractiveIdle(db)).toBe(true);
    const stored = readStoredRoutes(db as unknown as RouteDatabase);
    db.transaction(tx => failStoredRoutesOnRestart(tx, stored, 2_100_000));
    expect(routesKeepInteractiveIdle(db)).toBe(false);

    const store = new Map<string, unknown>();
    const acceptedHandles = {
      get: <T>(key: string) => store.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        store.set(key, value);
      },
      delete: (key: string) => store.delete(key),
      list: () => store.entries(),
    };
    await deleteRoute(db as unknown as RouteDatabase, acceptedHandles, 'ses-1');
    expect(routesKeepInteractiveIdle(db)).toBe(true);
  });
});
