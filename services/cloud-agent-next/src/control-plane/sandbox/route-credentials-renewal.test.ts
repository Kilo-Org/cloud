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
import { initialAllocationState, type AllocationState } from './allocation.js';
import migrations from './drizzle/migrations.js';
import type { Platform } from './platform.js';
import {
  commitReissuedRouteGrant,
  createCredentials,
  isSameRenewalRoute,
  type CredentialMcpSentState,
  type RouteGrantReissueAttempt,
} from './route-credentials.js';
import {
  listRoutes,
  readRoute,
  writeRoute,
  type RouteContext,
  type RouteRecord,
} from './routes.js';
import type { OrganizationMembershipReader } from './organization-membership.js';
import { writeScopeGrant } from './scope-grants.js';

const SANDBOX_ID = 'ses-abcdef';
const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const KILO_SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const PROVIDER_REF = 'provider-ref-1';

function targets() {
  const derived = deriveKiloSandboxTargets({}, '');
  if (!derived.success) throw new Error('test targets must derive');
  return derived.targets;
}

function runtimeProxyTargets() {
  const facade = 'https://worker.example.test';
  return {
    backendBaseUrl: facade,
    providerBaseUrl: facade,
    sessionIngestBaseUrl: facade,
  };
}

function makeGrant(
  input: {
    scopeId?: string;
    preparedAt?: number;
    expiresAt?: number;
    sessionId?: string;
    kiloSessionId?: string;
  } = {}
): SessionCredentialGrant {
  const now = Date.now();
  const sessionId = input.sessionId ?? SESSION_ID;
  const kiloSessionId = input.kiloSessionId ?? KILO_SESSION_ID;
  const value = {
    version: 1,
    containmentEnabled: true,
    scopeId: input.scopeId ?? 'scope-1',
    sandboxId: SANDBOX_ID,
    directory: '/workspace/test',
    userId: 'user-a',
    provider: 'cloudflare-containers',
    outboundContainerId: 'outbound-1',
    members: [{ sessionId, kiloSessionId }],
    kilo: {
      alias: createControlPlaneCredential(SANDBOX_ID, 'kilo'),
      runtimeCredentialKind: 'uts-inference',
      targets: targets(),
      capabilities: {},
      runtimeProxy: {
        targets: runtimeProxyTargets(),
        members: [{ sessionId, kiloSessionId, handle: 'runtime-handle-1' }],
      },
    },
    preparedAt: input.preparedAt ?? now - 60_000,
    expiresAt: input.expiresAt ?? now + 30 * 60_000,
  };
  const parsed = persistedSessionCredentialGrantSchema.safeParse(value);
  if (!parsed.success) throw new Error(`test grant invalid: ${parsed.error.message}`);
  return parsed.data;
}

function makeRoute(input: {
  grant: SessionCredentialGrant | null;
  attemptId?: string;
  sessionId?: string;
  kiloSessionId?: string;
  credentialSource?: RouteRecord['credentialSource'];
  worktreeRecovery?: RouteRecord['spec']['worktreeRecovery'];
  state?: RouteRecord['state'];
}): RouteRecord {
  const attemptId = input.attemptId ?? 'attempt-1';
  const sessionId = input.sessionId ?? SESSION_ID;
  return {
    sessionId,
    spec: {
      sessionId,
      kiloSessionId: input.kiloSessionId ?? KILO_SESSION_ID,
      directory: '/workspace/test',
      attemptId,
      ...(input.worktreeRecovery === undefined ? {} : { worktreeRecovery: input.worktreeRecovery }),
    },
    grant: input.grant,
    credentialSource: input.credentialSource ?? null,
    environment: null,
    state: input.state ?? 'ready',
    attemptId,
    attemptDeadlineAt: 0,
    reason: null,
  };
}

function credentialSource(
  orgId = 'org-a',
  kiloSessionId = KILO_SESSION_ID
): RouteRecord['credentialSource'] {
  return {
    userId: 'user-a',
    kiloSessionId,
    runtimeCredentialKind: 'uts-inference',
    orgId,
  };
}

