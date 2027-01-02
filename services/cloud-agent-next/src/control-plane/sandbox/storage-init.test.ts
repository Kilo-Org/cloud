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
import { addAcceptedHandleSync, type AcceptedRuntimeProxyHandle } from './accepted-handles.js';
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

function grant(
  containmentEnabled: boolean,
  scopeId = 'scope-a',
  sessionId = SESSION_ID
): SessionCredentialGrant {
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
    members: [{ sessionId, kiloSessionId: KILO_SESSION_ID }],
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

function multiMemberGrant(
  scopeId: string,
  members: SessionCredentialGrant['members']
): SessionCredentialGrant {
  const base = grant(true, scopeId, members[0]!.sessionId);
  const { runtimeCredentialKind: _runtimeCredentialKind, ...kilo } = base.kilo;
  const parsed = persistedSessionCredentialGrantSchema.safeParse({
    ...base,
    members,
    kilo: { ...kilo, token: 'test-kilo-token' },
  });
  if (!parsed.success) throw new Error(`test grant invalid: ${parsed.error.message}`);
  return parsed.data;
}

function acceptedHandle(
  scopeId: string,
  sessionId: string,
  digest: string
): AcceptedRuntimeProxyHandle {
  return {
    handleDigest: digest.repeat(64).slice(0, 64),
    handle: `handle-${scopeId}`,
    issuerSessionId: sessionId,
    scopeId,
    exp: Date.now() + 60_000,
    fence: {
      plane: 'control',
      allocationId: 'allocation-1',
      providerInstanceId: 'provider-1',
      connectionId: 'connection-1',
      wrapperInstanceId: 'wrapper-1',
    },
  };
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

describe('deleteRoutes', () => {
  it('deletes multiple routes in one transaction scanning scope_grants once', async () => {
    const sessionA = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sessionB = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const f = await fixture({
      grants: [
        { id: 'scope-a:legacy', grant: JSON.stringify(grant(true, 'scope-a', sessionA)) },
        { id: 'scope-b:legacy', grant: JSON.stringify(grant(true, 'scope-b', sessionB)) },
      ],
      routes: [
        { sessionId: sessionA, grant: 'scope-a:legacy', state: 'preparing' },
        { sessionId: sessionB, grant: 'scope-b:legacy', state: 'ready' },
        { sessionId: 'workspace_keep', grant: null, state: 'ready' },
      ],
    });
    const parseSpy = vi.spyOn(persistedSessionCredentialGrantSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    await deleteRoutes(f.db, f.storage.kv, [sessionA, sessionB, sessionA]);

    expect(f.scopeGrantSelects()).toHaveLength(1);
    expect(f.routes().map(route => route.session_id)).toEqual(['workspace_keep']);
    expect(f.sqlite.prepare('SELECT id FROM scope_grants').all()).toEqual([]);
    expect(parseSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps a multi-member grant and its accepted handles when a batch removes only one member', async () => {
    const sessionA = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sessionB = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const sessionC = 'workspace_cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const sessionD = 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const member = (sessionId: string, digit: string) => ({
      sessionId,
      kiloSessionId: `ses_${digit.repeat(26)}`,
    });
    const keptId = 'scope-kept:legacy';
    const retiredId = 'scope-retired:legacy';
    const f = await fixture({
      grants: [
        {
          id: keptId,
          grant: JSON.stringify(
            multiMemberGrant('scope-kept', [member(sessionA, 'a'), member(sessionB, 'b')])
          ),
        },
        {
          id: retiredId,
          grant: JSON.stringify(
            multiMemberGrant('scope-retired', [member(sessionC, 'c'), member(sessionD, 'd')])
          ),
        },
      ],
      routes: [
        { sessionId: sessionA, grant: keptId, state: 'ready' },
        { sessionId: sessionB, grant: keptId, state: 'ready' },
        { sessionId: sessionC, grant: retiredId, state: 'ready' },
        { sessionId: sessionD, grant: retiredId, state: 'ready' },
      ],
    });
    addAcceptedHandleSync(f.storage.kv, keptId, acceptedHandle('scope-kept', sessionA, 'a'));
    addAcceptedHandleSync(f.storage.kv, retiredId, acceptedHandle('scope-retired', sessionC, 'c'));

    await deleteRoutes(f.db, f.storage.kv, [sessionA, sessionC, sessionD]);

    const rows = f.sqlite.prepare('SELECT id, grant FROM scope_grants').all() as {
      id: string;
      grant: string;
    }[];
    expect(rows.map(row => row.id)).toEqual([keptId]);
    expect(JSON.parse(rows[0]!.grant).members).toEqual([member(sessionB, 'b')]);
    expect(f.routes().map(route => route.session_id)).toEqual([sessionB]);
    expect(Object.keys(f.kvStore.get('runtime_proxy_accepted_handles') as object)).toEqual([
      keptId,
    ]);
  });

  it('short-circuits on no session ids and chunks route deletes to 32 bound parameters', async () => {
    const ids = Array.from(
      { length: 40 },
      (_, index) => `workspace_${String(index).padStart(8, '0')}`
    );
    const f = await fixture({ routes: ids.map(sessionId => ({ sessionId })) });
    const transactionSpy = vi.spyOn(f.storage, 'transactionSync');

    await deleteRoutes(f.db, f.storage.kv, []);
    expect(transactionSpy).not.toHaveBeenCalled();
    expect(f.statements).toHaveLength(0);
    transactionSpy.mockRestore();

    await deleteRoutes(f.db, f.storage.kv, [...ids, ...ids]);

    const routeDeletes = f.statements.filter(
      ({ sql }) => /^\s*delete\b/i.test(sql.trim()) && /\bfrom\s+"?routes"?/i.test(sql)
    );
    expect(routeDeletes).toHaveLength(2);
    expect(routeDeletes.every(({ params }) => params.length <= 32)).toBe(true);
    expect(f.scopeGrantSelects()).toHaveLength(1);
    expect(f.routes()).toEqual([]);
  });
});

describe('narrow route existence queries', () => {
  it('checks any and preparing routes with LIMIT 1 session_id queries without reading grants', async () => {
    const f = await fixture({
      grants: [{ id: 'scope-a', grant: JSON.stringify(grant(true)) }],
      routes: [
        { sessionId: 'workspace_a', state: 'preparing', grant: 'scope-a', credentialSource: '{}' },
        { sessionId: 'workspace_b', state: 'ready', grant: 'scope-a', credentialSource: '{}' },
      ],
    });
    const parseSpy = vi.spyOn(persistedSessionCredentialGrantSchema, 'safeParse');
    onTestFinished(() => parseSpy.mockRestore());

    expect(hasAnyRoute(f.db)).toBe(true);
    expect(hasPreparingRoute(f.db)).toBe(true);
    expect(f.scopeGrantSelects()).toHaveLength(0);
    expect(parseSpy).toHaveBeenCalledTimes(0);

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
  });

  it('reports false without matching rows', async () => {
    const f = await fixture({ routes: [{ sessionId: 'workspace_ready', state: 'ready' }] });

    expect(hasAnyRoute(f.db)).toBe(true);
    expect(hasPreparingRoute(f.db)).toBe(false);

    const empty = await fixture({ routes: [] });
    expect(hasAnyRoute(empty.db)).toBe(false);
    expect(hasPreparingRoute(empty.db)).toBe(false);
  });
});

describe('listRoutes batch grant loading', () => {
  it('projects legacy stored route runtime profiles when strict parsing rejects the spec', async () => {
    const f = await fixture({ routes: [{ sessionId: 'workspace_legacy' }] });
    const legacySpec = {
      sessionId: 'workspace_legacy',
      kiloSessionId: KILO_SESSION_ID,
      directory: '/workspace/test',
      attemptId: 'attempt-1',
      runtimeSkills: [
        {
          name: 'review',
          rawMarkdown: '# Review',
          files: { 'legacy/./notes.md': 'legacy', 'scripts/run.sh': 'echo ok' },
        },
      ],
      runtimeAgents: [
        { slug: 'explore', name: 'Explore', config: {} },
        { slug: 'reviewer', name: 'Reviewer', config: {} },
      ],
    };
    f.sqlite
      .prepare('UPDATE routes SET spec = ? WHERE session_id = ?')
      .run(JSON.stringify(legacySpec), 'workspace_legacy');

    const routes = await listRoutes(f.db);

    expect(routes).toHaveLength(1);
    expect(routes[0].spec.runtimeSkills).toEqual([
      { name: 'review', rawMarkdown: '# Review', files: { 'scripts/run.sh': 'echo ok' } },
    ]);
    expect(routes[0].spec.runtimeAgents).toEqual([
      { slug: 'reviewer', name: 'Reviewer', config: {} },
    ]);
  });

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
