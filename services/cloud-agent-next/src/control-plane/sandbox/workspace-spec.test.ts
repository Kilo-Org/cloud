import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import migrations from './drizzle/migrations.js';
import { createSqliteStorage } from './sqlite-test-storage.js';
import { workspacePlacementInput } from './workspace-placement.js';
import {
  WORKSPACE_IDLE_TIMEOUT_MAX_MS,
  WORKSPACE_IDLE_TIMEOUT_MIN_MS,
  WORKSPACE_SPEC_CACHE_TTL_MS,
  adoptWorkspaceSpec,
  hasWorkspaceLayers,
  invalidateWorkspaceSpecCache,
  markWorkspaceStopped,
  readWorkspaceSpec,
  readWorkspaceSpecIdentity,
  readWorkspaceSpecPolicy,
  readWorkspaceSpecReleasePolicy,
  readWorkspaceSpecState,
  readWorkspaceSpecStopPolicy,
  workspaceEnvironmentId,
  workspaceIdleTimeoutMs,
  workspaceSpecPayloadSchema,
  WorkspaceSpecUnreadableError,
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

async function createWorkspaceDb() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: string[] = [];
  const storage = createSqliteStorage(sqlite, { onExec: query => statements.push(query) });
  const db = drizzle(storage);
  await migrate(db, migrations);
  return { db, sqlite, statements };
}

function workspaceSpecReadCount(statements: string[]): number {
  return statements.filter(sql => /from\s+"?workspace_spec"?\b/i.test(sql)).length;
}