async function sqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kvStore = new Map<string, unknown>();
  const storage = {
    kv: {
      get<T>(key: string): T | undefined {
        return kvStore.get(key) as T | undefined;
      },
      put(key: string, value: unknown): void {
        kvStore.set(key, value);
      },
      delete(key: string): boolean {
        return kvStore.delete(key);
      },
      list({ prefix }: { prefix?: string } = {}): Iterable<[string, unknown]> {
        return [...kvStore.entries()].filter(
          ([key]) => prefix === undefined || key.startsWith(prefix)
        );
      },
    },
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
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
    async get(key: string): Promise<unknown> {
      return kvStore.get(key);
    },
    async put(key: string, value: unknown): Promise<void> {
      kvStore.set(key, value);
    },
    async delete(key: string): Promise<boolean> {
      return kvStore.delete(key);
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  return { sqlite, storage, db, kvStore };
}

function seedRoute(db: ReturnType<typeof drizzle>, route: RouteRecord): void {
  if (route.grant !== null) writeScopeGrant(db, route.grant);
  writeRoute(db, route);
}

function seedSandboxV1Workspace(sqlite: DatabaseSync): void {
  const spec = {
    mode: 'blank',
    directory: '/workspace/test',
    owner: { userId: 'user-a', orgId: null },
    provider: 'kilo-managed',
    providerBinding: null,
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: 'user-a' },
    placement: {},
  };
  sqlite
    .prepare(
      `INSERT INTO workspace_spec (
        id, workspace_id, contract, harness, origin, idle_timeout_ms, spec_json,
        prepare_spec_json, spec_revision, desired_state, allocation_generation,
        prepare_attempt, prepare_deadline_at, ready_generation, setup_executed_generation,
        last_error, updated_at
      ) VALUES ('current', 'ws-1', 'sandbox_v1', 'kilo2', NULL, NULL, ?, NULL, 1, 'ready', 'gen-1', 0, NULL, 'gen-1', NULL, NULL, 1)`
    )
    .run(JSON.stringify(spec));
}

function routeContext(
  db: ReturnType<typeof drizzle>,
  storage: DurableObjectStorage,
  notify: RouteContext['notify']
): RouteContext {
  return {
    db,
    acceptedHandles: storage.kv as never,
    now: () => Date.now(),
    routePreparationMs: CONTROL_PLANE_TIMERS.sandbox.routePreparationMs,
    sendPrepare: () => {},
    releasePreparation: () => {},
    notify,
    markInteractive: () => {},
    issueGrant: async () => {
      throw new Error('unexpected grant issuance');
    },
    publishGrant: () => {},
    announceRestart: () => {},
  };
}

function allocationState(overrides: Partial<AllocationState> = {}): AllocationState {
  return {
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: 'alloc-1',
    connectionId: 'conn-1',
    providerRef: PROVIDER_REF,
    ...overrides,
  };
}

function commitHarness(db: ReturnType<typeof drizzle>, storage: DurableObjectStorage) {
  const allocation = allocationState();
  const socket = {} as WebSocket;
  const send = vi.fn(() => true);
  const retire = vi.fn(async (_sessionId: string) => true);
  const chatRepositories = vi.fn((): { kind: string } => ({ kind: 'none' }));
  const owners = {
    allocation: { read: vi.fn(async () => allocation) },
    wrapper: {
      bound: vi.fn(() => socket),
      send,
      attachment: () => undefined,
      connectionOrdinal: () => 0,
    },
    workspaceScm: { chatRepositories },
    routes: {
      retire,
      context: vi.fn(),
      failAttempt: vi.fn(),
      prepareFrame: vi.fn(),
    },
    provider: {
      kind: () => 'cloudflare-containers',
      adapter: () => ({}),
      containment: () => true,
      pin: () => null,
    },
    egress: { awsGitSignUrl: vi.fn(async () => null) },
    sessions: { owner: vi.fn(async () => 'user-a'), peer: vi.fn(() => null) },
    lease: {},
  };
  const platform = {
    sandboxId: SANDBOX_ID,
    env: () => ({}),
    timers: () => CONTROL_PLANE_TIMERS.sandbox,
    waitUntil: vi.fn(),
    enqueue: <T>(task: () => Promise<T>): Promise<T> => task(),
    dispatch: vi.fn(),
    reschedule: vi.fn(),
    armBy: vi.fn(),
  } as unknown as Platform;
  const cred: CredentialMcpSentState = { sentMcpExpiresAt: new Map() };
  return { platform, storage, db, cred, owners, allocation, send, retire, chatRepositories };
}

