import type {
  EnvironmentBuildInput as ProfileBuildInput,
  EnvironmentReferenceRepository,
} from '@kilocode/cloud-agent-profile';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { environmentSnapshotDecision } from '../control-plane/sandbox/environment-snapshot-launch.js';
import type { EnvironmentBuildEvents } from '../shared/environment-build-protocol.js';
import { RUNTIME_BASE_ABI } from '../sandbox-control/runtime-release.js';
import { buildInputRecordOf } from './build-input.js';
import type { BuilderGitSource } from './access.js';
import {
  EnvironmentBuildCoordinator,
  type CoordinatorDeps,
  type CoordinatorEnvironment,
  type RunnerAuth,
} from './coordinator.js';
import migrations from './drizzle/migrations.js';
import { PREPARING_TICK_MS } from './policy.js';
import type { EnvironmentScope } from './reference.js';
import { BuildStore, type BuildInputRecord, type BuildRow } from './store.js';
import type { BuildTargetResolution, EnvironmentBuildTarget } from './target.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const { EnvironmentBuild, logEnvironmentBuildCoordinator } =
  await import('./environment-build-do.js');

const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000001';
const OWNER_ID = '00000000-0000-4000-8000-000000000002';
const ALLOCATION_ID = '00000000-0000-4000-8000-000000000003';
const BUILD_ID = '00000000-0000-4000-8000-000000000004';
const REQUEST_ID = '00000000-0000-4000-8000-000000000005';
const REQUEST_ID_TWO = '00000000-0000-4000-8000-000000000006';
const OTHER_BUILD_ID = '00000000-0000-4000-8000-000000000007';
const ACTOR_USER_ID = 'owner@example.com';
const NOW = 1_000;
const RENEWAL_NOW = 65_000;

const OWNER: EnvironmentScope['owner'] = { type: 'organization', id: OWNER_ID };
const SCOPE: EnvironmentScope = {
  environmentId: ENVIRONMENT_ID,
  owner: OWNER,
  configurationRevision: 1,
  repository: { platform: 'github', repoFullName: 'acme/widgets' },
};
const TARGET: EnvironmentBuildTarget = {
  provider: 'cloudflare-containers',
  instance: 'standard-3',
};
const TARGET_RESOLUTION: BuildTargetResolution = { ok: true, target: TARGET };
const BUILD_INPUT: ProfileBuildInput = {
  reference: SCOPE,
  repoFullName: 'acme/widgets',
  commands: [],
  plainVars: {},
  encryptedSecrets: {},
  sandboxAllocation: null,
};
const GIT_SOURCE: CoordinatorEnvironment['gitSource'] = async () => ({
  ok: true,
  git: { url: 'https://github.com/acme/widgets.git' },
});

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('Condition was not reached');
}

/** Deterministic seeded shuffle (mulberry32) for reproducible completion orders. */
function seededShuffle<T>(values: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(next() * (index + 1));
    [result[index], result[swap]] = [result[swap]!, result[index]!];
  }
  return result;
}

function credentialGate() {
  const waiters: Array<Deferred<boolean>> = [];
  let open = false;
  return {
    waiters,
    matches: () => {
      if (open) return Promise.resolve(true);
      const waiter = deferred<boolean>();
      waiters.push(waiter);
      return waiter.promise;
    },
    open: () => {
      open = true;
    },
    resolve: (index: number, value = true) => {
      const waiter = waiters[index];
      if (waiter === undefined) throw new Error(`Missing credential waiter ${index}`);
      waiter.resolve(value);
    },
  };
}

