import { describe, expect, it, vi } from 'vitest';
import type {
  EnvironmentBuildInput as ProfileBuildInput,
  EnvironmentReference,
} from '@kilocode/cloud-agent-profile';
import type { EnvironmentBuildEvents } from '../shared/environment-build-protocol.js';
import type { BuilderProvider } from './builder-provider.js';
import type { BuildTargetResolution } from './target.js';
import type { SnapshotBase } from './policy.js';
import type { EnvironmentActorAccess } from './access.js';
import {
  EnvironmentBuildCoordinator,
  type CoordinatorDeps,
  type RunnerAuth,
} from './coordinator.js';
import type { BuildRow, BuildStore } from './store.js';

const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const BUILD_ID = '22222222-2222-4222-8222-222222222222';
const ACTOR_USER_ID = 'user-1';
const ALLOCATION_ID = 'allocation-1';
const NOW = 1_000;
const DEADLINE = NOW + 30 * 60_000;
const TARGET = { provider: 'cloudflare-containers', instance: 'standard-3' } as const;
const ACTIVE_STATES = ['queued', 'preparing', 'capturing', 'publishing', 'stopping'] as const;
const TERMINAL_STATES = ['succeeded', 'failed', 'canceled', 'obsolete'] as const;

const SCOPE: EnvironmentReference = {
  environmentId: ENVIRONMENT_ID,
  owner: { type: 'user', id: ACTOR_USER_ID },
  configurationRevision: 1,
  repository: { platform: 'github', repoFullName: 'acme/widgets' },
};

const INPUT: ProfileBuildInput = {
  reference: SCOPE,
  repoFullName: 'acme/widgets',
  commands: [],
  plainVars: {},
  encryptedSecrets: {},
  sandboxAllocation: null,
};

const INPUT_JSON = JSON.stringify({
  reference: SCOPE,
  repoFullName: 'acme/widgets',
  commands: [],
  plainVars: {},
  target: TARGET,
});

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeBuild(overrides: Partial<BuildRow> = {}): BuildRow {
  return {
    id: BUILD_ID,
    request_id: 'request-initial',
    revision: 1,
    trigger: 'manual',
    actor_user_id: ACTOR_USER_ID,
    input: INPUT_JSON,
    encrypted_secrets: '{}',
    network_secret_grants: null,
    instance: TARGET.instance,
    runtime_release: null,
    state: 'preparing',
    outcome: null,
    failure_reason: null,
    failure_detail: null,
    allocation_id: ALLOCATION_ID,
    credential_hash: null,
    launched_at: null,
    last_heartbeat_at: null,
    last_event_sequence: null,
    runner_step: null,
    source_commit: null,
    source_branch: null,
    setup_duration_ms: null,
    capture_id: null,
    capture_result: null,
    provider_state: null,
    pin_group: null,
    admission: null,
    billing_admission: null,
    cleanup_attempts: 0,
    cleanup_error: null,
    next_cleanup_at: null,
    log_seq: 0,
    log_bytes: 0,
    log_truncated: false,
    stage_times: JSON.stringify({ queued: NOW }),
    created_at: NOW,
    deadline_at: DEADLINE,
    finished_at: null,
    ...overrides,
  };
}

function makeAuth(buildId = BUILD_ID, allocationId = ALLOCATION_ID): RunnerAuth {
  return {
    environmentId: ENVIRONMENT_ID,
    buildId,
    allocationId,
    credential: 'synthetic-credential',
  };
}