function credentialsHarness(
  db: ReturnType<typeof drizzle>,
  storage: DurableObjectStorage,
  input: {
    membership?: OrganizationMembershipReader;
    leaseAdmit?: ReturnType<typeof vi.fn>;
    chatRepositories?: ReturnType<typeof vi.fn>;
  } = {}
) {
  const state = allocationState();
  const socket = {} as WebSocket;
  const notify = vi.fn(async () => {});
  const retire = vi.fn(async (_sessionId: string) => true);
  const membership: OrganizationMembershipReader =
    input.membership ?? vi.fn<OrganizationMembershipReader>(async () => true);
  const leaseAdmit =
    input.leaseAdmit ??
    vi.fn(async () => ({ ok: false as const, reason: 'rollout_not_enabled', retryable: true }));
  const chatRepositories = input.chatRepositories ?? vi.fn(() => ({ kind: 'none' as const }));
  const owners = {
    allocation: { read: vi.fn(async () => state) },
    wrapper: {
      bound: vi.fn(() => socket),
      send: vi.fn(() => true),
      attachment: () => undefined,
      connectionOrdinal: () => 0,
    },
    sessions: { owner: vi.fn(async () => 'user-a'), peer: vi.fn(() => null) },
    provider: {
      adapter: () => ({}),
      containment: () => true,
      kind: () => 'cloudflare-containers',
      pin: () => null,
    },
    stop: { inFlight: () => false },
    routes: {
      context: () => routeContext(db, storage, notify),
      failAttempt: vi.fn(),
      prepareFrame: vi.fn(),
      retire,
    },
    attempts: { settled: () => undefined },
    egress: { awsGitSignUrl: vi.fn(async () => null) },
    workspaceScm: { chatRepositories },
    lease: {
      readBillingAdmission: () => undefined,
      recordBillingAdmission: vi.fn(),
      admit: leaseAdmit,
    },
  };
  const platform = {
    sandboxId: SANDBOX_ID,
    env: () => ({}),
    timers: () => CONTROL_PLANE_TIMERS.sandbox,
    waitUntil: vi.fn(),
    enqueue: <T>(task: () => Promise<T>): Promise<T> => task(),
    dispatch: vi.fn(),
    reschedule: vi.fn(),
    armBy: vi.fn(),
  } as unknown as Platform;
  const creds = createCredentials(storage, db, {
    platform: () => platform,
    owners: () => owners as never,
    seams: {
      grantIssueMs: () => undefined,
      mcpGrantIssueMs: () => undefined,
      membership,
      mcpGrant: vi.fn(async () => undefined),
      bind: vi.fn(async () => ({ bound: true as const })),
    },
  });
  return { creds, owners, membership, leaseAdmit, routeNotify: notify, retire, state };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 24): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

describe('isSameRenewalRoute', () => {
  const route = makeRoute({ grant: makeGrant() });

  it('accepts only the same ready attempt and stored grant', () => {
    expect(isSameRenewalRoute(route, route)).toBe(true);
    expect(isSameRenewalRoute(route, null)).toBe(false);
    expect(isSameRenewalRoute(route, { ...route, state: 'preparing' })).toBe(false);
    expect(isSameRenewalRoute(route, { ...route, attemptId: 'attempt-2' })).toBe(false);
    expect(
      isSameRenewalRoute(route, { ...route, grant: makeGrant({ preparedAt: Date.now() + 1 }) })
    ).toBe(false);
  });
});