async function createDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const transactionSync = <T>(action: () => T): T => {
    sqlite.exec('BEGIN');
    try {
      const result = action();
      sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  };
  let alarm: number | null = null;
  const storage = {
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
    transactionSync,
    getAlarm: async () => alarm,
    setAlarm: async (at: number | Date) => {
      alarm = at instanceof Date ? at.getTime() : at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  return { db, sqlite, transactionSync, storage, getAlarm: () => alarm };
}

type HarnessOptions = {
  now?: () => number;
  environment?: Partial<CoordinatorEnvironment>;
  provider?: Partial<CoordinatorDeps['provider']>;
  boundProvider?: Partial<ReturnType<CoordinatorDeps['provider']['bind']>>;
  preparation?: Partial<CoordinatorDeps['preparation']>;
  runnerCredentialMatches?: CoordinatorDeps['runnerCredentialMatches'];
  runnerCredential?: CoordinatorDeps['runnerCredential'];
  log?: CoordinatorDeps['log'];
};

async function createHarness(options: HarnessOptions = {}) {
  const database = await createDatabase();
  const store = new BuildStore(database.db);
  const alarms: number[] = [];
  const logs: Array<{
    message: string;
    fields: Parameters<CoordinatorDeps['log']>[1];
  }> = [];
  let nextUuid = 8;
  const now = options.now ?? (() => NOW);
  const environment: CoordinatorEnvironment = {
    reference: options.environment?.reference ?? (async () => SCOPE),
    exists: options.environment?.exists ?? (async () => true),
    buildInput: options.environment?.buildInput ?? (async () => BUILD_INPUT),
    actorAccess: options.environment?.actorAccess ?? (async () => 'manage'),
    gitSource: options.environment?.gitSource ?? GIT_SOURCE,
    buildTarget: options.environment?.buildTarget ?? (async () => TARGET_RESOLUTION),
  };
  const provider = {
    bind: () => ({
      admitBilling: async () => {},
      launch: async () => {},
      capture: async () => ({ status: 'failed' as const, reason: 'snapshot_failed' as const }),
      stop: async () => 'terminal' as const,
      renewLease: async () => {},
      ...options.boundProvider,
    }),
    runtimeReleaseId: async () => null,
    snapshotBase: async () => ({
      provider: 'cloudflare-containers' as const,
      baseImage: null,
      compareBase: () => 'current' as const,
    }),
    ...options.provider,
  } as CoordinatorDeps['provider'];
  const preparation = {
    admit: () => {},
    prepareInput: async () => {
      throw new Error('Builder input preparation is not used by this test');
    },
    retireScm: () => 'ok' as const,
    confirmArtifact: () => 'ready' as const,
    ...options.preparation,
  } as CoordinatorDeps['preparation'];
  const deps: CoordinatorDeps = {
    networkSecretExcludedUrls: () => [],
    now,
    uuid: () => `00000000-0000-4000-8000-${String(nextUuid++).padStart(12, '0')}`,
    store,
    transaction: database.transactionSync,
    armAlarm: async at => {
      alarms.push(at);
    },
    environment,
    provider,
    preparation,
    runnerCredential: options.runnerCredential ?? (async () => 'synthetic-runner-credential'),
    runnerCredentialMatches: options.runnerCredentialMatches ?? (async () => true),
    runnerUrl: () => 'https://builder.example.com',
    billingInput: () => ({}) as never,
    builderSandboxId: 'sbx-builder',
    unsupportedReason: () => null,
    log:
      options.log ??
      ((message, fields) => {
        logs.push({ message, fields });
      }),
  };
  const coordinator = new EnvironmentBuildCoordinator(ENVIRONMENT_ID, deps);
  return { ...database, store, coordinator, deps, alarms, logs };
}

function environmentBuildDo(harness: Awaited<ReturnType<typeof createHarness>>) {
  const ctx = {
    storage: harness.storage,
    blockConcurrencyWhile: (callback: () => Promise<unknown>) => callback(),
  } as unknown as ConstructorParameters<typeof EnvironmentBuild>[0];
  const instance = new EnvironmentBuild(
    ctx,
    {} as ConstructorParameters<typeof EnvironmentBuild>[1]
  );
  (instance as unknown as { coordinator: EnvironmentBuildCoordinator }).coordinator =
    harness.coordinator;
  return instance;
}

async function captureStructuredLogs<T>(run: () => Promise<T>): Promise<{
  result: T;
  records: Record<string, unknown>[];
}> {
  const records: Record<string, unknown>[] = [];
  const capture = (...args: unknown[]) => {
    const first = args[0];
    if (first && typeof first === 'object') {
      records.push(first as Record<string, unknown>);
      return;
    }
    if (typeof first !== 'string') return;
    try {
      const parsed = JSON.parse(first);
      if (parsed && typeof parsed === 'object') records.push(parsed as Record<string, unknown>);
    } catch {
      // Ignore unrelated non-JSON console output.
    }
  };
  const logSpy = vi.spyOn(console, 'log').mockImplementation(capture);
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(capture);
  try {
    return { result: await run(), records };
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

function seedBuild(
  store: BuildStore,
  overrides: Partial<Parameters<BuildStore['insertBuild']>[0]> = {}
): BuildRow {
  store.insertBuild({
    id: BUILD_ID,
    request_id: REQUEST_ID,
    revision: SCOPE.configurationRevision,
    trigger: 'manual',
    actor_user_id: ACTOR_USER_ID,
    input: JSON.stringify({
      reference: SCOPE,
      repoFullName: 'acme/widgets',
      commands: [],
      plainVars: {},
      target: TARGET,
    }),
    encrypted_secrets: null,
    network_secret_grants: null,
    instance: TARGET.instance,
    runtime_release: null,
    admission: null,
    state: 'preparing',
    allocation_id: ALLOCATION_ID,
    cleanup_attempts: 0,
    log_seq: 0,
    log_bytes: 0,
    log_truncated: false,
    stage_times: '{}',
    created_at: NOW,
    deadline_at: NOW + 30 * 60_000,
    ...overrides,
  });
  const row = store.build(overrides.id ?? BUILD_ID);
  if (row === null) throw new Error('Seeded build was not stored');
  return row;
}

function runnerAuth(overrides: Partial<RunnerAuth> = {}): RunnerAuth {
  return {
    environmentId: ENVIRONMENT_ID,
    buildId: BUILD_ID,
    allocationId: ALLOCATION_ID,
    credential: 'synthetic-runner-credential',
    ...overrides,
  };
}

function buildRequest(requestId: string, admission?: 'sandbox_v1') {
  return {
    owner: OWNER,
    expectedRevision: SCOPE.configurationRevision,
    requestId,
    trigger: 'manual' as const,
    actorUserId: ACTOR_USER_ID,
    ...(admission === undefined ? {} : { admission }),
  };
}

function acceptedBuildId(result: Awaited<ReturnType<EnvironmentBuildCoordinator['requestBuild']>>) {
  if (result.status !== 'accepted') throw new Error(`Build was not accepted: ${result.status}`);
  return result.buildId;
}

const OK_GIT_SOURCE: BuilderGitSource = {
  ok: true,
  git: { url: 'https://github.com/acme/widgets.git' },
};

function v2Fixture(
  memberCount: number,
  platform: EnvironmentReferenceRepository['identity']['platform'] = 'github'
) {
  const repositories: EnvironmentReferenceRepository[] = Array.from(
    { length: memberCount },
    (_, index): EnvironmentReferenceRepository => {
      const repoFullName = `acme/repo-${index}`;
      const identity: EnvironmentReferenceRepository['identity'] =
        platform === 'github'
          ? { platform, repoFullName }
          : platform === 'gitlab'
            ? { platform, cloneUrl: `https://gitlab.com/${repoFullName}.git` }
            : {
                platform,
                workspaceUuid: `workspace-${index}`,
                repositoryUuid: `repository-${index}`,
              };
      return {
        identity,
        repoFullName,
        leaf: `repo-${index}`,
      };
    }
  );
  const reference = {
    environmentId: ENVIRONMENT_ID,
    owner: OWNER,
    configurationRevision: SCOPE.configurationRevision,
    repositories,
  } satisfies EnvironmentScope;
  const input: ProfileBuildInput = {
    reference,
    repositories,
    commands: [],
    plainVars: {},
    encryptedSecrets: {},
    sandboxAllocation: null,
  };
  const record = buildInputRecordOf(input, TARGET);
  return { repositories, reference, input, record };
}

function authorizeMembers(
  coordinator: EnvironmentBuildCoordinator,
  input: BuildInputRecord,
  actorUserId = ACTOR_USER_ID
): Promise<'ok' | 'unavailable' | 'unauthorized'> {
  return (
    coordinator as unknown as {
      authorizeBuildMembers(
        input: BuildInputRecord,
        actorUserId: string
      ): Promise<'ok' | 'unavailable' | 'unauthorized'>;
    }
  ).authorizeBuildMembers(input, actorUserId);
}

describe('runner callbacks after asynchronous credential verification', () => {
  it('reads a build snapshot taken after the credential check completes', async () => {
    const credential = deferred<boolean>();
    const harness = await createHarness({
      runnerCredentialMatches: () => credential.promise,
    });
    seedBuild(harness.store);

    const pending = harness.coordinator.authorizeRunner(runnerAuth(), ['preparing', 'stopping']);
    harness.store.transition(BUILD_ID, ['preparing'], {
      state: 'stopping',
      outcome: 'canceled',
    });
    credential.resolve(true);

    const authorized = await pending;
    if ('refused' in authorized) throw new Error('Expected an authorized build');
    expect(authorized).toMatchObject({ id: BUILD_ID, state: 'stopping' });
  });

  it('returns gone when the build becomes terminal during credential verification', async () => {
    const credential = deferred<boolean>();
    const harness = await createHarness({
      runnerCredentialMatches: () => credential.promise,
    });
    seedBuild(harness.store);

    const pending = harness.coordinator.authorizeRunner(runnerAuth(), ['preparing']);
    harness.store.transition(BUILD_ID, ['preparing'], {
      state: 'failed',
      outcome: 'failed',
      finished_at: NOW,
    });
    credential.resolve(true);

    await expect(pending).resolves.toEqual({ refused: 'gone' });
  });

  it('writes concurrent event batches with contiguous log keys in a seeded order', async () => {
    const gate = credentialGate();
    const harness = await createHarness({ runnerCredentialMatches: gate.matches });
    seedBuild(harness.store);
    const batches: EnvironmentBuildEvents[] = [
      { sequence: 1, step: 'clone', logs: ['line-1'] },
      { sequence: 2, step: 'clone', logs: ['line-2a', 'line-2b'] },
      { sequence: 3, step: 'setup', logs: ['line-3'] },
      { sequence: 4, step: 'setup', logs: ['line-4'] },
    ];
    const pending = batches.map(events => harness.coordinator.runnerEvents(runnerAuth(), events));
    await waitFor(() => gate.waiters.length === batches.length);
    const settled = pending.map(promise =>
      promise.then(
        result => ({ ok: true as const, result }),
        error => ({ ok: false as const, error })
      )
    );

    // This seed resolves the batches in ascending sequence order, so every live
    // batch is persisted and none are dropped as stale.
    const completionOrder = seededShuffle(
      batches.map((_, position) => position),
      80
    );
    expect(completionOrder).toEqual([0, 1, 2, 3]);
    for (const index of completionOrder) {
      gate.resolve(index);
    }

    const results = await Promise.all(settled);
    expect(results).toEqual(batches.map(() => ({ ok: true, result: { action: 'continue' } })));
    const build = harness.store.build(BUILD_ID);
    expect(build).toMatchObject({ last_event_sequence: 4, log_seq: 5 });
    const lines = harness.store.readLogs(BUILD_ID, 0, 100);
    expect(lines).toEqual([
      { seq: 1, text: 'line-1' },
      { seq: 2, text: 'line-2a' },
      { seq: 3, text: 'line-2b' },
      { seq: 4, text: 'line-3' },
      { seq: 5, text: 'line-4' },
    ]);

    gate.open();
    const linesBeforeStale = lines.length;
    await expect(
      harness.coordinator.runnerEvents(runnerAuth(), { sequence: 1, logs: ['stale-line'] })
    ).resolves.toEqual({ action: 'continue' });
    expect(harness.store.build(BUILD_ID)?.last_event_sequence).toBe(4);
    expect(harness.store.readLogs(BUILD_ID, 0, 100)).toHaveLength(linesBeforeStale);
  });

  it('returns cancel without writing logs when the build starts stopping during verification', async () => {
    const gate = credentialGate();
    const harness = await createHarness({ runnerCredentialMatches: gate.matches });
    seedBuild(harness.store);

    const pending = harness.coordinator.runnerEvents(runnerAuth(), {
      sequence: 1,
      step: 'clone',
      logs: ['should-not-be-stored'],
    });
    await waitFor(() => gate.waiters.length === 1);
    await expect(harness.coordinator.cancel(BUILD_ID)).resolves.toEqual({ status: 'canceling' });
    gate.resolve(0);

    await expect(pending).resolves.toEqual({ action: 'cancel' });
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'stopping',
      last_event_sequence: null,
      last_heartbeat_at: null,
      log_seq: 0,
    });
    expect(harness.store.readLogs(BUILD_ID, 0, 10)).toEqual([]);
  });

  it('returns gone without writing logs when the build finishes during verification', async () => {
    const gate = credentialGate();
    const harness = await createHarness({ runnerCredentialMatches: gate.matches });
    seedBuild(harness.store);

    const pending = harness.coordinator.runnerEvents(runnerAuth(), {
      sequence: 1,
      logs: ['too-late'],
    });
    await waitFor(() => gate.waiters.length === 1);
    harness.store.transition(BUILD_ID, ['preparing'], {
      state: 'failed',
      outcome: 'failed',
      finished_at: NOW,
    });
    gate.resolve(0);

    await expect(pending).resolves.toEqual({ refused: 'gone' });
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'failed',
      last_event_sequence: null,
      last_heartbeat_at: null,
      log_seq: 0,
    });
    expect(harness.store.readLogs(BUILD_ID, 0, 10)).toEqual([]);
  });
});