function createMemoryStore() {
  const builds = new Map<string, BuildRow>();
  const receipts = new Map<string, { build_id: string; created_at: number }>();
  const logs = new Map<string, Map<number, string>>();
  const autoAttempts = new Map<
    number,
    { failures: number; lastFailureAt: number | null; lastAdmittedAt: number | null }
  >();
  let environment: { environmentId: string; deletedAt: number | null } | null = null;

  const sortedBuilds = () =>
    [...builds.values()].sort((left, right) => left.created_at - right.created_at);

  const store = {
    environment: () => environment,
    bindEnvironment(environmentId: string) {
      if (environment !== null) {
        if (environment.environmentId !== environmentId) {
          throw new Error('Environment build coordinator serves another environment');
        }
        return;
      }
      environment = { environmentId, deletedAt: null };
    },
    markDeleted(now: number) {
      if (environment !== null) environment.deletedAt = now;
    },
    activeBuild(): BuildRow | null {
      const active = sortedBuilds().filter(row =>
        (ACTIVE_STATES as readonly string[]).includes(row.state)
      );
      return active[active.length - 1] ?? null;
    },
    build(buildId: string): BuildRow | null {
      return builds.get(buildId) ?? null;
    },
    buildByRequest(requestId: string): BuildRow | null {
      return sortedBuilds().find(row => row.request_id === requestId) ?? null;
    },
    requestReceipt(requestId: string) {
      return receipts.get(requestId) ?? null;
    },
    insertRequestReceipt(requestId: string, buildId: string, now: number) {
      if (!receipts.has(requestId)) {
        receipts.set(requestId, { build_id: buildId, created_at: now });
      }
    },
    pruneRequestReceipts(before: number) {
      for (const [requestId, receipt] of receipts) {
        if (receipt.created_at < before) receipts.delete(requestId);
      }
    },
    latestTerminal(): BuildRow | null {
      const terminal = sortedBuilds().filter(row =>
        (TERMINAL_STATES as readonly string[]).includes(row.state)
      );
      return terminal[terminal.length - 1] ?? null;
    },
    insertBuild(row: BuildRow) {
      if (builds.has(row.id)) {
        throw new Error('UNIQUE constraint failed: builds.id');
      }
      for (const existing of builds.values()) {
        if (existing.request_id === row.request_id) {
          throw new Error('UNIQUE constraint failed: builds.request_id');
        }
      }
      builds.set(row.id, { ...row });
    },
    transition(buildId: string, from: readonly string[], patch: Partial<BuildRow>) {
      const current = builds.get(buildId);
      if (current === undefined || !from.includes(current.state)) return null;
      const next = { ...current, ...patch } as BuildRow;
      builds.set(buildId, next);
      return next;
    },
    update(buildId: string, patch: Partial<BuildRow>) {
      const current = builds.get(buildId);
      if (current !== undefined) builds.set(buildId, { ...current, ...patch } as BuildRow);
    },
    appendLogs(build: BuildRow, lines: readonly string[]) {
      let seq = build.log_seq;
      let bytes = build.log_bytes;
      let truncated = build.log_truncated;
      const rows: Array<{ seq: number; text: string }> = [];
      for (const line of lines) {
        if (truncated) break;
        const size = new TextEncoder().encode(line).byteLength;
        if (bytes + size > 1024 * 1024) {
          truncated = true;
          rows.push({ seq: ++seq, text: '[build log truncated: later output was not kept]' });
          break;
        }
        bytes += size;
        rows.push({ seq: ++seq, text: line });
      }
      let logMap = logs.get(build.id);
      if (logMap === undefined) {
        logMap = new Map();
        logs.set(build.id, logMap);
      }
      for (const row of rows) {
        if (logMap.has(row.seq)) {
          throw new Error('UNIQUE constraint failed: build_logs.build_id, build_logs.seq');
        }
        logMap.set(row.seq, row.text);
      }
      if (rows.length > 0) {
        store.update(build.id, { log_seq: seq, log_bytes: bytes, log_truncated: truncated });
      }
    },
    readLogs(buildId: string, cursor: number, limit: number) {
      const logMap = logs.get(buildId) ?? new Map<number, string>();
      return [...logMap.entries()]
        .filter(([seq]) => seq > cursor)
        .sort(([left], [right]) => left - right)
        .slice(0, limit)
        .map(([seq, text]) => ({ seq, text }));
    },
    readRecentLogs(buildId: string, limit: number) {
      const logMap = logs.get(buildId) ?? new Map<number, string>();
      return [...logMap.entries()]
        .sort(([left], [right]) => left - right)
        .slice(-limit)
        .map(([seq, text]) => ({ seq, text }));
    },
    published: () => null,
    autoAttempt(revision: number) {
      return autoAttempts.get(revision) ?? null;
    },
    recordAutoAdmitted(revision: number, now: number) {
      const current = autoAttempts.get(revision);
      autoAttempts.set(revision, {
        failures: current?.failures ?? 0,
        lastFailureAt: current?.lastFailureAt ?? null,
        lastAdmittedAt: now,
      });
    },
    recordAutoSuccess(revision: number) {
      const current = autoAttempts.get(revision);
      if (current !== undefined) {
        autoAttempts.set(revision, { ...current, failures: 0, lastFailureAt: null });
      }
    },
    providerState: () => undefined,
    setProviderState: () => {},
    snapshotCleanups: () => [],
    queueSnapshotCleanup: () => {},
    clearSnapshotCleanup: () => {},
    clearPublishedSnapshot: () => {},
    clearSecrets: () => {},
  };

  return {
    store: store as unknown as BuildStore,
    builds,
    receipts,
    logs,
    seed(row: BuildRow) {
      store.insertBuild(row);
    },
  };
}