describe('commitReissuedRouteGrant', () => {
  it('preserves the latest stored worktree recovery while publishing an issued grant', async () => {
    const { db, storage } = await sqliteFixture();
    const h = commitHarness(db, storage);
    const now = Date.now();
    const oldRecovery = { files: [{ path: 'src/a.ts', status: 'modified' as const }] };
    const newRecovery = {
      files: [{ path: 'src/a.ts', status: 'modified' as const, patch: 'new recovery patch' }],
    };
    const snapshotGrant = makeGrant({ preparedAt: now - 120_000, expiresAt: now + 20 * 60_000 });
    const snapshot = makeRoute({ grant: snapshotGrant, worktreeRecovery: oldRecovery });
    const current = makeRoute({ grant: snapshotGrant, worktreeRecovery: newRecovery });
    seedRoute(db, current);
    const issuedGrant = makeGrant({ preparedAt: now - 60_000, expiresAt: now + 30 * 60_000 });
    const attempt: RouteGrantReissueAttempt = {
      kind: 'issued',
      spec: { ...snapshot.spec, directory: '/workspace/issued', worktreeRecovery: oldRecovery },
      grant: issuedGrant,
      cloudAgentMcp: undefined,
    };

    const outcome = await commitReissuedRouteGrant(
      h.platform,
      storage,
      db,
      h.cred,
      h.owners as never,
      snapshot,
      h.allocation,
      attempt
    );
    expect(outcome.kind).toBe('issued');
    if (outcome.kind !== 'issued') return;
    expect(outcome.route.spec.directory).toBe('/workspace/issued');
    expect(outcome.route.spec.worktreeRecovery).toEqual(newRecovery);
    expect(h.send).toHaveBeenCalledTimes(1);
    const stored = await readRoute(db, SESSION_ID);
    expect(stored?.spec.worktreeRecovery).toEqual(newRecovery);
    expect(stored?.grant?.expiresAt).toBe(issuedGrant.expiresAt);
  });

  it('returns stale for an issued attempt after the route attempt changed', async () => {
    const { db, storage } = await sqliteFixture();
    const h = commitHarness(db, storage);
    const snapshotGrant = makeGrant();
    const snapshot = makeRoute({ grant: snapshotGrant });
    seedRoute(db, makeRoute({ grant: snapshotGrant, attemptId: 'attempt-2' }));
    const attempt: RouteGrantReissueAttempt = {
      kind: 'issued',
      spec: snapshot.spec,
      grant: makeGrant({ preparedAt: Date.now() - 30_000 }),
      cloudAgentMcp: undefined,
    };

    await expect(
      commitReissuedRouteGrant(
        h.platform,
        storage,
        db,
        h.cred,
        h.owners as never,
        snapshot,
        h.allocation,
        attempt
      )
    ).resolves.toEqual({ kind: 'stale' });
    expect(h.send).not.toHaveBeenCalled();
  });

  it('returns inactive for an issued attempt when the allocation connection changed', async () => {
    const { db, storage } = await sqliteFixture();
    const h = commitHarness(db, storage);
    const snapshotGrant = makeGrant();
    const snapshot = makeRoute({ grant: snapshotGrant });
    seedRoute(db, snapshot);
    h.allocation.connectionId = 'conn-2';
    const attempt: RouteGrantReissueAttempt = {
      kind: 'issued',
      spec: snapshot.spec,
      grant: makeGrant({ preparedAt: Date.now() - 30_000 }),
      cloudAgentMcp: undefined,
    };

    await expect(
      commitReissuedRouteGrant(
        h.platform,
        storage,
        db,
        h.cred,
        h.owners as never,
        snapshot,
        allocationState(),
        attempt
      )
    ).resolves.toEqual({ kind: 'inactive' });
    expect(h.send).not.toHaveBeenCalled();
  });

  it('returns unavailable for an issued attempt when workspace SCM access is unavailable', async () => {
    const { db, storage } = await sqliteFixture();
    const h = commitHarness(db, storage);
    const snapshotGrant = makeGrant();
    const snapshot = makeRoute({ grant: snapshotGrant });
    seedRoute(db, snapshot);
    h.chatRepositories.mockReturnValue({ kind: 'unavailable' as const });
    const attempt: RouteGrantReissueAttempt = {
      kind: 'issued',
      spec: snapshot.spec,
      grant: makeGrant({ preparedAt: Date.now() - 30_000 }),
      cloudAgentMcp: undefined,
    };

    await expect(
      commitReissuedRouteGrant(
        h.platform,
        storage,
        db,
        h.cred,
        h.owners as never,
        snapshot,
        h.allocation,
        attempt
      )
    ).resolves.toEqual({ kind: 'unavailable' });
    expect(h.send).not.toHaveBeenCalled();
    expect((await readRoute(db, SESSION_ID))?.grant?.expiresAt).toBe(snapshotGrant.expiresAt);
  });

  it('retires the matching route on a proven revocation', async () => {
    const { db, storage } = await sqliteFixture();
    const h = commitHarness(db, storage);
    const snapshot = makeRoute({ grant: makeGrant(), credentialSource: credentialSource() });
    seedRoute(db, snapshot);

    await expect(
      commitReissuedRouteGrant(
        h.platform,
        storage,
        db,
        h.cred,
        h.owners as never,
        snapshot,
        h.allocation,
        { kind: 'revoked' }
      )
    ).resolves.toEqual({ kind: 'released' });
    expect(h.retire).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
  });

  it('retires a revocation when only the stored grant changed', async () => {
    const { db, storage } = await sqliteFixture();
    const h = commitHarness(db, storage);
    const snapshot = makeRoute({ grant: makeGrant(), credentialSource: credentialSource() });
    seedRoute(
      db,
      makeRoute({
        grant: makeGrant({ preparedAt: Date.now() - 30_000 }),
        credentialSource: credentialSource(),
      })
    );

    await expect(
      commitReissuedRouteGrant(
        h.platform,
        storage,
        db,
        h.cred,
        h.owners as never,
        snapshot,
        h.allocation,
        { kind: 'revoked' }
      )
    ).resolves.toEqual({ kind: 'released' });
    expect(h.retire).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
  });

  it.each([
    ['attempt', { attemptId: 'attempt-2', credentialSource: credentialSource() }],
    ['credential source', { attemptId: 'attempt-1', credentialSource: credentialSource('org-b') }],
  ])('does not retire a stale revocation after the %s changed', async (_, overrides) => {
    const { db, storage } = await sqliteFixture();
    const h = commitHarness(db, storage);
    const snapshot = makeRoute({ grant: makeGrant(), credentialSource: credentialSource() });
    seedRoute(db, makeRoute({ grant: snapshot.grant, ...overrides }));

    await expect(
      commitReissuedRouteGrant(
        h.platform,
        storage,
        db,
        h.cred,
        h.owners as never,
        snapshot,
        h.allocation,
        { kind: 'revoked' }
      )
    ).resolves.toEqual({ kind: 'stale' });
    expect(h.retire).not.toHaveBeenCalled();
  });

  it('retires a route that failed in the same attempt after a proven revocation', async () => {
    const { db, storage } = await sqliteFixture();
    const h = commitHarness(db, storage);
    const snapshot = makeRoute({ grant: makeGrant(), credentialSource: credentialSource() });
    seedRoute(
      db,
      makeRoute({
        grant: snapshot.grant,
        state: 'failed',
        credentialSource: credentialSource(),
      })
    );

    await expect(
      commitReissuedRouteGrant(
        h.platform,
        storage,
        db,
        h.cred,
        h.owners as never,
        snapshot,
        h.allocation,
        { kind: 'revoked' }
      )
    ).resolves.toEqual({ kind: 'released' });
    expect(h.retire).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
  });
});

