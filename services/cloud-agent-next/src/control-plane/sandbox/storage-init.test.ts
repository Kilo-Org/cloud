import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { deriveKiloSandboxTargets } from '../../kilo/kilo-targets.js';
import { createControlPlaneCredential } from '../../sandbox-control/managed-credential.js';
import {
  persistedSessionCredentialGrantSchema,
  type SessionCredentialGrant,
} from '../../sandbox-control/session-credentials.js';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import type { Platform } from './platform.js';
import type { StoredProviderPin } from './provider-adapters.js';
import {
  deleteRoute,
  deleteRoutes,
  hasAnyRoute,
  hasPreparingRoute,
  listPreparingRouteAttemptDeadlines,
  listPreparingRouteCohortHints,
  listPreparingRoutes,
  listRoutes,
  listRouteSessionIds,
} from './routes.js';
import {
  WorkspaceSpecUnreadableError,
  readWorkspaceTeardownSpec,
  workspaceSpecPayloadSchema,
} from './workspace-spec.js';
import { scopeGrantId } from './scope-grants.js';
import { initializeStorage, type StorageInitOwners } from './storage-init.js';
import {
  CONTROL_PLANE_STORAGE_GENERATION,
  CONTROL_PLANE_STORAGE_GENERATION_KEY,
  storageRequiresGenerationWipe,
} from '../storage-generation.js';
import migrations from './drizzle/migrations.js';

const { armMock } = vi.hoisted(() => ({ armMock: vi.fn(async () => {}) }));
vi.mock('./sandbox-alarm.js', () => ({ armSandboxAlarmOnColdStart: armMock }));

const SANDBOX_ID = 'ses-abcdef';
const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const KILO_SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';

function targets() {
  const derived = deriveKiloSandboxTargets({}, '');
  if (!derived.success) throw new Error('test targets must derive');
  return derived.targets;
}

function grant(containmentEnabled: boolean, scopeId = 'scope-a'): SessionCredentialGrant {
  const contained = containmentEnabled;
  const value = {
    version: 1,
    containmentEnabled,
    scopeId,
    sandboxId: SANDBOX_ID,
    directory: '/workspace/test',
    userId: 'user-1',
    provider: 'cloudflare-containers',
    ...(contained ? { outboundContainerId: 'outbound-1' } : {}),
    members: [{ sessionId: SESSION_ID, kiloSessionId: KILO_SESSION_ID }],
    kilo: {
      ...(contained ? { alias: createControlPlaneCredential(SANDBOX_ID, 'kilo') } : {}),
      runtimeCredentialKind: 'uts-inference',
      targets: targets(),
      capabilities: {},
    },
    preparedAt: 1_000,
    expiresAt: 2_000,
  };
  const parsed = persistedSessionCredentialGrantSchema.safeParse(value);
  if (!parsed.success) throw new Error(`test grant invalid: ${parsed.error.message}`);
  return parsed.data;
}

type RouteSeed = {
  sessionId?: string;
  state?: 'preparing' | 'ready' | 'failed';
  grant?: string | null;
  credentialSource?: string | null;
  attemptId?: string;
  attemptDeadlineAt?: number | null;
  spec?: string;
};

type GrantSeed = { id: string; grant: string };