describe('environment build status target caching', () => {
  it('opts into connection caching only while a build is active', async () => {
    const inputs: Parameters<CoordinatorEnvironment['buildTarget']>[0][] = [];
    const harness = await createHarness({
      environment: {
        buildTarget: async input => {
          inputs.push(input);
          return TARGET_RESOLUTION;
        },
      },
    });

    await harness.coordinator.status(SCOPE.configurationRevision, OWNER);
    expect(inputs[inputs.length - 1]?.cacheConnection).toBe(false);

    seedBuild(harness.store);
    await harness.coordinator.status(SCOPE.configurationRevision, OWNER);
    expect(inputs[inputs.length - 1]?.cacheConnection).toBe(true);
  });

  it('reads the active build after target resolution for the returned status', async () => {
    const targetGate = deferred<BuildTargetResolution>();
    let targetStarted = false;
    const harness = await createHarness({
      environment: {
        buildTarget: async () => {
          targetStarted = true;
          return targetGate.promise;
        },
      },
    });
    seedBuild(harness.store);

    const pending = harness.coordinator.status(SCOPE.configurationRevision, OWNER);
    await waitFor(() => targetStarted);
    harness.store.transition(BUILD_ID, ['preparing'], {
      state: 'failed',
      outcome: 'failed',
      finished_at: NOW,
    });
    targetGate.resolve(TARGET_RESOLUTION);

    await expect(pending).resolves.toMatchObject({ activeBuild: null });
  });
});