describe('renewDue admission refusal', () => {
  it('keeps the route ready and schedules a retry when admission refuses retryably', async () => {
    const { db, sqlite, storage } = await sqliteFixture();
    seedSandboxV1Workspace(sqlite);
    const grant = makeGrant({ expiresAt: Date.now() + 30 * 60_000 });
    seedRoute(db, makeRoute({ grant, credentialSource: credentialSource() }));
    const h = credentialsHarness(db, storage, {
      leaseAdmit: vi.fn(async () => ({
        ok: false as const,
        reason: 'rollout_not_enabled',
        retryable: true,
      })),
    });

    await h.creds.renewDue(h.state);

    expect(h.membership).not.toHaveBeenCalled();
    expect(h.owners.wrapper.bound).not.toHaveBeenCalled();
    expect((await readRoute(db, SESSION_ID))?.state).toBe('ready');
    const nextRetry = h.creds.nextRenewalAt(await listRoutes(db));
    expect(nextRetry).not.toBeNull();
    expect(nextRetry as number).toBeGreaterThan(Date.now());
  });

  it('fails the route without issuing a grant when admission refuses permanently', async () => {
    const { db, sqlite, storage } = await sqliteFixture();
    seedSandboxV1Workspace(sqlite);
    const grant = makeGrant({ expiresAt: Date.now() + 30 * 60_000 });
    seedRoute(db, makeRoute({ grant, credentialSource: credentialSource() }));
    const h = credentialsHarness(db, storage, {
      leaseAdmit: vi.fn(async () => ({
        ok: false as const,
        reason: 'managed_compute_not_paid',
      })),
    });

    await h.creds.renewDue(h.state);

    expect(h.membership).not.toHaveBeenCalled();
    expect(h.owners.wrapper.bound).not.toHaveBeenCalled();
    expect((await readRoute(db, SESSION_ID))?.state).toBe('failed');
    expect(h.routeNotify).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({ state: 'failed', reason: 'workspace_setup_failed' })
    );
  });
});