async function fixture(
  input: {
    routes?: RouteSeed[];
    grants?: GrantSeed[];
    allocation?: boolean;
    allocationState?: string;
    kv?: Record<string, unknown>;
  } = {}
) {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  const kvStore = new Map<string, unknown>(Object.entries(input.kv ?? {}));
  const kvDeletes: string[] = [];
  const storage = {
    kv: {
      get<T>(key: string): T | undefined {
        return kvStore.get(key) as T | undefined;
      },
      put(key: string, value: unknown): void {
        kvStore.set(key, value);
      },
      delete(key: string): boolean {
        kvDeletes.push(key);
        return kvStore.delete(key);
      },
      list(): Iterable<[string, unknown]> {
        return kvStore.entries();
      },
    },
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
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
    get: async (key: string) =>
      key === CONTROL_PLANE_STORAGE_GENERATION_KEY && !kvStore.has(key)
        ? CONTROL_PLANE_STORAGE_GENERATION
        : kvStore.get(key),
    put: async (key: string, value: unknown) => {
      kvStore.set(key, value);
    },
    delete: async (key: string) => kvStore.delete(key),
    list: async (options?: { prefix?: string }) => {
      const prefix = options?.prefix;
      return [...kvStore.entries()].filter(
        ([key]) => prefix === undefined || key.startsWith(prefix)
      );
    },
    deleteAll: async () => kvStore.clear(),
    getAlarm: async () => null,
    setAlarm: async () => {},
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  if (input.allocation !== false) {
    sqlite
      .prepare('INSERT INTO allocation (id, state, stop_attempt, stop_pending) VALUES (?, ?, 0, 0)')
      .run('current', input.allocationState ?? 'stopped');
  }
  for (const row of input.grants ?? []) {
    sqlite.prepare('INSERT INTO scope_grants (id, grant) VALUES (?, ?)').run(row.id, row.grant);
  }
  const spec = JSON.stringify({
    sessionId: SESSION_ID,
    kiloSessionId: KILO_SESSION_ID,
    directory: '/workspace/test',
    attemptId: 'attempt-1',
  });
  for (const [index, route] of (input.routes ?? []).entries()) {
    sqlite
      .prepare(
        `INSERT INTO routes
          (session_id, spec, grant, credential_source, state, attempt_id, attempt_deadline_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        route.sessionId ?? `workspace_${String(index).padStart(8, '0')}`,
        route.spec ?? spec,
        route.grant === undefined ? null : route.grant,
        route.credentialSource === undefined ? null : route.credentialSource,
        route.state ?? 'ready',
        route.attemptId ?? `attempt-${index}`,
        route.attemptDeadlineAt === undefined ? null : route.attemptDeadlineAt,
        1
      );
  }
  statements.length = 0;
  kvDeletes.length = 0;

  const pin = (
    containment: StoredProviderPin['containment'] = { kilocode: true, github: true }
  ): StoredProviderPin => ({
    provider: 'cloudflare-containers',
    allocationName: null,
    configuration: null,
    billing: null,
    containment,
  });
  const platform = {
    sandboxId: SANDBOX_ID,
    timers: () => CONTROL_PLANE_TIMERS.sandbox,
  } as unknown as Platform;
  const initialize = async (
    containment?: StoredProviderPin['containment']
  ): Promise<{ notified: [string, unknown][] }> => {
    const notified: [string, unknown][] = [];
    const owners = {
      allocation: { adopt: async () => {} },
      provider: {
        build: () => ({}) as never,
        bind: async () => {},
        restore: async () => pin(containment),
      },
      sessions: {
        notify: async (sessionId: string, update: unknown) => {
          notified.push([sessionId, update]);
        },
      },
    } as unknown as StorageInitOwners;
    await initializeStorage(platform, storage, db, owners);
    return { notified };
  };
  const scopeGrantSelects = () =>
    statements.filter(
      ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?scope_grants"?/i.test(sql)
    );
  const allocationState = () =>
    sqlite.prepare("SELECT state, stop_pending FROM allocation WHERE id = 'current'").get() as
      | { state: string; stop_pending: number }
      | undefined;
  const routes = () =>
    sqlite
      .prepare('SELECT session_id, grant, state, reason FROM routes ORDER BY session_id')
      .all() as {
      session_id: string;
      grant: string | null;
      state: string;
      reason: string | null;
    }[];
  return {
    sqlite,
    db,
    storage,
    statements,
    kvStore,
    kvDeletes,
    initialize,
    scopeGrantSelects,
    allocationState,
    routes,
  };
}

describe('sandbox storage initialization', () => {
  it('wipes storage recorded under a stale generation while keeping billing keys', async () => {
    const f = await fixture({
      allocation: false,
      kv: {
        [CONTROL_PLANE_STORAGE_GENERATION_KEY]: 1,
        'container-usage:old': { tokens: 1 },
        'vercel-billing:old': { amount: 2 },
        'stale-application-key': { stale: true },
      },
    });

    await f.initialize();

    expect(f.kvStore.has('stale-application-key')).toBe(false);
    expect(f.kvStore.get('container-usage:old')).toEqual({ tokens: 1 });
    expect(f.kvStore.get('vercel-billing:old')).toEqual({ amount: 2 });
    expect(f.kvStore.get(CONTROL_PLANE_STORAGE_GENERATION_KEY)).toBe(
      CONTROL_PLANE_STORAGE_GENERATION
    );
  });

  it('treats only the current generation as current', () => {
    expect(storageRequiresGenerationWipe(undefined)).toBe(true);
    expect(storageRequiresGenerationWipe(1)).toBe(true);
    expect(storageRequiresGenerationWipe(CONTROL_PLANE_STORAGE_GENERATION)).toBe(false);
  });

  it('does not delete absent legacy KV keys on a steady-state wake-up', async () => {
    const f = await fixture({ allocation: false });

    await f.initialize();

    expect(f.kvDeletes).toEqual([]);
  });

  it('deletes legacy KV keys only when present', async () => {
    const f = await fixture({
      allocation: false,
      kv: { 'session_disk_snapshot:v1': { stale: true }, 'session_disk_allocation:v1': {} },
    });

    await f.initialize();

    expect(f.kvDeletes).toEqual(['session_disk_snapshot:v1', 'session_disk_allocation:v1']);
    expect(f.kvStore.has('session_disk_snapshot:v1')).toBe(false);
    expect(f.kvStore.has('session_disk_allocation:v1')).toBe(false);
  });

  it('retires in one query without parsing unreferenced contained grants', async () => {
    const contained = JSON.stringify(grant(true));
    const f = await fixture({
      grants: [
        { id: 'scope-a', grant: contained },
        { id: 'unused', grant: contained },
      ],
    });
    const parseSpy = vi.spyOn(persistedSessionCredentialGrantSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    await f.initialize();

    expect(f.allocationState()?.state).toBe('stopped');
    expect(f.scopeGrantSelects()).toHaveLength(1);
    expect(parseSpy).toHaveBeenCalledTimes(0);
  });

  it('parses each referenced grant once across routes sharing it', async () => {
    const contained = grant(true);
    const f = await fixture({
      grants: [{ id: 'scope-a', grant: JSON.stringify(contained) }],
      routes: [
        { sessionId: 'workspace_a', grant: 'scope-a', credentialSource: '{}' },
        { sessionId: 'workspace_b', grant: 'scope-a', credentialSource: '{}' },
      ],
    });
    const parseSpy = vi.spyOn(persistedSessionCredentialGrantSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    await f.initialize();

    expect(f.allocationState()?.state).toBe('stopped');
    expect(f.scopeGrantSelects()).toHaveLength(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: 'uncontained pin',
      containment: { kilocode: false, github: true },
      routes: [] as RouteSeed[],
      grants: [] as GrantSeed[],
    },
    {
      name: 'legacy inline JSON route grant',
      containment: { kilocode: true, github: true },
      routes: [{ grant: '{"version":1}', credentialSource: '{}' }],
      grants: [] as GrantSeed[],
    },
    {
      name: 'ready credential-bearing route without a grant',
      containment: { kilocode: true, github: true },
      routes: [{ grant: null, credentialSource: '{}' }],
      grants: [] as GrantSeed[],
    },
  ])('retires immediately for $name without querying scope_grants', async testCase => {
    const f = await fixture({
      routes: testCase.routes,
      grants: testCase.grants,
      allocationState: 'connected',
    });
    const parseSpy = vi.spyOn(persistedSessionCredentialGrantSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    await f.initialize(testCase.containment);

    expect(f.allocationState()?.state).toBe('stopping');
    expect(f.scopeGrantSelects()).toHaveLength(0);
    expect(parseSpy).toHaveBeenCalledTimes(0);
  });

  it.each([
    {
      name: 'unreferenced readable uncontained grant',
      grants: [{ id: 'scope-a', grant: JSON.stringify(grant(false)) }],
      routes: [] as RouteSeed[],
      retired: true,
    },
    {
      name: 'referenced readable uncontained grant',
      grants: [{ id: 'scope-a', grant: JSON.stringify(grant(false)) }],
      routes: [{ grant: 'scope-a', credentialSource: '{}' }],
      retired: true,
    },
    {
      name: 'missing referenced grant',
      grants: [] as GrantSeed[],
      routes: [{ grant: 'missing', credentialSource: '{}' }],
      retired: true,
    },
    {
      name: 'unreadable referenced grant',
      grants: [{ id: 'scope-a', grant: '{not json' }],
      routes: [{ grant: 'scope-a', credentialSource: '{}' }],
      retired: true,
    },
    {
      name: 'corrupt unreferenced grant',
      grants: [{ id: 'scope-a', grant: '{not json' }],
      routes: [] as RouteSeed[],
      retired: false,
    },
    {
      name: 'non-ready route with missing grant',
      grants: [{ id: 'scope-a', grant: JSON.stringify(grant(true)) }],
      routes: [{ state: 'preparing' as const, grant: 'missing', credentialSource: '{}' }],
      retired: false,
    },
    {
      name: 'credential-less ready route with missing grant',
      grants: [{ id: 'scope-a', grant: JSON.stringify(grant(true)) }],
      routes: [{ state: 'ready' as const, grant: 'missing', credentialSource: null }],
      retired: false,
    },
  ])('matches cold-start retirement semantics for $name', async testCase => {
    const f = await fixture({
      grants: testCase.grants,
      routes: testCase.routes,
      allocationState: 'connected',
    });

    await f.initialize();

    expect(f.allocationState()?.state).toBe(testCase.retired ? 'stopping' : 'connected');
    const remainingGrants = f.sqlite
      .prepare('SELECT id, grant FROM scope_grants ORDER BY id')
      .all() as { id: string; grant: string }[];
    if (testCase.retired) {
      expect(f.scopeGrantSelects()).toHaveLength(1);
      expect(remainingGrants).toEqual([]);
    } else {
      expect(remainingGrants).toEqual(
        [...testCase.grants].sort((a, b) => a.id.localeCompare(b.id))
      );
    }
  });

  it('projects only the columns needed for cold-start inspection', async () => {
    const f = await fixture({ routes: [{ grant: null, credentialSource: '{}' }] });

    await f.initialize();

    const routeSelects = f.statements.filter(
      ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?routes"?/i.test(sql)
    );
    expect(routeSelects).toHaveLength(1);
    expect(routeSelects[0].sql).not.toMatch(/\b(?:spec|environment|billing_failure)\b/i);
    expect(routeSelects[0].sql).toMatch(/\bcredential_source\b/i);
  });
});

describe('listRouteSessionIds', () => {
  it('selects only session ids across all route states without grant lookups or parsing', async () => {
    const f = await fixture({
      grants: [{ id: 'scope-a', grant: JSON.stringify(grant(true)) }],
      routes: [
        { sessionId: 'workspace_a', state: 'preparing', grant: 'scope-a', credentialSource: '{}' },
        { sessionId: 'workspace_b', state: 'ready', grant: null, credentialSource: null },
        { sessionId: 'workspace_c', state: 'failed', grant: 'missing', credentialSource: '{}' },
      ],
    });
    const parseSpy = vi.spyOn(persistedSessionCredentialGrantSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    const sessionIds = await listRouteSessionIds(f.db);

    expect(sessionIds).toEqual(['workspace_a', 'workspace_b', 'workspace_c']);
    const routeSelects = f.statements.filter(
      ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?routes"?/i.test(sql)
    );
    expect(routeSelects).toHaveLength(1);
    expect(routeSelects[0].sql).toMatch(/\bsession_id\b/i);
    expect(routeSelects[0].sql).not.toMatch(
      /\b(?:spec|grant|credential_source|environment|state|attempt_id|attempt_deadline_at|reason|failure_subtype|billing_failure|updated_at)\b/i
    );
    expect(f.scopeGrantSelects()).toHaveLength(0);
    expect(parseSpy).toHaveBeenCalledTimes(0);
  });
});

describe('deleteRoute', () => {
  it('deletes the session startup command failure note with the route', async () => {
    const noteKey = `command_failure_note:${SESSION_ID}`;
    const otherNoteKey = 'command_failure_note:workspace_other';
    const f = await fixture({
      routes: [{ sessionId: SESSION_ID }, { sessionId: 'workspace_other' }],
      kv: {
        [noteKey]: { attemptId: 'attempt-0', note: 'startup failed' },
        [otherNoteKey]: { attemptId: 'attempt-1', note: 'keep' },
      },
    });

    await deleteRoute(f.db, f.storage.kv, SESSION_ID);

    expect(f.kvStore.has(noteKey)).toBe(false);
    expect(f.kvStore.has(otherNoteKey)).toBe(true);
    expect(f.routes().some(route => route.session_id === SESSION_ID)).toBe(false);
  });
});

describe('listRoutes batch grant loading', () => {
  it('loads unique scope grants in a single query and parses each once', async () => {
    const f = await fixture({
      grants: [
        { id: 'scope-a', grant: JSON.stringify(grant(true, 'scope-a')) },
        { id: 'scope-b', grant: JSON.stringify(grant(true, 'scope-b')) },
      ],
      routes: [
        { sessionId: 'workspace_a', grant: 'scope-a', credentialSource: null },
        { sessionId: 'workspace_b', grant: 'scope-a', credentialSource: null },
        { sessionId: 'workspace_c', grant: 'scope-b', credentialSource: null },
      ],
    });
    const parseSpy = vi.spyOn(persistedSessionCredentialGrantSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    const routes = await listRoutes(f.db);

    expect(routes).toHaveLength(3);
    expect(routes.map(route => route.grant?.scopeId)).toEqual(['scope-a', 'scope-a', 'scope-b']);
    expect(f.scopeGrantSelects()).toHaveLength(1);
    expect(parseSpy).toHaveBeenCalledTimes(2);
  });

  it('chunks scope grant lookups to stay within the Durable Object parameter limit', async () => {
    const count = 40;
    const ids = Array.from({ length: count }, (_, index) => `scope-${index}`);
    const f = await fixture({
      grants: ids.map(id => ({ id, grant: JSON.stringify(grant(true, id)) })),
      routes: ids.map((id, index) => ({
        sessionId: `workspace_${String(index).padStart(8, '0')}`,
        grant: id,
        credentialSource: null,
      })),
    });
    const parseSpy = vi.spyOn(persistedSessionCredentialGrantSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    const routes = await listRoutes(f.db);

    expect(routes).toHaveLength(count);
    expect(routes.map(route => route.grant?.scopeId)).toEqual(ids);
    const selects = f.scopeGrantSelects();
    expect(selects).toHaveLength(2);
    expect(selects.every(select => select.params.length <= 32)).toBe(true);
    expect(parseSpy).toHaveBeenCalledTimes(count);
  });
});

describe('hasAnyRoute and hasPreparingRoute', () => {
  it('checks existence with a limit 1 session_id projection and no parsing', async () => {
    const f = await fixture({
      grants: [{ id: 'scope-a', grant: JSON.stringify(grant(true)) }],
      routes: [
        { sessionId: 'workspace_11111111-1111-4111-8111-111111111111', state: 'ready' },
        { sessionId: 'workspace_22222222-2222-4222-8222-222222222222', state: 'preparing' },
      ],
    });
    const parseSpy = vi.spyOn(persistedSessionCredentialGrantSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    expect(hasAnyRoute(f.db)).toBe(true);
    expect(hasPreparingRoute(f.db)).toBe(true);

    const routeSelects = f.statements.filter(
      ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?routes"?/i.test(sql)
    );
    expect(routeSelects).toHaveLength(2);
    for (const select of routeSelects) {
      expect(select.sql).toMatch(/\bsession_id\b/i);
      expect(select.sql).toMatch(/\blimit\b/i);
      expect(select.sql).not.toMatch(
        /\b(?:spec|grant|credential_source|environment|attempt_id|attempt_deadline_at|reason|failure_subtype|billing_failure|updated_at)\b/i
      );
    }
    expect(routeSelects.some(select => /\bwhere\b/i.test(select.sql))).toBe(true);
    expect(f.scopeGrantSelects()).toHaveLength(0);
    expect(parseSpy).toHaveBeenCalledTimes(0);
  });

  it('returns false for empty route tables', async () => {
    const f = await fixture();

    expect(hasAnyRoute(f.db)).toBe(false);
    expect(hasPreparingRoute(f.db)).toBe(false);
  });
});

describe('deleteRoutes', () => {
  const memberA = {
    sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
  };
  const memberB = {
    sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
    kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
  };
  const memberC = {
    sessionId: 'workspace_33333333-3333-4333-8333-333333333333',
    kiloSessionId: 'ses_cccccccccccccccccccccccccc',
  };

  function grantValue(
    scopeId: string,
    members: { sessionId: string; kiloSessionId: string }[],
    options: { capabilities?: boolean; runtimeProxy?: boolean } = {}
  ) {
    const capability = {
      credential: 'kka1.token',
      outboundContainerId: 'outbound-1',
      issuedAt: 1_000,
      expiresAt: 2_000,
    };
    const parsed = persistedSessionCredentialGrantSchema.safeParse({
      version: 1,
      containmentEnabled: true,
      scopeId,
      sandboxId: SANDBOX_ID,
      directory: '/workspace/test',
      userId: 'user-1',
      provider: 'cloudflare-containers',
      outboundContainerId: 'outbound-1',
      members,
      kilo: {
        alias: createControlPlaneCredential(SANDBOX_ID, 'kilo'),
        token: 'synthetic-token',
        targets: targets(),
        capabilities: options.capabilities
          ? Object.fromEntries(members.map(member => [member.sessionId, capability]))
          : {},
        ...(options.runtimeProxy
          ? {
              runtimeProxy: {
                targets: {
                  backendBaseUrl: 'https://worker.example.test',
                  providerBaseUrl: 'https://worker.example.test',
                  sessionIngestBaseUrl: 'https://worker.example.test',
                },
                members: members.map(member => ({ ...member, handle: 'runtime-handle' })),
              },
            }
          : {}),
      },
      preparedAt: 1_000,
      expiresAt: 2_000,
    });
    if (!parsed.success) throw new Error(`test grant invalid: ${parsed.error.message}`);
    return parsed.data;
  }

  it('scans grants once, filters shared memberships once, and removes emptied grants', async () => {
    const sharedMap = grantValue('scope-map', [memberA, memberB], { capabilities: true });
    const sharedProxy = grantValue('scope-proxy', [memberA, memberB], { runtimeProxy: true });
    const emptied = grantValue('scope-emptied', [memberA]);
    const untouched = grantValue('scope-untouched', [memberC]);
    const mapId = scopeGrantId(sharedMap);
    const proxyId = scopeGrantId(sharedProxy);
    const emptiedId = scopeGrantId(emptied);
    const untouchedId = scopeGrantId(untouched);
    const f = await fixture({
      grants: [
        { id: mapId, grant: JSON.stringify(sharedMap) },
        { id: proxyId, grant: JSON.stringify(sharedProxy) },
        { id: emptiedId, grant: JSON.stringify(emptied) },
        { id: untouchedId, grant: JSON.stringify(untouched) },
      ],
      routes: [
        { sessionId: memberA.sessionId, state: 'preparing' },
        { sessionId: memberB.sessionId, state: 'ready' },
        { sessionId: memberC.sessionId, state: 'ready' },
      ],
      kv: {
        runtime_proxy_accepted_handles: 'not-json',
        [`runtime_proxy_last_sent_handle:${memberA.sessionId}`]: 'a'.repeat(64),
        [`runtime_proxy_last_sent_handle:${memberB.sessionId}`]: 'b'.repeat(64),
        [`command_failure_note:${memberA.sessionId}`]: 'remove',
        [`command_failure_note:${memberB.sessionId}`]: 'keep',
      },
    });

    await deleteRoutes(f.db, f.storage.kv, [memberA.sessionId, memberA.sessionId]);

    expect(f.scopeGrantSelects()).toHaveLength(1);
    expect(f.routes().map(route => route.session_id)).toEqual([
      memberB.sessionId,
      memberC.sessionId,
    ]);
    expect(f.kvStore.has('runtime_proxy_accepted_handles')).toBe(false);
    expect(f.kvStore.has(`runtime_proxy_last_sent_handle:${memberA.sessionId}`)).toBe(false);
    expect(f.kvStore.has(`command_failure_note:${memberA.sessionId}`)).toBe(false);
    expect(f.kvStore.get(`runtime_proxy_last_sent_handle:${memberB.sessionId}`)).toBe(
      'b'.repeat(64)
    );
    expect(f.kvStore.get(`command_failure_note:${memberB.sessionId}`)).toBe('keep');

    const rows = f.sqlite.prepare('SELECT id, grant FROM scope_grants ORDER BY id').all() as {
      id: string;
      grant: string;
    }[];
    expect(rows.map(row => row.id)).toEqual([mapId, proxyId, untouchedId].sort());
    type StoredGrant = {
      members: { sessionId: string }[];
      kilo: {
        capabilities: Record<string, unknown>;
        runtimeProxy?: { members: { sessionId: string }[] };
      };
    };
    const byId = new Map(rows.map(row => [row.id, JSON.parse(row.grant) as StoredGrant]));
    const mapGrant = byId.get(mapId)!;
    expect(mapGrant.members.map(member => member.sessionId)).toEqual([memberB.sessionId]);
    expect(Object.keys(mapGrant.kilo.capabilities)).toEqual([memberB.sessionId]);
    const proxyGrant = byId.get(proxyId)!;
    expect(proxyGrant.members.map(member => member.sessionId)).toEqual([memberB.sessionId]);
    expect(proxyGrant.kilo.runtimeProxy?.members.map(member => member.sessionId)).toEqual([
      memberB.sessionId,
    ]);
    expect(byId.get(untouchedId)).toEqual(JSON.parse(JSON.stringify(untouched)));
    expect(byId.has(emptiedId)).toBe(false);
  });

  it('no-ops for empty input and chunks route deletes at 32 parameters', async () => {
    const count = 40;
    const f = await fixture({
      routes: Array.from({ length: count }, (_, index) => ({
        sessionId: `workspace_${String(index).padStart(8, '0')}`,
        state: 'ready' as const,
      })),
    });

    await deleteRoutes(f.db, f.storage.kv, []);
    expect(f.statements).toHaveLength(0);

    const sessionIds = Array.from(
      { length: count },
      (_, index) => `workspace_${String(index).padStart(8, '0')}`
    );
    await deleteRoutes(f.db, f.storage.kv, [...sessionIds, ...sessionIds]);

    expect(f.routes()).toEqual([]);
    const deletes = f.statements.filter(({ sql }) => /^\s*delete\b/i.test(sql.trim()));
    expect(deletes.length).toBeGreaterThanOrEqual(2);
    expect(deletes.every(({ params }) => params.length > 0 && params.length <= 32)).toBe(true);
    expect(f.scopeGrantSelects()).toHaveLength(1);
  });
});

describe('readWorkspaceTeardownSpec', () => {
  function seedWorkspace(
    f: Awaited<ReturnType<typeof fixture>>,
    input: {
      contract?: string;
      desiredState?: string;
      idleTimeoutMs?: number | null;
      specJson: string;
    }
  ) {
    f.sqlite
      .prepare(
        `INSERT INTO workspace_spec
          (id, workspace_id, contract, harness, idle_timeout_ms, spec_json, desired_state, updated_at)
         VALUES ('current', ?, ?, 'kilo2', ?, ?, ?, 1)`
      )
      .run(
        SESSION_ID,
        input.contract ?? 'sandbox_v1',
        input.idleTimeoutMs ?? null,
        input.specJson,
        input.desiredState ?? 'ready'
      );
  }

  it('projects scalar columns and legacy fallbacks without Zod validation', async () => {
    const f = await fixture();
    seedWorkspace(f, {
      idleTimeoutMs: 60_000,
      specJson: JSON.stringify({ idleTimeoutMs: 120_000 }),
    });
    const parseSpy = vi.spyOn(workspaceSpecPayloadSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    expect(readWorkspaceTeardownSpec(f.db)).toEqual({
      workspaceId: SESSION_ID,
      contract: 'sandbox_v1',
      desiredState: 'ready',
      idleTimeoutMs: 60_000,
      hasFactoryGrant: false,
      requiresExactStop: false,
    });
    expect(parseSpy).toHaveBeenCalledTimes(0);
  });

  it('falls back to spec_json idleTimeoutMs when the scalar column is null', async () => {
    const f = await fixture();
    seedWorkspace(f, { specJson: JSON.stringify({ idleTimeoutMs: 180_000 }) });

    expect(readWorkspaceTeardownSpec(f.db)?.idleTimeoutMs).toBe(180_000);
  });

  it.each([
    {
      name: 'factory grant',
      spec: { factoryGrantId: '11111111-1111-4111-8111-111111111111' },
      contract: 'sandbox_v1',
      hasFactoryGrant: true,
      requiresExactStop: true,
    },
    {
      name: 'isolated repository policy',
      spec: { repositoryPolicy: 'isolated-read-only' },
      contract: 'sandbox_v1',
      hasFactoryGrant: false,
      requiresExactStop: true,
    },
    {
      name: 'legacy contract with factory grant',
      spec: { factoryGrantId: '11111111-1111-4111-8111-111111111111' },
      contract: 'legacy_chat_workspace',
      hasFactoryGrant: true,
      requiresExactStop: false,
    },
  ])('detects $name from SQLite JSON projections', async testCase => {
    const f = await fixture();
    seedWorkspace(f, {
      contract: testCase.contract,
      specJson: JSON.stringify(testCase.spec),
    });

    expect(readWorkspaceTeardownSpec(f.db)).toMatchObject({
      contract: testCase.contract,
      hasFactoryGrant: testCase.hasFactoryGrant,
      requiresExactStop: testCase.requiresExactStop,
    });
  });

  it('fails closed for corrupt spec_json without JSON.parse errors', async () => {
    const f = await fixture();
    seedWorkspace(f, { specJson: '{not json' });

    expect(() => readWorkspaceTeardownSpec(f.db)).toThrow(WorkspaceSpecUnreadableError);
  });
});

describe('preparing route projections', () => {
  const routeSelects = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.statements.filter(
      ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?routes"?/i.test(sql)
    );

  it('extracts only org and billing origin for preparing routes', async () => {
    const f = await fixture({
      grants: [{ id: 'scope-a', grant: JSON.stringify(grant(true)) }],
      routes: [
        {
          sessionId: 'workspace_preparing',
          state: 'preparing',
          grant: 'scope-a',
          credentialSource: JSON.stringify({
            userId: 'user-1',
            kiloSessionId: 'ses_1',
            orgId: 'org-1',
            billingOrigin: 'cloud-agent-web',
            kiloToken: 'secret',
            mcpServers: { large: 'value' },
            encryptedSecrets: 'ciphertext',
          }),
        },
        {
          sessionId: 'workspace_ready',
          state: 'ready',
          credentialSource: '{',
        },
      ],
    });

    expect(listPreparingRouteCohortHints(f.db)).toEqual([
      { orgId: 'org-1', billingOrigin: 'cloud-agent-web' },
    ]);
    const selects = routeSelects(f);
    expect(selects).toHaveLength(1);
    expect(selects[0].sql).toMatch(/\bjson_extract\b/i);
    expect(selects[0].sql).toMatch(/\$\.orgId/);
    expect(selects[0].sql).toMatch(/\$\.billingOrigin/);
    expect(selects[0].sql).not.toMatch(/\bspec\b|\bmcpServers\b|\bencryptedSecrets\b/i);
    expect(selects[0].sql).not.toMatch(/json_extract\([^)]*kiloToken/i);
    expect(selects[0].params).toContain('preparing');
    expect(f.scopeGrantSelects()).toHaveLength(0);
  });

  it('throws for an unreadable preparing credential source', async () => {
    const f = await fixture({
      routes: [{ state: 'preparing', credentialSource: '{' }],
    });

    expect(() => listPreparingRouteCohortHints(f.db)).toThrow();
  });

  it.each(['[]', 'null'])(
    'throws for a valid non-object preparing credential source: %s',
    async credentialSource => {
      const f = await fixture({
        routes: [{ state: 'preparing', credentialSource }],
      });

      expect(() => listPreparingRouteCohortHints(f.db)).toThrow('Invalid route credential source');
    }
  );

  it.each([
    { field: 'orgId', value: { nested: true } },
    { field: 'billingOrigin', value: ['cloud-agent-web'] },
  ])('throws for a non-string preparing $field', async ({ field, value }) => {
    const f = await fixture({
      routes: [
        {
          state: 'preparing',
          credentialSource: JSON.stringify({
            userId: 'user-1',
            kiloSessionId: 'ses_1',
            runtimeCredentialKind: 'uts-inference',
            [field]: value,
          }),
        },
      ],
    });

    expect(() => listPreparingRouteCohortHints(f.db)).toThrow(
      `Invalid route credential source: ${field}`
    );
  });

  it('throws for a preparing source missing required identity fields', async () => {
    const f = await fixture({
      routes: [{ state: 'preparing', credentialSource: JSON.stringify({ orgId: 'org-1' }) }],
    });

    expect(() => listPreparingRouteCohortHints(f.db)).toThrow();
  });

  it('reads only attempt identity and deadline for preparing routes', async () => {
    const f = await fixture({
      routes: [
        {
          sessionId: 'workspace_a',
          state: 'preparing',
          attemptId: 'attempt-a',
          attemptDeadlineAt: 500,
        },
        {
          sessionId: 'workspace_b',
          state: 'preparing',
          attemptId: 'attempt-b',
          attemptDeadlineAt: null,
        },
        {
          sessionId: 'workspace_c',
          state: 'ready',
          attemptId: 'attempt-c',
          attemptDeadlineAt: 100,
        },
        {
          sessionId: 'workspace_d',
          state: 'failed',
          attemptId: 'attempt-d',
          attemptDeadlineAt: 200,
        },
      ],
    });

    const deadlines = listPreparingRouteAttemptDeadlines(f.db).sort((a, b) =>
      a.attemptId.localeCompare(b.attemptId)
    );

    expect(deadlines).toEqual([
      { state: 'preparing', attemptId: 'attempt-a', attemptDeadlineAt: 500 },
      { state: 'preparing', attemptId: 'attempt-b', attemptDeadlineAt: 0 },
    ]);
    const selects = routeSelects(f);
    expect(selects).toHaveLength(1);
    expect(selects[0].sql).toMatch(/\battempt_id\b/i);
    expect(selects[0].sql).toMatch(/\battempt_deadline_at\b/i);
    expect(selects[0].sql).not.toMatch(/\bspec\b|\bcredential_source\b|\bgrant\b|\benvironment\b/i);
    expect(selects[0].params).toContain('preparing');
    expect(f.scopeGrantSelects()).toHaveLength(0);
  });

  it('filters preparing routes in SQL before loading grants and decoding rows', async () => {
    const f = await fixture({
      grants: [
        { id: 'scope-preparing', grant: JSON.stringify(grant(true, 'scope-preparing')) },
        { id: 'scope-ready', grant: JSON.stringify(grant(true, 'scope-ready')) },
      ],
      routes: [
        {
          sessionId: 'workspace_preparing',
          state: 'preparing',
          grant: 'scope-preparing',
          credentialSource: null,
        },
        {
          sessionId: 'workspace_ready',
          state: 'ready',
          grant: 'scope-ready',
          credentialSource: null,
          spec: '{',
        },
        {
          sessionId: 'workspace_failed',
          state: 'failed',
          grant: null,
          credentialSource: '{',
          spec: '{',
        },
      ],
    });

    const routes = listPreparingRoutes(f.db);

    expect(routes.map(route => route.sessionId)).toEqual(['workspace_preparing']);
    expect(routes[0].grant?.scopeId).toBe('scope-preparing');
    const selects = routeSelects(f);
    expect(selects).toHaveLength(1);
    expect(selects[0].sql).toMatch(/\bwhere\b/i);
    expect(selects[0].params).toContain('preparing');
    const grantSelects = f.scopeGrantSelects();
    expect(grantSelects).toHaveLength(1);
    expect(grantSelects[0].params).toContain('scope-preparing');
    expect(grantSelects[0].params).not.toContain('scope-ready');
  });
});