describe('admission transaction re-checks', () => {
  it('rejects a manual build when the environment is deleted while admission is in flight', async () => {
    const runtime = deferred<string | null>();
    let runtimeRequested = false;
    let exists = true;
    const harness = await createHarness({
      environment: { exists: async () => exists },
      provider: {
        runtimeReleaseId: async () => {
          runtimeRequested = true;
          return runtime.promise;
        },
      },
    });

    const pending = harness.coordinator.requestBuild(buildRequest(REQUEST_ID));
    await waitFor(() => runtimeRequested);
    exists = false;
    await harness.coordinator.environmentDeleted();
    runtime.resolve(null);

    await expect(pending).resolves.toEqual({ status: 'rejected', reason: 'not_found' });
    expect(harness.store.buildByRequest(REQUEST_ID)).toBeNull();
    expect(harness.store.activeBuild()).toBeNull();
    expect(harness.alarms).toHaveLength(0);
  });

  it('skips automatic admission when the environment is deleted while resolution is in flight', async () => {
    const runtime = deferred<string | null>();
    let runtimeRequested = false;
    let exists = true;
    const harness = await createHarness({
      environment: { exists: async () => exists },
      provider: {
        runtimeReleaseId: async () => {
          runtimeRequested = true;
          return runtime.promise;
        },
        snapshotBase: async () => ({
          provider: 'cloudflare-containers' as const,
          baseImage: null,
          compareBase: () => 'previous' as const,
        }),
      },
    });
    harness.store.publish({
      buildId: BUILD_ID,
      environmentId: ENVIRONMENT_ID,
      owner: OWNER,
      revision: SCOPE.configurationRevision,
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
      sourceCommit: 'a'.repeat(40),
      sourceBranch: 'main',
      provider: 'cloudflare-containers',
      baseImage: 'registry.example/app:1',
      runtimeAbi: RUNTIME_BASE_ABI,
      runtimeRelease: null,
      builderInstance: TARGET.instance,
      snapshotId: 'snap-1',
      capturedAt: NOW,
      publishedAt: NOW,
      setupDurationMs: 1_000,
    });

    const pending = harness.coordinator.resolveSnapshot({
      reference: SCOPE,
      actorUserId: ACTOR_USER_ID,
      provider: 'cloudflare-containers',
    });
    await waitFor(() => runtimeRequested);
    exists = false;
    await harness.coordinator.environmentDeleted();
    runtime.resolve(null);

    await expect(pending).resolves.toMatchObject({
      snapshot: null,
      reason: 'deleted',
      admission: { status: 'skipped', reason: 'environment_deleted' },
    });
    expect(harness.store.activeBuild()).toBeNull();
    expect(harness.store.latestTerminal()).toBeNull();
    // Deletion arms snapshot cleanup for the still-published descriptor; no build was admitted.
    expect(harness.alarms).toHaveLength(1);
  });

  it('resolves a concurrent duplicate request id to its finished build without a unique conflict', async () => {
    const releases: Array<Deferred<string | null>> = [];
    const harness = await createHarness({
      provider: {
        runtimeReleaseId: () => {
          const release = deferred<string | null>();
          releases.push(release);
          return release.promise;
        },
      },
    });

    const first = harness.coordinator.requestBuild(buildRequest(REQUEST_ID));
    const second = harness.coordinator.requestBuild(buildRequest(REQUEST_ID));
    await waitFor(() => releases.length === 2);
    releases[0]!.resolve(null);
    const firstResult = await first;
    const buildId = acceptedBuildId(firstResult);
    await expect(harness.coordinator.cancel(buildId)).resolves.toEqual({ status: 'canceled' });
    expect(harness.store.activeBuild()).toBeNull();
    expect(harness.store.buildByRequest(REQUEST_ID)?.state).toBe('canceled');

    releases[1]!.resolve(null);
    await expect(second).resolves.toEqual({
      status: 'accepted',
      buildId,
      created: false,
    });
    expect(harness.store.latestTerminal()?.id).toBe(buildId);
  });

  it('resolves a coalesced request receipt after the first build has finished', async () => {
    const heldRelease = deferred<string | null>();
    let runtimeCalls = 0;
    const harness = await createHarness({
      provider: {
        runtimeReleaseId: () => {
          runtimeCalls += 1;
          return runtimeCalls === 1 ? heldRelease.promise : Promise.resolve(null);
        },
      },
    });

    const inFlight = harness.coordinator.requestBuild(buildRequest(REQUEST_ID_TWO, 'sandbox_v1'));
    await waitFor(() => runtimeCalls === 1);
    const firstResult = await harness.coordinator.requestBuild(
      buildRequest(REQUEST_ID, 'sandbox_v1')
    );
    const firstBuildId = acceptedBuildId(firstResult);
    const coalesced = await harness.coordinator.requestBuild(
      buildRequest(REQUEST_ID_TWO, 'sandbox_v1')
    );
    expect(coalesced).toEqual({
      status: 'accepted',
      buildId: firstBuildId,
      created: false,
    });
    expect(harness.store.requestReceipt(REQUEST_ID_TWO)?.build_id).toBe(firstBuildId);
    await expect(harness.coordinator.cancel(firstBuildId)).resolves.toEqual({
      status: 'canceled',
    });
    expect(harness.store.activeBuild()).toBeNull();

    heldRelease.resolve(null);
    await expect(inFlight).resolves.toEqual({
      status: 'accepted',
      buildId: firstBuildId,
      created: false,
    });
    expect(harness.store.buildByRequest(REQUEST_ID_TWO)).toBeNull();
    expect(harness.store.latestTerminal()?.id).toBe(firstBuildId);
  });

  it('returns cleanup_pending when the active build begins stopping before admission commits', async () => {
    const releases: Array<Deferred<string | null>> = [];
    const harness = await createHarness({
      provider: {
        runtimeReleaseId: () => {
          const release = deferred<string | null>();
          releases.push(release);
          return release.promise;
        },
      },
    });

    const inFlight = harness.coordinator.requestBuild(buildRequest(REQUEST_ID_TWO));
    await waitFor(() => releases.length === 1);
    const first = harness.coordinator.requestBuild(buildRequest(REQUEST_ID));
    await waitFor(() => releases.length === 2);
    releases[1]!.resolve(null);
    const firstBuildId = acceptedBuildId(await first);
    expect(
      harness.store.transition(firstBuildId, ['queued'], {
        state: 'preparing',
        allocation_id: ALLOCATION_ID,
      })
    ).not.toBeNull();
    await expect(harness.coordinator.cancel(firstBuildId)).resolves.toEqual({
      status: 'canceling',
    });

    // The conflict must re-arm stopping cleanup even when the earlier alarm was lost.
    harness.alarms.length = 0;
    releases[0]!.resolve(null);
    await expect(inFlight).resolves.toEqual({
      status: 'conflict',
      reason: 'cleanup_pending',
      buildId: firstBuildId,
    });
    expect(harness.alarms).toEqual([NOW]);
    expect(harness.store.activeBuild()?.state).toBe('stopping');
    expect(harness.store.activeBuild()?.id).toBe(firstBuildId);
    expect(harness.store.buildByRequest(REQUEST_ID_TWO)).toBeNull();
    expect(harness.store.latestTerminal()).toBeNull();
  });

  it('returns build_in_progress when another revision became active before admission commits', async () => {
    const runtime = deferred<string | null>();
    let runtimeRequested = false;
    const harness = await createHarness({
      provider: {
        runtimeReleaseId: async () => {
          runtimeRequested = true;
          return runtime.promise;
        },
      },
    });

    const pending = harness.coordinator.requestBuild(buildRequest(REQUEST_ID_TWO));
    await waitFor(() => runtimeRequested);
    seedBuild(harness.store, {
      id: OTHER_BUILD_ID,
      request_id: REQUEST_ID,
      revision: 2,
      state: 'queued',
      allocation_id: null,
    });
    // The active build's queued wakeup was lost before the raced request arrived.
    harness.alarms.length = 0;
    runtime.resolve(null);

    await expect(pending).resolves.toEqual({
      status: 'conflict',
      reason: 'build_in_progress',
      buildId: OTHER_BUILD_ID,
    });
    expect(harness.alarms).toEqual([NOW + PREPARING_TICK_MS]);
    expect(harness.store.activeBuild()?.id).toBe(OTHER_BUILD_ID);
    expect(harness.store.buildByRequest(REQUEST_ID_TWO)).toBeNull();
  });

  it('returns revision_superseded instead of backoff for a superseded revision after a scope change', async () => {
    const scopeV2: EnvironmentScope = {
      ...SCOPE,
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'acme/gadgets' },
    };
    const harness = await createHarness({
      environment: {
        reference: async () => scopeV2,
        buildInput: async () => ({
          ...BUILD_INPUT,
          reference: scopeV2,
          repoFullName: 'acme/gadgets',
        }),
      },
    });
    harness.store.recordAutoFailure(1, NOW);
    harness.store.publish({
      buildId: OTHER_BUILD_ID,
      environmentId: ENVIRONMENT_ID,
      owner: OWNER,
      revision: 2,
      provider: 'cloudflare-containers',
      baseImage: 'registry.example/app:1',
      runtimeAbi: RUNTIME_BASE_ABI,
      runtimeRelease: 'release-1',
      builderInstance: 'standard-3',
      snapshotId: 'snap-v2',
      capturedAt: NOW,
      publishedAt: NOW,
      setupDurationMs: 1_000,
      repository: scopeV2.repository,
      sourceCommit: 'a'.repeat(40),
      sourceBranch: 'main',
    });

    const resolution = await harness.coordinator.resolveSnapshot({
      reference: SCOPE,
      actorUserId: ACTOR_USER_ID,
      provider: 'cloudflare-containers',
    });
    expect(resolution).toMatchObject({
      snapshot: null,
      reason: 'scope_mismatch',
      admission: { status: 'skipped', reason: 'revision_superseded' },
    });
    expect(
      environmentSnapshotDecision(
        { reference: SCOPE, actorUserId: ACTOR_USER_ID, buildCommands: 1 },
        { kind: 'resolved', resolution }
      )
    ).toMatchObject({
      kind: 'blocked',
      block: {
        reason: 'environment_snapshot_unavailable',
        detail: 'This session cannot use the environment snapshot. Start a new session.',
      },
    });
  });

  it('reports building for a current session waiting on an older active build after a scope change', async () => {
    const scopeV2: EnvironmentScope = {
      ...SCOPE,
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'acme/gadgets' },
    };
    const harness = await createHarness({
      environment: {
        reference: async () => scopeV2,
        buildInput: async () => ({
          ...BUILD_INPUT,
          reference: scopeV2,
          repoFullName: 'acme/gadgets',
        }),
      },
    });
    harness.store.publish({
      buildId: BUILD_ID,
      environmentId: ENVIRONMENT_ID,
      owner: OWNER,
      revision: 1,
      provider: 'cloudflare-containers',
      baseImage: 'registry.example/app:1',
      runtimeAbi: RUNTIME_BASE_ABI,
      runtimeRelease: 'release-1',
      builderInstance: 'standard-3',
      snapshotId: 'snap-v1',
      capturedAt: NOW,
      publishedAt: NOW,
      setupDurationMs: 1_000,
      repository: SCOPE.repository,
      sourceCommit: 'a'.repeat(40),
      sourceBranch: 'main',
    });
    seedBuild(harness.store, {
      id: OTHER_BUILD_ID,
      request_id: REQUEST_ID,
      revision: 1,
      state: 'capturing',
    });

    const resolution = await harness.coordinator.resolveSnapshot({
      reference: scopeV2,
      actorUserId: ACTOR_USER_ID,
      provider: 'cloudflare-containers',
    });
    expect(resolution).toMatchObject({
      snapshot: null,
      reason: 'scope_mismatch',
      admission: { status: 'skipped', reason: 'build_in_progress' },
    });
    expect(
      environmentSnapshotDecision(
        { reference: scopeV2, actorUserId: ACTOR_USER_ID, buildCommands: 1 },
        { kind: 'resolved', resolution }
      )
    ).toEqual({
      kind: 'blocked',
      block: {
        reason: 'environment_building',
        detail: 'Environment is building. Retry when it finishes.',
        environmentId: ENVIRONMENT_ID,
        buildId: OTHER_BUILD_ID,
      },
    });
  });

  it.each(['preparing', 'stopping'] as const)(
    'returns revision_superseded for a superseded session while a newer build is %s',
    async state => {
      const scopeV2: EnvironmentScope = {
        ...SCOPE,
        configurationRevision: 2,
        repository: { platform: 'github', repoFullName: 'acme/gadgets' },
      };
      const harness = await createHarness({
        environment: {
          reference: async () => scopeV2,
          buildInput: async () => ({
            ...BUILD_INPUT,
            reference: scopeV2,
            repoFullName: 'acme/gadgets',
          }),
        },
      });
      seedBuild(harness.store, {
        id: OTHER_BUILD_ID,
        request_id: REQUEST_ID,
        revision: 2,
        state,
        input: JSON.stringify({
          reference: scopeV2,
          repoFullName: 'acme/gadgets',
          commands: [],
          plainVars: {},
          target: TARGET,
        }),
      });

      const resolution = await harness.coordinator.resolveSnapshot({
        reference: SCOPE,
        actorUserId: ACTOR_USER_ID,
        provider: 'cloudflare-containers',
      });
      expect(resolution).toMatchObject({
        snapshot: null,
        admission: { status: 'skipped', reason: 'revision_superseded' },
      });
      expect(
        environmentSnapshotDecision(
          { reference: SCOPE, actorUserId: ACTOR_USER_ID, buildCommands: 1 },
          { kind: 'resolved', resolution }
        )
      ).toMatchObject({
        kind: 'blocked',
        block: {
          reason: 'environment_snapshot_unavailable',
          detail: 'This session cannot use the environment snapshot. Start a new session.',
        },
      });
    }
  );

  it('does not return active when the active same-revision build has a different repository scope', async () => {
    const otherScope: EnvironmentScope = {
      ...SCOPE,
      repository: { platform: 'github', repoFullName: 'acme/gadgets' },
    };
    const harness = await createHarness();
    seedBuild(harness.store, {
      id: OTHER_BUILD_ID,
      request_id: REQUEST_ID,
      revision: 1,
      state: 'preparing',
      input: JSON.stringify({
        reference: otherScope,
        repoFullName: 'acme/gadgets',
        commands: [],
        plainVars: {},
        target: TARGET,
      }),
    });

    const resolution = await harness.coordinator.resolveSnapshot({
      reference: SCOPE,
      actorUserId: ACTOR_USER_ID,
      provider: 'cloudflare-containers',
    });
    expect(resolution).toMatchObject({
      snapshot: null,
      admission: { status: 'skipped', reason: 'revision_superseded' },
    });
    expect(
      environmentSnapshotDecision(
        { reference: SCOPE, actorUserId: ACTOR_USER_ID, buildCommands: 1 },
        { kind: 'resolved', resolution }
      )
    ).toMatchObject({
      kind: 'blocked',
      block: {
        reason: 'environment_snapshot_unavailable',
        detail: 'This session cannot use the environment snapshot. Start a new session.',
      },
    });
  });

  it('admits and reports a replacement build when a current session hits scope_mismatch on an older snapshot', async () => {
    const scopeV2: EnvironmentScope = {
      ...SCOPE,
      configurationRevision: 2,
      repository: { platform: 'github', repoFullName: 'acme/gadgets' },
    };
    const harness = await createHarness({
      environment: {
        reference: async () => scopeV2,
        buildInput: async () => ({
          ...BUILD_INPUT,
          reference: scopeV2,
          repoFullName: 'acme/gadgets',
        }),
      },
    });
    harness.store.publish({
      buildId: OTHER_BUILD_ID,
      environmentId: ENVIRONMENT_ID,
      owner: OWNER,
      revision: 1,
      provider: 'cloudflare-containers',
      baseImage: 'registry.example/app:1',
      runtimeAbi: RUNTIME_BASE_ABI,
      runtimeRelease: 'release-1',
      builderInstance: 'standard-3',
      snapshotId: 'snap-v1',
      capturedAt: NOW,
      publishedAt: NOW,
      setupDurationMs: 1_000,
      repository: SCOPE.repository,
      sourceCommit: 'a'.repeat(40),
      sourceBranch: 'main',
    });

    const resolution = await harness.coordinator.resolveSnapshot({
      reference: scopeV2,
      actorUserId: ACTOR_USER_ID,
      provider: 'cloudflare-containers',
    });
    const admittedBuildId = harness.store.activeBuild()?.id;
    expect(admittedBuildId).toBeDefined();
    expect(resolution).toMatchObject({
      snapshot: null,
      reason: 'scope_mismatch',
      admission: { status: 'admitted', buildId: admittedBuildId },
    });
    expect(
      environmentSnapshotDecision(
        { reference: scopeV2, actorUserId: ACTOR_USER_ID, buildCommands: 1 },
        { kind: 'resolved', resolution }
      )
    ).toEqual({
      kind: 'blocked',
      block: {
        reason: 'environment_building',
        detail: 'Environment is building. Retry when it finishes.',
        environmentId: ENVIRONMENT_ID,
        buildId: admittedBuildId,
      },
    });
  });

  it('re-arms the active build wakeup when snapshot resolution needs a replacement build', async () => {
    const harness = await createHarness();
    seedBuild(harness.store, {
      id: BUILD_ID,
      request_id: REQUEST_ID,
      revision: SCOPE.configurationRevision,
      state: 'preparing',
      deadline_at: NOW + 30 * 60_000,
    });

    const resolution = await harness.coordinator.resolveSnapshot({
      reference: SCOPE,
      actorUserId: ACTOR_USER_ID,
      provider: 'cloudflare-containers',
    });

    expect(resolution).toMatchObject({
      snapshot: null,
      reason: 'missing',
      admission: { status: 'active', buildId: BUILD_ID },
    });
    expect(harness.store.activeBuild()?.id).toBe(BUILD_ID);
    expect(harness.alarms).toEqual([NOW + PREPARING_TICK_MS]);
  });
});