function createHarness(
  overrides: {
    runtimeReleaseId?: () => Promise<string | null>;
    runnerCredentialMatches?: (claims: RunnerAuth, credential: string) => Promise<boolean>;
    buildInput?: () => Promise<ProfileBuildInput | null>;
    buildTarget?: () => Promise<BuildTargetResolution>;
    snapshotBase?: () => Promise<SnapshotBase>;
    actorAccess?: () => Promise<EnvironmentActorAccess>;
  } = {}
) {
  const memory = createMemoryStore();
  const reference: { value: EnvironmentReference | null } = { value: SCOPE };
  const alarm = vi.fn(async (_at: number) => {});
  let uuidCounter = 0;
  const provider = {
    bind: vi.fn(() => ({
      admitBilling: async () => {},
      launch: async () => {},
      capture: async () => ({ status: 'failed' as const, reason: 'snapshot_failed' as const }),
      stop: async () => 'terminal' as const,
      renewLease: async () => {},
    })),
    runtimeReleaseId: overrides.runtimeReleaseId ?? (async () => null),
    snapshotBase:
      overrides.snapshotBase ??
      (async () => ({
        provider: 'cloudflare-containers' as const,
        baseImage: 'image-1',
        compareBase: () => 'current' as const,
      })),
  } as unknown as BuilderProvider;
  const deps = {
    networkSecretExcludedUrls: () => [],
    now: () => NOW,
    uuid: () => {
      uuidCounter += 1;
      return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, '0')}`;
    },
    store: memory.store,
    transaction: <T>(write: () => T): T => write(),
    armAlarm: alarm,
    environment: {
      reference: vi.fn(async () => reference.value),
      buildInput: vi.fn(overrides.buildInput ?? (async () => INPUT)),
      actorAccess: vi.fn(overrides.actorAccess ?? (async () => 'manage' as const)),
      gitSource: vi.fn(async () => {
        throw new Error('Unexpected git source lookup');
      }),
      buildTarget: vi.fn(
        overrides.buildTarget ??
          (async () => ({ ok: true as const, target: TARGET }) as BuildTargetResolution)
      ),
    },
    provider,
    preparation: {} as never,
    runnerUrl: () => null,
    runnerCredential: async () => 'synthetic-credential',
    runnerCredentialMatches: vi.fn(overrides.runnerCredentialMatches ?? (async () => true)),
    billingInput: () => {
      throw new Error('Unexpected billing input');
    },
    builderSandboxId: 'sbx-builder',
    unsupportedReason: () => null,
    log: () => {},
  } as unknown as CoordinatorDeps;

  return {
    coordinator: new EnvironmentBuildCoordinator(ENVIRONMENT_ID, deps),
    memory,
    reference,
    alarm,
  };
}

function requestBuild(
  coordinator: EnvironmentBuildCoordinator,
  requestId: string,
  admission?: 'sandbox_v1'
) {
  return coordinator.requestBuild({
    owner: SCOPE.owner,
    expectedRevision: 1,
    requestId,
    trigger: 'manual',
    actorUserId: ACTOR_USER_ID,
    ...(admission === undefined ? {} : { admission }),
  });
}

describe('EnvironmentBuildCoordinator async interleavings', () => {
  it('re-reads the build after async runner credential verification', async () => {
    const started = deferred<void>();
    const credential = deferred<boolean>();
    const harness = createHarness({
      runnerCredentialMatches: () => {
        started.resolve();
        return credential.promise;
      },
    });
    harness.memory.seed(makeBuild());

    const pending = harness.coordinator.authorizeRunner(makeAuth(), ['preparing']);
    await started.promise;
    await harness.coordinator.cancel(BUILD_ID);
    credential.resolve(true);

    await expect(pending).resolves.toEqual({ refused: 'gone' });
  });

  it('rejects a runner whose allocation changed during credential verification', async () => {
    const started = deferred<void>();
    const credential = deferred<boolean>();
    const harness = createHarness({
      runnerCredentialMatches: () => {
        started.resolve();
        return credential.promise;
      },
    });
    harness.memory.seed(makeBuild());

    const pending = harness.coordinator.authorizeRunner(makeAuth(), ['preparing']);
    await started.promise;
    harness.memory.store.transition(BUILD_ID, ['preparing'], { allocation_id: 'allocation-2' });
    credential.resolve(true);

    await expect(pending).resolves.toEqual({ refused: 'unauthorized' });
  });

  it('serializes concurrent runner event appends without log sequence collisions', async () => {
    const waiting = deferred<void>();
    const credentials: Array<Deferred<boolean>> = [];
    const harness = createHarness({
      runnerCredentialMatches: () => {
        const credential = deferred<boolean>();
        credentials.push(credential);
        if (credentials.length === 2) waiting.resolve();
        return credential.promise;
      },
    });
    harness.memory.seed(makeBuild());

    const auth = makeAuth();
    const first = harness.coordinator.runnerEvents(auth, {
      sequence: 1,
      logs: ['first line'],
      step: 'clone',
    });
    const second = harness.coordinator.runnerEvents(auth, {
      sequence: 2,
      logs: ['second line'],
      step: 'setup',
    } satisfies EnvironmentBuildEvents);
    await waiting.promise;
    credentials[0]?.resolve(true);
    credentials[1]?.resolve(true);

    await expect(Promise.all([first, second])).resolves.toEqual([
      { action: 'continue' },
      { action: 'continue' },
    ]);
    const build = harness.memory.store.build(BUILD_ID);
    expect(build?.log_seq).toBe(2);
    expect(build?.last_event_sequence).toBe(2);
    expect([...(harness.memory.logs.get(BUILD_ID)?.keys() ?? [])].sort()).toEqual([1, 2]);
  });

  it('cancels runner events when the build starts stopping during authorization', async () => {
    const started = deferred<void>();
    const credential = deferred<boolean>();
    const harness = createHarness({
      runnerCredentialMatches: () => {
        started.resolve();
        return credential.promise;
      },
    });
    harness.memory.seed(makeBuild());

    const pending = harness.coordinator.runnerEvents(makeAuth(), {
      sequence: 1,
      logs: ['must not append'],
    });
    await started.promise;
    await harness.coordinator.cancel(BUILD_ID);
    credential.resolve(true);

    await expect(pending).resolves.toEqual({ action: 'cancel' });
    expect(harness.memory.logs.get(BUILD_ID)?.size ?? 0).toBe(0);
  });

  it('refuses runner events when the build becomes terminal during authorization', async () => {
    const started = deferred<void>();
    const credential = deferred<boolean>();
    const harness = createHarness({
      runnerCredentialMatches: () => {
        started.resolve();
        return credential.promise;
      },
    });
    harness.memory.seed(makeBuild());

    const pending = harness.coordinator.runnerEvents(makeAuth(), {
      sequence: 1,
      logs: ['must not append'],
    });
    await started.promise;
    harness.memory.store.transition(BUILD_ID, ['preparing'], {
      state: 'canceled',
      outcome: 'canceled',
      finished_at: NOW,
    });
    credential.resolve(true);

    await expect(pending).resolves.toEqual({ refused: 'gone' });
    expect(harness.memory.logs.get(BUILD_ID)?.size ?? 0).toBe(0);
  });

  it('resolves duplicate request ids idempotently after the first build terminates', async () => {
    const waiting = deferred<void>();
    const releases: Array<Deferred<string | null>> = [];
    const harness = createHarness({
      runtimeReleaseId: () => {
        const release = deferred<string | null>();
        releases.push(release);
        if (releases.length === 2) waiting.resolve();
        return release.promise;
      },
    });

    const first = requestBuild(harness.coordinator, 'request-1');
    const second = requestBuild(harness.coordinator, 'request-1');
    await waiting.promise;
    releases[0]?.resolve(null);
    const firstResult = await first;
    expect(firstResult).toMatchObject({ status: 'accepted', created: true });
    if (firstResult.status !== 'accepted') throw new Error('first request was not accepted');
    await harness.coordinator.cancel(firstResult.buildId);
    expect(harness.memory.store.build(firstResult.buildId)?.state).toBe('canceled');

    releases[1]?.resolve(null);
    await expect(second).resolves.toEqual({
      status: 'accepted',
      buildId: firstResult.buildId,
      created: false,
    });
    expect(harness.memory.builds.size).toBe(1);
    expect(harness.alarm).toHaveBeenCalledTimes(1);
  });

  it('resolves a coalesced sandbox_v1 receipt after the coalesced build terminates', async () => {
    const waiting = deferred<void>();
    const releases: Array<Deferred<string | null>> = [];
    const harness = createHarness({
      runtimeReleaseId: () => {
        const release = deferred<string | null>();
        releases.push(release);
        if (releases.length === 2) waiting.resolve();
        return release.promise;
      },
    });

    const first = requestBuild(harness.coordinator, 'request-retry', 'sandbox_v1');
    const second = requestBuild(harness.coordinator, 'request-retry', 'sandbox_v1');
    await waiting.promise;
    const active = makeBuild({
      id: '33333333-3333-4333-8333-333333333333',
      request_id: 'request-orig',
      state: 'queued',
      created_at: NOW - 50,
    });
    harness.memory.seed(active);
    releases[0]?.resolve(null);
    await expect(first).resolves.toEqual({
      status: 'accepted',
      buildId: active.id,
      created: false,
    });
    expect(harness.memory.receipts.get('request-retry')).toEqual({
      build_id: active.id,
      created_at: NOW,
    });
    await harness.coordinator.cancel(active.id);

    releases[1]?.resolve(null);
    await expect(second).resolves.toEqual({
      status: 'accepted',
      buildId: active.id,
      created: false,
    });
    expect(harness.memory.builds.size).toBe(1);
  });

  it('does not admit a queued build when the environment is deleted during admission', async () => {
    const reached = deferred<void>();
    const release = deferred<string | null>();
    const harness = createHarness({
      runtimeReleaseId: () => {
        reached.resolve();
        return release.promise;
      },
    });

    const pending = requestBuild(harness.coordinator, 'request-delete');
    await reached.promise;
    harness.reference.value = null;
    await harness.coordinator.environmentDeleted();
    release.resolve(null);

    await expect(pending).resolves.toEqual({ status: 'rejected', reason: 'not_found' });
    expect(harness.memory.builds.size).toBe(0);
    expect(harness.alarm).not.toHaveBeenCalled();
  });

  it('does not admit an automatic build when deleted during admission', async () => {
    const reached = deferred<void>();
    const release = deferred<string | null>();
    const harness = createHarness({
      runtimeReleaseId: () => {
        reached.resolve();
        return release.promise;
      },
    });

    const pending = harness.coordinator.resolveSnapshot({
      reference: SCOPE,
      actorUserId: ACTOR_USER_ID,
      provider: 'cloudflare-containers',
    });
    await reached.promise;
    harness.reference.value = null;
    await harness.coordinator.environmentDeleted();
    release.resolve(null);

    const resolution = await pending;
    expect(resolution.admission).toEqual({ status: 'skipped', reason: 'environment_deleted' });
    expect(harness.memory.builds.size).toBe(0);
    expect(harness.alarm).not.toHaveBeenCalled();
  });

  it('reports cleanup_pending when a stopping build races admission', async () => {
    const reached = deferred<void>();
    const release = deferred<string | null>();
    const harness = createHarness({
      runtimeReleaseId: () => {
        reached.resolve();
        return release.promise;
      },
    });

    const pending = requestBuild(harness.coordinator, 'request-stopping');
    await reached.promise;
    harness.memory.seed(
      makeBuild({
        id: '33333333-3333-4333-8333-333333333333',
        request_id: 'request-other',
        state: 'stopping',
        outcome: 'canceled',
        created_at: NOW - 100,
      })
    );
    release.resolve(null);

    await expect(pending).resolves.toEqual({
      status: 'conflict',
      reason: 'cleanup_pending',
      buildId: '33333333-3333-4333-8333-333333333333',
    });
    expect(harness.memory.builds.size).toBe(1);
    expect(harness.alarm).not.toHaveBeenCalled();
  });
});