describe('concurrent route grant renewal', () => {
  it('joins one in-flight issuance between the alarm and deliver paths', async () => {
    const { db, storage } = await sqliteFixture();
    const grant = makeGrant({ expiresAt: Date.now() + 30 * 60_000 });
    seedRoute(db, makeRoute({ grant, credentialSource: credentialSource() }));
    const membership = deferred<boolean>();
    const membershipMock = vi.fn(() => membership.promise);
    const h = credentialsHarness(db, storage, { membership: membershipMock });
    const route = await readRoute(db, SESSION_ID);
    if (route === null) throw new Error('route fixture missing');

    const alarmRenewal = h.creds.renewDue(h.state);
    const deliveryRenewal = h.creds.renew(route, h.state);
    await flushMicrotasks();
    expect(membershipMock).toHaveBeenCalledTimes(1);
    membership.resolve(false);
    await expect(alarmRenewal).resolves.toBeUndefined();
    await expect(deliveryRenewal).resolves.toEqual({ kind: 'released' });
    expect(membershipMock).toHaveBeenCalledTimes(1);
  });

  it('fails expired members on a rejected scope so the alarm does not re-arm immediately', async () => {
    const { db, storage } = await sqliteFixture();
    const now = Date.now();
    const grant = makeGrant({ preparedAt: now - 120_000, expiresAt: now - 60_000 });
    seedRoute(db, makeRoute({ grant, credentialSource: credentialSource() }));
    const failure = new Error('route retirement failed');
    const membershipMock = vi.fn(async () => false);
    const h = credentialsHarness(db, storage, { membership: membershipMock });
    h.retire.mockRejectedValueOnce(failure);

    await expect(h.creds.renewDue(h.state)).resolves.toBeUndefined();

    expect(h.retire).toHaveBeenCalledWith(SESSION_ID);
    expect((await readRoute(db, SESSION_ID))?.state).toBe('failed');
    expect(h.creds.nextRenewalAt(await listRoutes(db))).toBeNull();
    expect(h.routeNotify).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({ state: 'failed', reason: 'workspace_setup_failed' })
    );
  });

  it('isolates a rejecting scope while committing the other scopes', async () => {
    const { db, sqlite, storage } = await sqliteFixture();
    const firstSession = 'workspace_22222222-2222-4222-8222-222222222222';
    const firstKiloSession = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const firstGrant = makeGrant({
      scopeId: 'scope-a',
      sessionId: firstSession,
      kiloSessionId: firstKiloSession,
      expiresAt: Date.now() + 30 * 60_000,
    });
    const secondGrant = makeGrant({
      scopeId: 'scope-b',
      sessionId: SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      expiresAt: Date.now() + 30 * 60_000,
    });
    seedRoute(
      db,
      makeRoute({
        sessionId: firstSession,
        kiloSessionId: firstKiloSession,
        grant: firstGrant,
        credentialSource: credentialSource('org-a', firstKiloSession),
      })
    );
    seedRoute(
      db,
      makeRoute({
        sessionId: SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        grant: secondGrant,
        credentialSource: credentialSource('org-b', KILO_SESSION_ID),
      })
    );
    const failure = new Error('route retirement failed');
    const membershipMock = vi.fn(async () => false);
    const h = credentialsHarness(db, storage, { membership: membershipMock });
    h.retire.mockImplementation(async (sessionId: string) => {
      if (sessionId === firstSession) throw failure;
      sqlite.prepare('DELETE FROM routes WHERE session_id = ?').run(sessionId);
      return true;
    });

    await expect(h.creds.renewDue(h.state)).resolves.toBeUndefined();

    expect(h.retire).toHaveBeenCalledWith(firstSession);
    expect(h.retire).toHaveBeenCalledWith(SESSION_ID);
    expect(await readRoute(db, SESSION_ID)).toBeNull();
    expect((await readRoute(db, firstSession))?.state).toBe('ready');
    const nextRetry = h.creds.nextRenewalAt(await listRoutes(db));
    expect(nextRetry).not.toBeNull();
    expect(nextRetry as number).toBeGreaterThan(Date.now());
  });
});