describe('runner trace propagation through the Durable Object', () => {
  it('correlates a lease renewal failure with the inbound trace id and isolates untraced calls', async () => {
    const providerError = new Error('synthetic provider response detail');
    providerError.name = 'ProviderLeaseRejected';
    let now = RENEWAL_NOW;
    const harness = await createHarness({
      now: () => now,
      log: logEnvironmentBuildCoordinator,
      boundProvider: {
        renewLease: async () => {
          throw providerError;
        },
      },
    });
    seedBuild(harness.store, { launched_at: RENEWAL_NOW, last_heartbeat_at: RENEWAL_NOW });
    const instance = environmentBuildDo(harness);
    const auth = runnerAuth();
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const traceId = '4'.repeat(32);

    const { records } = await captureStructuredLogs(async () => {
      await instance.runnerEvents(
        auth,
        { sequence: 1, step: 'clone' },
        { traceparent, tracestate: 'congo=t61rcWkgMzE' }
      );
      now = RENEWAL_NOW + 61_000;
      await instance.runnerEvents(auth, { sequence: 2, step: 'clone' });
    });

    const failures = records.filter(
      record => record.message === 'Environment build lease renewal failed'
    );
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatchObject({
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
      allocationId: ALLOCATION_ID,
      phase: 'runner_events',
      error: 'ProviderLeaseRejected',
      traceId,
    });
    expect(failures[1]).toMatchObject({
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
      allocationId: ALLOCATION_ID,
      phase: 'runner_events',
      error: 'ProviderLeaseRejected',
    });
    expect(failures[1]).not.toHaveProperty('traceId');
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(providerError.message);
    expect(serialized).not.toContain(auth.credential);
    expect(serialized).not.toContain('congo=t61rcWkgMzE');
    expect(serialized).not.toContain(traceparent);
  });

  it('keeps concurrent traced invocations isolated and drops invalid DO carriers', async () => {
    const providerError = new Error('synthetic provider response detail');
    providerError.name = 'ProviderLeaseRejected';
    const makeHarness = async () => {
      const harness = await createHarness({
        now: () => RENEWAL_NOW,
        log: logEnvironmentBuildCoordinator,
        boundProvider: {
          renewLease: async () => {
            throw providerError;
          },
        },
      });
      seedBuild(harness.store, { launched_at: RENEWAL_NOW, last_heartbeat_at: RENEWAL_NOW });
      return harness;
    };
    const first = await makeHarness();
    const second = await makeHarness();
    const invalid = await makeHarness();
    const firstInstance = environmentBuildDo(first);
    const secondInstance = environmentBuildDo(second);
    const invalidInstance = environmentBuildDo(invalid);
    const auth = runnerAuth();
    const firstTraceId = '6'.repeat(32);
    const secondTraceId = '7'.repeat(32);
    const firstTraceparent = `00-${firstTraceId}-${'8'.repeat(16)}-01`;
    const secondTraceparent = `00-${secondTraceId}-${'9'.repeat(16)}-01`;

    const { records } = await captureStructuredLogs(async () => {
      await Promise.all([
        firstInstance.runnerEvents(
          auth,
          { sequence: 1, step: 'clone' },
          { traceparent: firstTraceparent }
        ),
        secondInstance.runnerEvents(
          auth,
          { sequence: 1, step: 'clone' },
          { traceparent: secondTraceparent }
        ),
        invalidInstance.runnerEvents(
          auth,
          { sequence: 1, step: 'clone' },
          { traceparent: `ff-${'6'.repeat(32)}-${'8'.repeat(16)}-01`, tracestate: 'vendor=value' }
        ),
      ]);
    });

    const failures = records.filter(
      record => record.message === 'Environment build lease renewal failed'
    );
    expect(failures).toHaveLength(3);
    expect(new Set(failures.map(failure => failure.traceId))).toEqual(
      new Set([firstTraceId, secondTraceId, undefined])
    );
    expect(JSON.stringify(records)).not.toContain('vendor=value');
  });
});