function adoptableSpec(overrides: Record<string, unknown> = {}) {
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

describe('workspace canonical storage', () => {
  const byoc = {
    userId: 'usr_owner',
    credentialId: '22222222-2222-4222-8222-222222222222',
  };

  it('stores idle timeout and placement provider/BYOC only in canonical fields', async () => {
    const { db, sqlite } = await createWorkspaceDb();
    adoptWorkspaceSpec(db, {
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
      contract: 'sandbox_v1',
      origin: null,
      spec: adoptableSpec({
        idleTimeoutMs: 300_000,
        placement: {
          provider: 'kilo-managed',
          byoc,
          egressMode: 'allowlist',
          egressAllowlist: ['example.com'],
        },
      }),
    });
    const row = sqlite
      .prepare("SELECT idle_timeout_ms, spec_json FROM workspace_spec WHERE id = 'current'")
      .get() as { idle_timeout_ms: number | null; spec_json: string };
    expect(row.idle_timeout_ms).toBe(300_000);
    const stored = JSON.parse(row.spec_json);
    expect(stored).not.toHaveProperty('idleTimeoutMs');
    expect(stored.placement).not.toHaveProperty('provider');
    expect(stored.placement).not.toHaveProperty('byoc');
    expect(stored.placement).toEqual({
      egressMode: 'allowlist',
      egressAllowlist: ['example.com'],
    });
    const record = readWorkspaceSpec(db);
    expect(record?.idleTimeoutMs).toBe(300_000);
    expect(workspaceIdleTimeoutMs(record)).toBe(300_000);
  });

  it('still resolves legacy placement provider and BYOC fallback fields', () => {
    const spec = adoptableSpec({
      providerBinding: { kind: 'cloudflare-containers' },
      placement: { provider: 'kilo-managed', byoc },
    });
    const record = {
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
      contract: 'sandbox_v1',
      idleTimeoutMs: null,
      spec,
    } as WorkspaceSpecRecord;
    const placement = workspacePlacementInput(record, 'sandbox-id');
    expect(placement.provider).toBe('cloudflare-containers');
    expect(placement.byoc).toEqual(byoc);
  });

  it('rejects malformed legacy placement BYOC metadata', () => {
    const spec = adoptableSpec({
      providerBinding: { kind: 'cloudflare-containers' },
      placement: {
        provider: 'kilo-managed',
        byoc: { userId: 'usr_owner', credentialId: 'not-a-uuid' },
      },
    });
    const record = {
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
      contract: 'sandbox_v1',
      idleTimeoutMs: null,
      spec,
    } as WorkspaceSpecRecord;
    expect(() => workspacePlacementInput(record, 'sandbox-id')).toThrow();
  });
});

describe('workspace policy projection cache', () => {
  it('projects only policy fields, caches per client, and invalidates on insert/update', async () => {
    const { db, sqlite, statements } = await createWorkspaceDb();
    statements.length = 0;

    expect(readWorkspaceSpecPolicy(db)).toBeNull();
    expect(readWorkspaceSpecPolicy(db)).toBeNull();
    expect(workspaceSpecReadCount(statements)).toBe(1);

    statements.length = 0;
    adoptWorkspaceSpec(db, {
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
      contract: 'sandbox_v1',
      origin: null,
      spec: adoptableSpec({ idleTimeoutMs: 120_000 }),
    });
    statements.length = 0;
    expect(readWorkspaceSpecPolicy(db)).toEqual({
      idleTimeoutMs: 120_000,
      repositoryPolicy: undefined,
    });
    expect(workspaceSpecReadCount(statements)).toBe(1);
    const reads = statements.filter(sql => /from\s+"?workspace_spec"?\b/i.test(sql));
    expect(reads[0]).toMatch(/json_extract/i);
    expect(reads[0]).not.toMatch(/select\s+\*/i);

    expect(readWorkspaceSpecPolicy(db)).toEqual({
      idleTimeoutMs: 120_000,
      repositoryPolicy: undefined,
    });
    expect(workspaceSpecReadCount(statements)).toBe(1);

    statements.length = 0;
    markWorkspaceStopped(db);
    statements.length = 0;
    expect(readWorkspaceSpecPolicy(db)).toEqual({
      idleTimeoutMs: 120_000,
      repositoryPolicy: undefined,
    });
    expect(workspaceSpecReadCount(statements)).toBe(1);

    statements.length = 0;
    sqlite
      .prepare("UPDATE workspace_spec SET spec_json = ? WHERE id = 'current'")
      .run(JSON.stringify({ ...adoptableSpec(), repositoryPolicy: 'isolated-read-only' }));
    expect(readWorkspaceSpecPolicy(db)).toEqual({
      idleTimeoutMs: 120_000,
      repositoryPolicy: undefined,
    });
    invalidateWorkspaceSpecCache(db);
    statements.length = 0;
    expect(readWorkspaceSpecPolicy(db)).toEqual({
      idleTimeoutMs: 120_000,
      repositoryPolicy: 'isolated-read-only',
    });
    expect(workspaceSpecReadCount(statements)).toBe(1);
  });

  it('expires the cached policy after WORKSPACE_SPEC_CACHE_TTL_MS', async () => {
    const { db, statements } = await createWorkspaceDb();
    adoptWorkspaceSpec(db, {
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
      contract: 'sandbox_v1',
      origin: null,
      spec: adoptableSpec({ idleTimeoutMs: 120_000 }),
    });
    const now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      statements.length = 0;
      expect(readWorkspaceSpecPolicy(db)?.idleTimeoutMs).toBe(120_000);
      expect(workspaceSpecReadCount(statements)).toBe(1);

      nowSpy.mockReturnValue(now + WORKSPACE_SPEC_CACHE_TTL_MS - 1);
      expect(readWorkspaceSpecPolicy(db)?.idleTimeoutMs).toBe(120_000);
      expect(workspaceSpecReadCount(statements)).toBe(1);

      nowSpy.mockReturnValue(now + WORKSPACE_SPEC_CACHE_TTL_MS);
      expect(readWorkspaceSpecPolicy(db)?.idleTimeoutMs).toBe(120_000);
      expect(workspaceSpecReadCount(statements)).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('throws WorkspaceSpecUnreadableError for unreadable specs without caching them', async () => {
    const { db, sqlite, statements } = await createWorkspaceDb();
    adoptWorkspaceSpec(db, {
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
      contract: 'sandbox_v1',
      origin: null,
      spec: adoptableSpec(),
    });
    sqlite.prepare("UPDATE workspace_spec SET spec_json = '{not-json' WHERE id = 'current'").run();
    invalidateWorkspaceSpecCache(db);
    statements.length = 0;

    expect(() => readWorkspaceSpecPolicy(db)).toThrow(WorkspaceSpecUnreadableError);
    expect(() => readWorkspaceSpecPolicy(db)).toThrow(WorkspaceSpecUnreadableError);
    expect(workspaceSpecReadCount(statements)).toBe(2);

    sqlite.prepare("UPDATE workspace_spec SET spec_json = 'null' WHERE id = 'current'").run();
    invalidateWorkspaceSpecCache(db);
    statements.length = 0;
    expect(() => readWorkspaceSpecPolicy(db)).toThrow(WorkspaceSpecUnreadableError);
    expect(workspaceSpecReadCount(statements)).toBe(1);
  });

  it('falls back to the projected spec idle timeout when the column is null', async () => {
    const { db, sqlite } = await createWorkspaceDb();
    adoptWorkspaceSpec(db, {
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
      contract: 'sandbox_v1',
      origin: null,
      spec: adoptableSpec(),
    });
    sqlite
      .prepare(
        "UPDATE workspace_spec SET idle_timeout_ms = NULL, spec_json = json_set(spec_json, '$.idleTimeoutMs', 300000) WHERE id = 'current'"
      )
      .run();
    invalidateWorkspaceSpecCache(db);
    expect(readWorkspaceSpecPolicy(db)?.idleTimeoutMs).toBe(300_000);
  });
});

describe('workspace teardown projections', () => {
  const workspaceId = 'worktree_00000000-0000-4000-8000-000000000001';
  const factoryGrantId = '11111111-1111-4111-8111-111111111111';

  it('reads scalar identity and state without selecting spec_json', async () => {
    const { db, statements } = await createWorkspaceDb();
    adoptWorkspaceSpec(db, {
      workspaceId,
      contract: 'sandbox_v1',
      origin: null,
      spec: adoptableSpec({ idleTimeoutMs: 120_000 }),
    });

    statements.length = 0;
    expect(readWorkspaceSpecIdentity(db)).toEqual({
      workspaceId,
      contract: 'sandbox_v1',
      desiredState: 'stopped',
    });
    expect(readWorkspaceSpecState(db)).toEqual({
      contract: 'sandbox_v1',
      harness: 'kilo2',
      desiredState: 'stopped',
      allocationGeneration: null,
    });
    expect(statements).toHaveLength(2);
    for (const sql of statements) {
      expect(sql).not.toMatch(/select\s+\*/i);
      expect(sql).not.toMatch(/spec_json/i);
    }
  });

  it('projects exact-stop policy fields and validates the consumed JSON', async () => {
    const { db, sqlite, statements } = await createWorkspaceDb();
    adoptWorkspaceSpec(db, {
      workspaceId,
      contract: 'sandbox_v1',
      origin: null,
      spec: adoptableSpec(),
    });

    statements.length = 0;
    expect(readWorkspaceSpecStopPolicy(db)).toEqual({
      workspaceId,
      contract: 'sandbox_v1',
      desiredState: 'stopped',
      factoryGrantId: undefined,
      requiresExactStop: false,
    });
    expect(workspaceSpecReadCount(statements)).toBe(1);
    expect(statements[0]).not.toMatch(/select\s+\*/i);

    sqlite
      .prepare(
        "UPDATE workspace_spec SET spec_json = json_set(spec_json, '$.factoryGrantId', ?) WHERE id = 'current'"
      )
      .run(factoryGrantId);
    expect(readWorkspaceSpecStopPolicy(db)).toEqual({
      workspaceId,
      contract: 'sandbox_v1',
      desiredState: 'stopped',
      factoryGrantId,
      requiresExactStop: true,
    });

    sqlite
      .prepare(
        "UPDATE workspace_spec SET spec_json = json_set(spec_json, '$.repositoryPolicy', 'isolated-read-only') WHERE id = 'current'"
      )
      .run();
    expect(readWorkspaceSpecStopPolicy(db)?.requiresExactStop).toBe(true);

    sqlite
      .prepare(
        "UPDATE workspace_spec SET spec_json = json_set(spec_json, '$.repositoryPolicy', 'invalid') WHERE id = 'current'"
      )
      .run();
    expect(() => readWorkspaceSpecStopPolicy(db)).toThrow(WorkspaceSpecUnreadableError);

    sqlite.prepare("UPDATE workspace_spec SET spec_json = '{not-json' WHERE id = 'current'").run();
    expect(() => readWorkspaceSpecStopPolicy(db)).toThrow(WorkspaceSpecUnreadableError);
  });

  it('projects the release policy with column-first idle timeout fallback and validation', async () => {
    const { db, sqlite, statements } = await createWorkspaceDb();
    adoptWorkspaceSpec(db, {
      workspaceId,
      contract: 'legacy_chat_workspace',
      origin: null,
      spec: adoptableSpec({ idleTimeoutMs: 120_000 }),
    });

    statements.length = 0;
    expect(readWorkspaceSpecReleasePolicy(db)).toEqual({
      contract: 'legacy_chat_workspace',
      desiredState: 'stopped',
      idleTimeoutMs: 120_000,
    });
    expect(workspaceSpecReadCount(statements)).toBe(1);
    expect(statements[0]).not.toMatch(/select\s+\*/i);

    sqlite
      .prepare(
        "UPDATE workspace_spec SET idle_timeout_ms = 600000, spec_json = json_set(spec_json, '$.idleTimeoutMs', 300000) WHERE id = 'current'"
      )
      .run();
    expect(readWorkspaceSpecReleasePolicy(db)?.idleTimeoutMs).toBe(600_000);

    sqlite.prepare("UPDATE workspace_spec SET idle_timeout_ms = NULL WHERE id = 'current'").run();
    expect(readWorkspaceSpecReleasePolicy(db)?.idleTimeoutMs).toBe(300_000);

    sqlite
      .prepare(
        "UPDATE workspace_spec SET spec_json = json_set(spec_json, '$.idleTimeoutMs', 'soon') WHERE id = 'current'"
      )
      .run();
    expect(() => readWorkspaceSpecReleasePolicy(db)).toThrow(WorkspaceSpecUnreadableError);

    sqlite
      .prepare(
        "UPDATE workspace_spec SET spec_json = json_set(spec_json, '$.idleTimeoutMs', ?) WHERE id = 'current'"
      )
      .run(WORKSPACE_IDLE_TIMEOUT_MAX_MS + 1);
    expect(() => readWorkspaceSpecReleasePolicy(db)).toThrow(WorkspaceSpecUnreadableError);

    sqlite.prepare("UPDATE workspace_spec SET spec_json = 'null' WHERE id = 'current'").run();
    expect(() => readWorkspaceSpecReleasePolicy(db)).toThrow(WorkspaceSpecUnreadableError);
  });
});