describe('lease renewal failure reporting', () => {
  it('reports a rejected lease renewal during runner events and continues the callback', async () => {
    const providerError = new Error('synthetic provider response detail');
    providerError.name = 'ProviderLeaseRejected';
    let renewals = 0;
    const harness = await createHarness({
      now: () => RENEWAL_NOW,
      boundProvider: {
        renewLease: async () => {
          renewals += 1;
          throw providerError;
        },
      },
    });
    seedBuild(harness.store, {
      launched_at: RENEWAL_NOW,
      last_heartbeat_at: RENEWAL_NOW,
    });

    await expect(
      harness.coordinator.runnerEvents(runnerAuth(), { sequence: 1, step: 'clone' })
    ).resolves.toEqual({ action: 'continue' });
    expect(renewals).toBe(1);
    expect(harness.store.build(BUILD_ID)?.last_event_sequence).toBe(1);
    const failures = harness.logs.filter(
      entry => entry.message === 'Environment build lease renewal failed'
    );
    expect(failures).toEqual([
      {
        message: 'Environment build lease renewal failed',
        fields: {
          environmentId: ENVIRONMENT_ID,
          buildId: BUILD_ID,
          allocationId: ALLOCATION_ID,
          phase: 'runner_events',
          error: 'ProviderLeaseRejected',
        },
      },
    ]);
    expect(JSON.stringify(harness.logs)).not.toContain(providerError.message);
  });

  it('reports a non-Error lease renewal rejection during preparing alarm and keeps scheduling', async () => {
    const rawRejection = 'synthetic raw provider rejection';
    let renewals = 0;
    const harness = await createHarness({
      now: () => RENEWAL_NOW,
      boundProvider: {
        renewLease: async () => {
          renewals += 1;
          throw rawRejection;
        },
      },
    });
    seedBuild(harness.store, {
      state: 'preparing',
      runtime_release: 'release-1',
      launched_at: RENEWAL_NOW,
      last_heartbeat_at: RENEWAL_NOW,
    });

    await harness.coordinator.alarm();
    expect(renewals).toBe(1);
    expect(harness.store.build(BUILD_ID)?.state).toBe('preparing');
    expect(harness.alarms).toEqual([RENEWAL_NOW + 30_000]);
    const failures = harness.logs.filter(
      entry => entry.message === 'Environment build lease renewal failed'
    );
    expect(failures).toEqual([
      {
        message: 'Environment build lease renewal failed',
        fields: {
          environmentId: ENVIRONMENT_ID,
          buildId: BUILD_ID,
          allocationId: ALLOCATION_ID,
          phase: 'preparing',
          error: 'unknown',
        },
      },
    ]);
    expect(JSON.stringify(harness.logs)).not.toContain(rawRejection);
  });

  it('reports a rejected lease renewal during capture and still calls capture', async () => {
    const providerError = new Error('synthetic raw capture provider failure');
    providerError.name = 'ProviderLeaseRejected';
    let renewals = 0;
    let capturedId: string | null = null;
    const harness = await createHarness({
      now: () => RENEWAL_NOW,
      boundProvider: {
        renewLease: async () => {
          renewals += 1;
          throw providerError;
        },
        capture: async captureId => {
          capturedId = captureId;
          return { status: 'in_progress' };
        },
      },
    });
    seedBuild(harness.store, {
      state: 'capturing',
      runtime_release: 'release-1',
      capture_id: 'capture-one',
      launched_at: RENEWAL_NOW,
      last_heartbeat_at: RENEWAL_NOW,
    });

    await harness.coordinator.alarm();
    expect(renewals).toBe(1);
    expect(capturedId).toBe('capture-one');
    expect(harness.store.build(BUILD_ID)?.state).toBe('capturing');
    expect(harness.alarms).toEqual([RENEWAL_NOW + 15_000]);
    const failures = harness.logs.filter(
      entry => entry.message === 'Environment build lease renewal failed'
    );
    expect(failures).toEqual([
      {
        message: 'Environment build lease renewal failed',
        fields: {
          environmentId: ENVIRONMENT_ID,
          buildId: BUILD_ID,
          allocationId: ALLOCATION_ID,
          phase: 'capturing',
          error: 'ProviderLeaseRejected',
        },
      },
    ]);
    expect(JSON.stringify(harness.logs)).not.toContain(providerError.message);
  });

  it('does not report failure records when renewals succeed in each phase', async () => {
    for (const phase of ['runner_events', 'preparing', 'capturing'] as const) {
      let renewals = 0;
      let captures = 0;
      const harness = await createHarness({
        now: () => RENEWAL_NOW,
        boundProvider: {
          renewLease: async () => {
            renewals += 1;
          },
          capture: async () => {
            captures += 1;
            return { status: 'in_progress' };
          },
        },
      });
      if (phase === 'runner_events') {
        seedBuild(harness.store, {
          launched_at: RENEWAL_NOW,
          last_heartbeat_at: RENEWAL_NOW,
        });
        await harness.coordinator.runnerEvents(runnerAuth(), { sequence: 1, step: 'clone' });
      } else if (phase === 'preparing') {
        seedBuild(harness.store, {
          runtime_release: 'release-1',
          launched_at: RENEWAL_NOW,
          last_heartbeat_at: RENEWAL_NOW,
        });
        await harness.coordinator.alarm();
      } else {
        seedBuild(harness.store, {
          state: 'capturing',
          runtime_release: 'release-1',
          capture_id: 'capture-one',
          launched_at: RENEWAL_NOW,
          last_heartbeat_at: RENEWAL_NOW,
        });
        await harness.coordinator.alarm();
      }
      expect(renewals).toBe(1);
      expect(captures).toBe(phase === 'capturing' ? 1 : 0);
      expect(
        harness.logs.some(entry => entry.message === 'Environment build lease renewal failed')
      ).toBe(false);
    }
  });
});

describe('bounded member authorization', () => {
  it('starts at most eight lookups concurrently and runs a partial final batch', async () => {
    const { record, repositories } = v2Fixture(10);
    const calls: Array<{
      member: EnvironmentReferenceRepository;
      pending: Deferred<BuilderGitSource>;
    }> = [];
    const harness = await createHarness({
      environment: {
        gitSource: async ({ member }) => {
          const pending = deferred<BuilderGitSource>();
          calls.push({ member, pending });
          return pending.promise;
        },
      },
    });

    let settled = false;
    const result = authorizeMembers(harness.coordinator, record).finally(() => {
      settled = true;
    });
    await waitFor(() => calls.length === 8);
    await Promise.resolve();
    expect(calls.map(call => call.member.repoFullName)).toEqual(
      repositories.slice(0, 8).map(repository => repository.repoFullName)
    );
    expect(settled).toBe(false);

    for (const call of [...calls].reverse()) call.pending.resolve(OK_GIT_SOURCE);
    await waitFor(() => calls.length === 10);
    expect(calls.slice(8).map(call => call.member.repoFullName)).toEqual(
      repositories.slice(8).map(repository => repository.repoFullName)
    );

    for (const call of calls.slice(8)) call.pending.resolve(OK_GIT_SOURCE);
    await expect(result).resolves.toBe('ok');
  });

  it('returns the first failure in member order without waiting for later lookups', async () => {
    const { record } = v2Fixture(4);
    const calls: Array<{
      pending: Deferred<BuilderGitSource>;
    }> = [];
    const harness = await createHarness({
      environment: {
        gitSource: async () => {
          const pending = deferred<BuilderGitSource>();
          calls.push({ pending });
          return pending.promise;
        },
      },
    });

    let outcome: unknown;
    const result = authorizeMembers(harness.coordinator, record).then(
      value => {
        outcome = { resolved: value };
      },
      error => {
        outcome = { rejected: error };
      }
    );
    await waitFor(() => calls.length === 4);
    calls[2]!.pending.resolve({ ok: false, reason: 'repository_unauthorized' });
    calls[1]!.pending.resolve({ ok: false, reason: 'unavailable' });
    await Promise.resolve();
    expect(outcome).toBeUndefined();
    calls[0]!.pending.resolve(OK_GIT_SOURCE);
    await waitFor(() => outcome !== undefined);
    expect(outcome).toEqual({ resolved: 'unavailable' });
    expect(calls).toHaveLength(4);

    calls[3]!.pending.resolve(OK_GIT_SOURCE);
    await result;
  });

  it('rejects with a thrown lookup error at its ordered position', async () => {
    const { record } = v2Fixture(3);
    const calls: Array<{ pending: Deferred<BuilderGitSource> }> = [];
    const harness = await createHarness({
      environment: {
        gitSource: async () => {
          const pending = deferred<BuilderGitSource>();
          calls.push({ pending });
          return pending.promise;
        },
      },
    });
    const failure = new Error('synthetic member authorization failure');
    let outcome: unknown;
    const result = authorizeMembers(harness.coordinator, record).then(
      value => {
        outcome = { resolved: value };
      },
      error => {
        outcome = { rejected: error };
      }
    );
    await waitFor(() => calls.length === 3);
    calls[1]!.pending.reject(failure);
    calls[0]!.pending.resolve(OK_GIT_SOURCE);
    await waitFor(() => outcome !== undefined);
    expect(outcome).toEqual({ rejected: failure });

    const laterFailure = new Error('synthetic later authorization failure');
    calls[2]!.pending.reject(laterFailure);
    await Promise.resolve();
    await Promise.resolve();
    await result;
  });

  it('does not start the next batch after the current batch fails', async () => {
    const { record } = v2Fixture(10);
    const calls: Array<{ pending: Deferred<BuilderGitSource> }> = [];
    const harness = await createHarness({
      environment: {
        gitSource: async () => {
          const pending = deferred<BuilderGitSource>();
          calls.push({ pending });
          return pending.promise;
        },
      },
    });
    let settled = false;
    const result = authorizeMembers(harness.coordinator, record).finally(() => {
      settled = true;
    });
    await waitFor(() => calls.length === 8);
    calls[0]!.pending.resolve({ ok: false, reason: 'repository_unauthorized' });
    await waitFor(() => settled);
    await expect(result).resolves.toBe('unauthorized');

    calls[1]!.pending.reject(new Error('synthetic later authorization failure'));
    for (const call of calls.slice(2)) call.pending.resolve(OK_GIT_SOURCE);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(8);
  });

  it.each(['gitlab', 'bitbucket'] as const)(
    'retries %s lease contention once after its batch settles',
    async platform => {
      const { record, repositories } = v2Fixture(2, platform);
      const calls: string[] = [];
      const sibling = deferred<BuilderGitSource>();
      const harness = await createHarness({
        environment: {
          gitSource: async ({ member }) => {
            calls.push(member.repoFullName);
            if (member.repoFullName === repositories[0]!.repoFullName) {
              const attempts = calls.filter(name => name === repositories[0]!.repoFullName).length;
              return attempts === 1 ? { ok: false, reason: 'unavailable' } : OK_GIT_SOURCE;
            }
            return sibling.promise;
          },
        },
      });

      let settled = false;
      const result = authorizeMembers(harness.coordinator, record).finally(() => {
        settled = true;
      });
      await waitFor(() => calls.length === 2);
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(calls).toEqual([repositories[0]!.repoFullName, repositories[1]!.repoFullName]);

      sibling.resolve(OK_GIT_SOURCE);
      await expect(result).resolves.toBe('ok');
      expect(calls).toEqual([
        repositories[0]!.repoFullName,
        repositories[1]!.repoFullName,
        repositories[0]!.repoFullName,
      ]);
    }
  );

  it('returns unavailable when a GitLab retry is still unavailable', async () => {
    const { record, repositories } = v2Fixture(2, 'gitlab');
    const calls: string[] = [];
    const harness = await createHarness({
      environment: {
        gitSource: async ({ member }) => {
          calls.push(member.repoFullName);
          return { ok: false, reason: 'unavailable' };
        },
      },
    });

    await expect(authorizeMembers(harness.coordinator, record)).resolves.toBe('unavailable');
    expect(calls).toEqual([
      repositories[0]!.repoFullName,
      repositories[1]!.repoFullName,
      repositories[0]!.repoFullName,
    ]);
  });

  it('does not retry a GitLab lookup without a same-platform sibling', async () => {
    const { record, repositories } = v2Fixture(2, 'gitlab');
    record.reference.repositories![1] = {
      identity: { platform: 'github', repoFullName: repositories[1]!.repoFullName },
      repoFullName: repositories[1]!.repoFullName,
      leaf: repositories[1]!.leaf,
    };
    const calls: string[] = [];
    const harness = await createHarness({
      environment: {
        gitSource: async ({ member }) => {
          calls.push(member.repoFullName);
          return { ok: false, reason: 'unavailable' };
        },
      },
    });

    await expect(authorizeMembers(harness.coordinator, record)).resolves.toBe('unavailable');
    expect(calls).toEqual([repositories[0]!.repoFullName, repositories[1]!.repoFullName]);
  });
});

describe('crash-safe admission alarms', () => {
  it('aborts admission without committing a build when the alarm write fails, then retries once', async () => {
    const harness = await createHarness();
    let failures = 1;
    harness.deps.armAlarm = async at => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('injected alarm write failure');
      }
      harness.alarms.push(at);
    };

    await expect(harness.coordinator.requestBuild(buildRequest(REQUEST_ID))).rejects.toThrow(
      'injected alarm write failure'
    );
    expect(harness.store.activeBuild()).toBeNull();
    expect(harness.store.buildByRequest(REQUEST_ID)).toBeNull();
    expect(harness.store.requestReceipt(REQUEST_ID)).toBeNull();
    expect(harness.alarms).toEqual([]);

    const retry = await harness.coordinator.requestBuild(buildRequest(REQUEST_ID));
    expect(retry).toMatchObject({ status: 'accepted', created: true });
    expect(harness.store.activeBuild()?.id).toBe(acceptedBuildId(retry));
    expect(harness.alarms).toEqual([NOW, NOW + PREPARING_TICK_MS]);
  });

  it('re-arms a future wakeup when the admission alarm is consumed concurrently before commit', async () => {
    const harness = await createHarness();
    let alarm: number | null = null;
    let consumed = false;
    harness.deps.armAlarm = async at => {
      if (at === NOW && !consumed) {
        consumed = true;
        alarm = NOW;
        // The immediate alarm fires before the queued row commits, so its pass arms nothing.
        await harness.coordinator.alarm();
        alarm = null;
        return;
      }
      if (alarm === null || at < alarm) alarm = at;
    };

    const result = await harness.coordinator.requestBuild(buildRequest(REQUEST_ID));
    expect(result).toMatchObject({ status: 'accepted', created: true });
    expect(consumed).toBe(true);
    expect(harness.store.activeBuild()?.state).toBe('queued');
    expect(alarm).toBe(NOW + PREPARING_TICK_MS);
  });

  it('arms the wakeup before the admission transaction commits', async () => {
    const harness = await createHarness();
    let activeBuildAtArm: BuildRow | null | 'not-called' = 'not-called';
    const recordAlarm = harness.deps.armAlarm;
    harness.deps.armAlarm = async at => {
      activeBuildAtArm = harness.store.activeBuild();
      await recordAlarm(at);
    };
    const commit = harness.deps.transaction;
    let crashed = false;
    harness.deps.transaction = write => {
      const result = commit(write);
      if (!crashed && harness.store.buildByRequest(REQUEST_ID) !== null) {
        crashed = true;
        throw new Error('injected crash after commit');
      }
      return result;
    };

    await expect(harness.coordinator.requestBuild(buildRequest(REQUEST_ID))).rejects.toThrow(
      'injected crash after commit'
    );
    expect(crashed).toBe(true);
    expect(activeBuildAtArm).toBeNull();
    expect(harness.alarms).toEqual([NOW]);
    expect(harness.store.buildByRequest(REQUEST_ID)).toMatchObject({
      state: 'queued',
      deadline_at: NOW + 30 * 60_000,
    });
  });

  it('re-arms a missing queued wakeup on request replay and coalescing without admitting a duplicate', async () => {
    const replay = await createHarness();
    seedBuild(replay.store, { state: 'queued', allocation_id: null });
    await expect(replay.coordinator.requestBuild(buildRequest(REQUEST_ID))).resolves.toEqual({
      status: 'accepted',
      buildId: BUILD_ID,
      created: false,
    });
    expect(replay.alarms).toEqual([NOW + PREPARING_TICK_MS]);
    expect(replay.store.activeBuild()?.id).toBe(BUILD_ID);

    const coalesced = await createHarness();
    seedBuild(coalesced.store, { state: 'queued', allocation_id: null });
    await expect(
      coalesced.coordinator.requestBuild(buildRequest(REQUEST_ID_TWO, 'sandbox_v1'))
    ).resolves.toEqual({ status: 'accepted', buildId: BUILD_ID, created: false });
    expect(coalesced.alarms).toEqual([NOW + PREPARING_TICK_MS]);
    expect(coalesced.store.requestReceipt(REQUEST_ID_TWO)?.build_id).toBe(BUILD_ID);

    const receipt = await createHarness();
    seedBuild(receipt.store, { state: 'queued', allocation_id: null });
    receipt.store.insertRequestReceipt(REQUEST_ID_TWO, BUILD_ID, NOW);
    await expect(
      receipt.coordinator.requestBuild(buildRequest(REQUEST_ID_TWO, 'sandbox_v1'))
    ).resolves.toEqual({ status: 'accepted', buildId: BUILD_ID, created: false });
    expect(receipt.alarms).toEqual([NOW + PREPARING_TICK_MS]);
  });

  it('re-arms a missing queued wakeup on v1 acceptedBuild recovery', async () => {
    const harness = await createHarness();
    seedBuild(harness.store, { state: 'queued', allocation_id: null });
    harness.store.insertRequestReceipt(REQUEST_ID, BUILD_ID, NOW);

    await expect(harness.coordinator.acceptedBuild(REQUEST_ID)).resolves.toEqual({
      kind: 'accepted',
      buildId: BUILD_ID,
    });
    expect(harness.alarms).toEqual([NOW + PREPARING_TICK_MS]);
    expect(harness.store.activeBuild()?.id).toBe(BUILD_ID);
  });

  it('re-arms an existing queued build when the Durable Object cold-starts', async () => {
    const harness = await createHarness();
    const deadline = Date.now() + 30 * 60_000;
    seedBuild(harness.store, {
      state: 'queued',
      allocation_id: null,
      deadline_at: deadline,
    });
    const before = Date.now();
    const instance = environmentBuildDo(harness);
    await (instance as unknown as { initialized: Promise<void> }).initialized;
    const after = Date.now();
    const alarm = harness.getAlarm();
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeGreaterThanOrEqual(before + PREPARING_TICK_MS);
    expect(alarm!).toBeLessThanOrEqual(after + PREPARING_TICK_MS);
  });

  it.each([
    {
      state: 'preparing' as const,
      nextCleanupAt: null,
      expectedAlarm: NOW + PREPARING_TICK_MS,
    },
    {
      state: 'capturing' as const,
      nextCleanupAt: null,
      expectedAlarm: NOW + 15_000,
    },
    {
      state: 'stopping' as const,
      nextCleanupAt: NOW + 5_000,
      expectedAlarm: NOW + 5_000,
    },
  ])(
    're-arms an existing $state build when the Durable Object cold-starts',
    async ({ state, nextCleanupAt, expectedAlarm }) => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      onTestFinished(() => nowSpy.mockRestore());
      const harness = await createHarness();
      seedBuild(harness.store, {
        state,
        allocation_id: null,
        deadline_at: NOW + 30 * 60_000,
        next_cleanup_at: nextCleanupAt,
      });

      const instance = environmentBuildDo(harness);
      await (instance as unknown as { initialized: Promise<void> }).initialized;

      expect(harness.getAlarm()).toBe(expectedAlarm);
    }
  );
});

describe('member authorization during admission and publication', () => {
  it('keeps a queued build retrying after a transient authorization failure', async () => {
    const { reference, input, record, repositories } = v2Fixture(2);
    let allow = false;
    const calls: string[] = [];
    const harness = await createHarness({
      environment: {
        reference: async () => reference,
        buildInput: async () => input,
        gitSource: async ({ member }) => {
          calls.push(member.repoFullName);
          if (!allow && member.repoFullName === repositories[1]!.repoFullName) {
            return { ok: false, reason: 'unavailable' };
          }
          return OK_GIT_SOURCE;
        },
      },
    });
    seedBuild(harness.store, {
      state: 'queued',
      allocation_id: null,
      runtime_release: 'release-1',
      input: JSON.stringify(record),
    });

    await harness.coordinator.alarm();
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'queued',
      failure_reason: null,
    });
    expect(calls).toHaveLength(2);

    allow = true;
    await harness.coordinator.alarm();
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'preparing',
      launched_at: NOW,
    });
    expect(calls).toHaveLength(4);
  });

  it('fails a queued build when a member is unauthorized', async () => {
    const { reference, input, record, repositories } = v2Fixture(2);
    const calls: string[] = [];
    const harness = await createHarness({
      environment: {
        reference: async () => reference,
        buildInput: async () => input,
        gitSource: async ({ member }) => {
          calls.push(member.repoFullName);
          return member.repoFullName === repositories[1]!.repoFullName
            ? { ok: false, reason: 'repository_unauthorized' }
            : OK_GIT_SOURCE;
        },
      },
    });
    seedBuild(harness.store, {
      state: 'queued',
      allocation_id: null,
      runtime_release: 'release-1',
      input: JSON.stringify(record),
    });

    await harness.coordinator.alarm();
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'failed',
      outcome: 'failed',
      failure_reason: 'repository_unauthorized',
    });
    expect(calls).toHaveLength(2);
  });

  it('keeps a publishing build retrying and publishes once authorization succeeds', async () => {
    const { reference, input, record, repositories } = v2Fixture(2);
    let allow = false;
    const calls: string[] = [];
    const harness = await createHarness({
      environment: {
        reference: async () => reference,
        buildInput: async () => input,
        gitSource: async ({ member }) => {
          calls.push(member.repoFullName);
          if (!allow && member.repoFullName === repositories[1]!.repoFullName) {
            return { ok: false, reason: 'unavailable' };
          }
          return OK_GIT_SOURCE;
        },
      },
    });
    seedBuild(harness.store, {
      state: 'publishing',
      runtime_release: 'release-1',
      input: JSON.stringify(record),
      pin_group: JSON.stringify({
        members: repositories.map(repository => ({
          repoFullName: repository.repoFullName,
          commit: 'a'.repeat(40),
          branch: 'main',
        })),
      }),
      capture_result: JSON.stringify({
        status: 'stored',
        snapshotId: 'snap-v2',
        capturedAt: NOW,
        baseImage: 'registry.example/app:1',
      }),
    });

    await harness.coordinator.alarm();
    expect(harness.store.build(BUILD_ID)?.state).toBe('publishing');
    expect(harness.store.published()).toBeNull();
    expect(calls).toHaveLength(2);

    allow = true;
    await harness.coordinator.alarm();
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'stopping',
      outcome: 'succeeded',
    });
    const published = harness.store.published();
    expect(published).not.toBeNull();
    expect(published?.buildId).toBe(BUILD_ID);
    expect(published?.repositories?.map(repository => repository.repoFullName)).toEqual(
      repositories.map(repository => repository.repoFullName)
    );
    expect(calls).toHaveLength(4);
  });

  it('denies publication when a member is unauthorized', async () => {
    const { reference, input, record, repositories } = v2Fixture(2);
    const calls: string[] = [];
    const harness = await createHarness({
      environment: {
        reference: async () => reference,
        buildInput: async () => input,
        gitSource: async ({ member }) => {
          calls.push(member.repoFullName);
          return member.repoFullName === repositories[1]!.repoFullName
            ? { ok: false, reason: 'repository_unauthorized' }
            : OK_GIT_SOURCE;
        },
      },
    });
    seedBuild(harness.store, {
      state: 'publishing',
      runtime_release: 'release-1',
      input: JSON.stringify(record),
      pin_group: JSON.stringify({
        members: repositories.map(repository => ({
          repoFullName: repository.repoFullName,
          commit: 'a'.repeat(40),
          branch: 'main',
        })),
      }),
      capture_result: JSON.stringify({
        status: 'stored',
        snapshotId: 'snap-v2',
        capturedAt: NOW,
        baseImage: 'registry.example/app:1',
      }),
    });

    await harness.coordinator.alarm();
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'stopping',
      outcome: 'failed',
      failure_reason: 'repository_unauthorized',
    });
    expect(harness.store.published()).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('fails a publishing build at its deadline without repeating rejected authorization lookups', async () => {
    const { reference, input, record, repositories } = v2Fixture(2);
    let now = NOW;
    const lookups: string[] = [];
    const stop = vi.fn(async () => 'terminal' as const);
    const harness = await createHarness({
      now: () => now,
      boundProvider: { stop },
      environment: {
        reference: async () => reference,
        buildInput: async () => input,
        gitSource: async ({ member }) => {
          lookups.push(member.repoFullName);
          throw new Error('git source lookup rejected');
        },
      },
    });
    seedBuild(harness.store, {
      state: 'publishing',
      deadline_at: NOW + PREPARING_TICK_MS,
      runtime_release: 'release-1',
      input: JSON.stringify(record),
      pin_group: JSON.stringify({
        members: repositories.map(repository => ({
          repoFullName: repository.repoFullName,
          commit: 'a'.repeat(40),
          branch: 'main',
        })),
      }),
      capture_result: JSON.stringify({
        status: 'stored',
        snapshotId: 'snap-v2',
        capturedAt: NOW,
        baseImage: 'registry.example/app:1',
      }),
    });

    await harness.coordinator.alarm();
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'publishing',
      failure_reason: null,
    });
    expect(lookups).toHaveLength(2);
    const lookupsBeforeDeadline = lookups.length;

    now = NOW + PREPARING_TICK_MS;
    await harness.coordinator.alarm();
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'stopping',
      outcome: 'failed',
      failure_reason: 'deadline',
    });
    expect(lookups).toHaveLength(lookupsBeforeDeadline);
    expect(harness.store.published()).toBeNull();

    await harness.coordinator.alarm();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(harness.store.build(BUILD_ID)).toMatchObject({
      state: 'failed',
      outcome: 'failed',
      failure_reason: 'deadline',
    });
    expect(lookups).toHaveLength(lookupsBeforeDeadline);
    expect(harness.store.published()).toBeNull();
  });
});

describe('automatic failure recording', () => {
  it('increments repeated failures while preserving admission', async () => {
    const harness = await createHarness();

    harness.store.recordAutoFailure(1, NOW);
    expect(harness.store.autoAttempt(1)).toEqual({
      failures: 1,
      lastFailureAt: NOW,
      lastAdmittedAt: null,
    });

    harness.store.recordAutoFailure(1, NOW + 5);
    expect(harness.store.autoAttempt(1)).toEqual({
      failures: 2,
      lastFailureAt: NOW + 5,
      lastAdmittedAt: null,
    });

    harness.store.recordAutoAdmitted(2, NOW);
    harness.store.recordAutoFailure(2, NOW + 10);
    harness.store.recordAutoFailure(2, NOW + 20);
    expect(harness.store.autoAttempt(2)).toEqual({
      failures: 2,
      lastFailureAt: NOW + 20,
      lastAdmittedAt: NOW,
    });
  });
});
