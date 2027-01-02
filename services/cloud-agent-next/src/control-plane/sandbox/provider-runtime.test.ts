import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { logger } from '../../logger.js';
import type { ProviderAdapter, ProviderBillingProjection } from '../../sandbox-control/provider.js';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import migrations from './drizzle/migrations.js';
import type { Platform } from './platform.js';
import type { StoredProviderPin } from './provider-adapters.js';
import {
  BILLING_PROJECTION_CACHE_TTL_MS,
  BILLING_PROJECTION_TIMEOUT_MS,
  createProviderRuntime,
  runProviderStop,
} from './provider-runtime.js';
import { createSqliteStorage } from './sqlite-test-storage.js';
import { adoptWorkspaceSpec } from './workspace-spec.js';

const SANDBOX_ID = 'ses-abcdef';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function runFailureStop(
  stop: () => Promise<'terminal' | 'retryable'>,
  options: { timeoutMs?: number; advanceMs?: number } = {}
) {
  const f = await fixture();
  const fields = vi.spyOn(logger, 'withFields');
  const dispatch = vi.fn(async () => allocationState('stopping'));
  const build = vi.fn(() => ({ ...adapter('containers'), stop }) as unknown as ProviderAdapter);
  const provider = f.runtime(build);
  const owners = {
    allocation: { read: async () => allocationState('stopping') },
    stop: {
      read: async () => ({ epoch: 1, at: 0 }),
      factory: () => undefined,
    },
    provider,
    launch: { busy: () => false },
  };
  const platform = {
    sandboxId: SANDBOX_ID,
    timers: () => ({
      ...CONTROL_PLANE_TIMERS.sandbox,
      providerStopAttemptMs:
        options.timeoutMs ?? CONTROL_PLANE_TIMERS.sandbox.providerStopAttemptMs,
    }),
    enqueue: <T>(task: () => Promise<T>) => task(),
    dispatch,
  } as unknown as Platform;
  const running = runProviderStop(
    platform,
    { kv: f.kv } as unknown as DurableObjectStorage,
    f.db,
    owners,
    'current',
    1
  );
  if (options.advanceMs !== undefined) await vi.advanceTimersByTimeAsync(options.advanceMs);
  await running;
  return { fields, dispatch };
}

function allocationState(kind: AllocationState['kind']): AllocationState {
  return {
    ...initialAllocationState(),
    kind,
    allocationId: 'current',
    providerRef: 'provider-ref',
    stopAttempt: 1,
    stopPending: false,
  };
}

function stopOriginFields(fields: ReturnType<typeof vi.spyOn>) {
  const calls = fields.mock.calls as unknown[][];
  return calls
    .map(([record]) => record as Record<string, unknown>)
    .filter(record => record.diagnosticEvent === 'stop_origin');
}

function pin(provider: StoredProviderPin['provider'] = 'cloudflare-containers'): StoredProviderPin {
  return {
    provider,
    allocationName: SANDBOX_ID,
    configuration: { provider },
    billing: null,
    containment: null,
  };
}

function adapter(id: string): ProviderAdapter {
  return { id } as unknown as ProviderAdapter;
}

function billingPin(
  subjectId: string,
  provider: StoredProviderPin['provider'] = 'cloudflare-containers'
): StoredProviderPin {
  return {
    ...pin(provider),
    billing: {
      sandboxId: SANDBOX_ID,
      subject: { type: 'user', id: subjectId },
      actor: { type: 'user', id: subjectId },
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
      metadata: { origin: 'sandbox-v1' },
    },
  };
}

function providerProjection(subjectId: string, blocked = false): ProviderBillingProjection {
  return {
    sandboxClassName: 'SandboxContainersStandard4',
    blocked,
    context: {
      service: 'cloud-agent',
      instanceId: 'instance',
      sku: 'cloud-agent-containers-standard-4-2026-09',
      subject: { type: 'user', id: subjectId },
      actor: { type: 'user', id: subjectId },
      startEpochMs: 17,
      generation: '00000000-0000-4000-8000-000000000001',
      measurementStarted: false,
      nextSeq: 1,
      usageMeasuredAtMs: 17,
    },
  };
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

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kv = new Map<string, unknown>();
  const storage = createSqliteStorage(sqlite, { kvStore: kv });
  const db = drizzle(storage);
  await migrate(db, migrations);
  sqlite
    .prepare('INSERT INTO allocation (id, state, stop_attempt, stop_pending) VALUES (?, ?, 0, 0)')
    .run('current', 'stopped');
  const storedPin = (): unknown => {
    const row = sqlite
      .prepare("SELECT provider_pin FROM allocation WHERE id = 'current'")
      .get() as { provider_pin: string | null };
    return row.provider_pin === null ? null : JSON.parse(row.provider_pin);
  };
  const runtime = (build: (next: StoredProviderPin) => ProviderAdapter) =>
    createProviderRuntime(db, storage, SANDBOX_ID, {
      build,
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      idleTimeoutMs: () => 60_000,
    });
  return { db, sqlite, runtime, storedPin, kv };
}

describe('provider runtime state', () => {
  it('keeps the previous pin and adapter when use() cannot build the next adapter', async () => {
    const f = await fixture();
    const provider = f.runtime(next => {
      if (next.provider === 'aws-ec2') throw new Error('build failed');
      return adapter(next.provider);
    });
    const current = pin();
    provider.use(current);
    const currentAdapter = provider.adapter();

    expect(() => provider.use(pin('aws-ec2'))).toThrow('build failed');
    expect(provider.pin()).toBe(current);
    expect(provider.adapter()).toBe(currentAdapter);
  });

  it('does not persist a pin whose adapter cannot be built', async () => {
    const f = await fixture();
    const provider = f.runtime(next => {
      if (next.provider === 'aws-ec2') throw new Error('build failed');
      return adapter(next.provider);
    });
    const current = pin();
    await provider.bind(current);
    const currentAdapter = provider.adapter();

    await expect(provider.bind(pin('aws-ec2'))).rejects.toThrow('build failed');
    expect(f.storedPin()).toEqual(current);
    expect(provider.pin()).toBe(current);
    expect(provider.adapter()).toBe(currentAdapter);
  });

  it('keeps the previous pin and adapter when persistence fails', async () => {
    const f = await fixture();
    const provider = f.runtime(next => adapter(next.provider));
    const current = pin();
    await provider.bind(current);
    const currentAdapter = provider.adapter();
    f.sqlite.exec('DROP TABLE allocation');

    await expect(provider.bind(pin('aws-ec2'), adapter('aws-ec2'))).rejects.toThrow();
    expect(provider.pin()).toBe(current);
    expect(provider.adapter()).toBe(currentAdapter);
  });

  it('pairs a stored pin with its adapter when bind() succeeds', async () => {
    const f = await fixture();
    const provider = f.runtime(next => adapter(`built-${next.provider}`));
    const next = pin('aws-ec2');
    const built = adapter('explicit');

    await provider.bind(next, built);

    expect(f.storedPin()).toEqual(next);
    expect(provider.pin()).toBe(next);
    expect(provider.adapter()).toBe(built);
  });

  it('restores the stored pin with the adapter built for it', async () => {
    const f = await fixture();
    const stored = pin('aws-ec2');
    f.sqlite
      .prepare("UPDATE allocation SET provider_pin = ? WHERE id = 'current'")
      .run(JSON.stringify(stored));
    const built = adapter('built-aws-ec2');
    const provider = f.runtime(next =>
      next.provider === 'aws-ec2' ? built : adapter(next.provider)
    );

    const restored = await provider.restore();

    expect(restored).toEqual(stored);
    expect(provider.pin()).toEqual(stored);
    expect(provider.adapter()).toBe(built);
    expect(provider.kind()).toBe('aws-ec2');
  });

  it('projects loose billing attribution to strict identities', async () => {
    const f = await fixture();
    const subject = { type: 'org' as const, id: 'org-1', futureField: 'extra' };
    const actor = { type: 'bot' as const, id: 'bot-1', futureField: 'extra' };
    const built = {
      ...adapter('containers'),
      getBillingProjection: async () => ({
        sandboxClassName: 'SandboxContainersStandard4',
        blocked: false,
        context: {
          subject,
          actor,
          onBehalfOf: { ...subject, futureOnBehalfOf: 'extra' },
          startEpochMs: 1,
        },
      }),
    } as unknown as ProviderAdapter;
    const provider = f.runtime(() => built);
    await provider.bind(pin(), built);

    const projection = await provider.billingProjection();

    expect(projection).toMatchObject({
      payer: { type: 'org', id: 'org-1' },
      actor: { type: 'bot', id: 'bot-1' },
      onBehalfOf: { type: 'org', id: 'org-1' },
    });
    expect(Object.keys(projection?.payer ?? {})).toEqual(['type', 'id']);
    expect(Object.keys(projection?.actor ?? {})).toEqual(['type', 'id']);
    expect(Object.keys(projection?.onBehalfOf ?? {})).toEqual(['type', 'id']);
  });

  it('fences cleanup and deletion through the restored isolated repository adapter', async () => {
    const f = await fixture();
    const isolatedPin = { ...pin(), isolatedReadOnlyRepository: 'acme/widgets' };
    const stop = vi.fn<ProviderAdapter['stop']>();
    const fenceAndStop = vi.fn<NonNullable<ProviderAdapter['fenceAndStop']>>();
    fenceAndStop.mockResolvedValue('terminal');
    const isolatedAdapter = { ...adapter('isolated'), stop, fenceAndStop };
    await f.runtime(() => isolatedAdapter).bind(isolatedPin);

    const restored = f.runtime(next =>
      next.isolatedReadOnlyRepository === undefined ? adapter('default') : isolatedAdapter
    );
    await restored.restore();
    await expect(restored.stopRef('stale-ref', 'stale-allocation')).resolves.toMatchObject({
      confirmed: true,
    });
    await expect(restored.stopConfirmed('current-ref', 'current-allocation')).resolves.toBe(true);
    expect(fenceAndStop).toHaveBeenNthCalledWith(
      1,
      'stale-ref',
      expect.objectContaining({ intentId: 'stale-allocation', allocationName: SANDBOX_ID })
    );
    expect(fenceAndStop).toHaveBeenNthCalledWith(
      2,
      'current-ref',
      expect.objectContaining({ intentId: 'current-allocation', allocationName: SANDBOX_ID })
    );
    expect(stop).not.toHaveBeenCalled();
  });

  it('lazily builds and reuses one default adapter while unpinned', async () => {
    const f = await fixture();
    let builds = 0;
    const defaultAdapter = adapter('default');
    const provider = f.runtime(() => {
      builds += 1;
      return defaultAdapter;
    });

    expect(provider.pin()).toBeNull();
    expect(provider.adapter()).toBe(defaultAdapter);
    expect(provider.adapter()).toBe(defaultAdapter);
    expect(builds).toBe(1);
  });

  it('prefers the workspace spec harness over a stale stored runtime harness', async () => {
    const f = await fixture();
    f.kv.set('runtime_harness', 'kilo');
    adoptWorkspaceSpec(f.db, {
      workspaceId: 'wrk-1',
      contract: 'sandbox_v1',
      origin: null,
      spec: {
        mode: 'blank',
        directory: '/workspace',
        owner: { userId: 'user-1', orgId: null },
        provider: 'kilo-managed',
        providerBinding: null,
        allocation: SANDBOX_ID,
        payer: { type: 'user', id: 'user-1' },
        placement: {},
        repositories: [],
        environment: null,
        environmentSetupCommandCount: 0,
        environmentId: null,
        profileId: null,
        label: null,
        idleTimeoutMs: null,
      },
    });
    const provider = f.runtime(next => adapter(next.provider));

    await expect(provider.harness()).resolves.toBe('kilo2');
  });

  it('reads the workspace harness without parsing spec_json', async () => {
    const f = await fixture();
    f.kv.set('runtime_harness', 'kilo');
    adoptWorkspaceSpec(f.db, {
      workspaceId: 'wrk-1',
      contract: 'sandbox_v1',
      origin: null,
      spec: {
        mode: 'blank',
        directory: '/workspace',
        owner: { userId: 'user-1', orgId: null },
        provider: 'kilo-managed',
        providerBinding: null,
        allocation: SANDBOX_ID,
        payer: { type: 'user', id: 'user-1' },
        placement: {},
        repositories: [],
        environment: null,
        environmentSetupCommandCount: 0,
        environmentId: null,
        profileId: null,
        label: null,
        idleTimeoutMs: null,
      },
    });
    f.sqlite
      .prepare("UPDATE workspace_spec SET spec_json = '{not-json' WHERE id = 'current'")
      .run();
    const parse = vi.spyOn(JSON, 'parse');
    const provider = f.runtime(next => adapter(next.provider));

    await expect(provider.harness()).resolves.toBe('kilo2');
    expect(parse).not.toHaveBeenCalled();
  });

  it('falls back to the stored runtime harness when the workspace spec has no pin', async () => {
    const f = await fixture();
    f.kv.set('runtime_harness', 'kilo');
    const provider = f.runtime(next => adapter(next.provider));

    await expect(provider.harness()).resolves.toBe('kilo');
  });
});

describe('passive billing projection cache', () => {
  it('coalesces concurrent reads and reuses a successful projection until its TTL expires', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const pending = deferred<ProviderBillingProjection>();
    const getBillingProjection = vi.fn(() => pending.promise);
    const built = { ...adapter('containers'), getBillingProjection } as unknown as ProviderAdapter;
    const provider = f.runtime(() => built);
    await provider.bind(billingPin('user-1'), built);

    const first = provider.billingProjection();
    const second = provider.billingProjection();
    await flushMicrotasks();
    expect(getBillingProjection).toHaveBeenCalledTimes(1);

    pending.resolve(providerProjection('user-1', true));
    await expect(first).resolves.toMatchObject({
      payer: { type: 'user', id: 'user-1' },
      sku: 'cloud-agent-containers-standard-4-2026-09',
      blocked: true,
    });
    await expect(second).resolves.toMatchObject({
      payer: { type: 'user', id: 'user-1' },
      blocked: true,
    });

    await vi.advanceTimersByTimeAsync(BILLING_PROJECTION_CACHE_TTL_MS - 1);
    await expect(provider.billingProjection()).resolves.toMatchObject({
      blocked: true,
    });
    expect(getBillingProjection).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    getBillingProjection.mockResolvedValueOnce(providerProjection('user-2', false));
    await expect(provider.billingProjection()).resolves.toMatchObject({
      payer: { type: 'user', id: 'user-2' },
      blocked: false,
    });
    expect(getBillingProjection).toHaveBeenCalledTimes(2);
  });

  it('measures the TTL from the start of the provider read, not its completion', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    const pending = deferred<ProviderBillingProjection>();
    const getBillingProjection = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(providerProjection('user-1', false));
    const built = { ...adapter('containers'), getBillingProjection } as unknown as ProviderAdapter;
    const provider = f.runtime(() => built);
    await provider.bind(billingPin('user-1'), built);

    const inFlight = provider.billingProjection();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1_500);
    pending.resolve(providerProjection('user-1', false));
    await expect(inFlight).resolves.toMatchObject({ payer: { type: 'user', id: 'user-1' } });

    await vi.advanceTimersByTimeAsync(499);
    await provider.billingProjection();
    expect(getBillingProjection).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await provider.billingProjection();
    expect(getBillingProjection).toHaveBeenCalledTimes(2);
  });

  it('does not cache failed or timed-out reads and retries them', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    const stalled = deferred<ProviderBillingProjection>();
    const getBillingProjection = vi
      .fn()
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockReturnValueOnce(stalled.promise)
      .mockResolvedValueOnce(providerProjection('user-1', true));
    const built = { ...adapter('containers'), getBillingProjection } as unknown as ProviderAdapter;
    const provider = f.runtime(() => built);
    await provider.bind(billingPin('user-1'), built);

    await expect(provider.billingProjection()).resolves.toMatchObject({
      payer: { type: 'user', id: 'user-1' },
      sku: null,
      blocked: null,
      enforcementRequested: true,
    });
    expect(getBillingProjection).toHaveBeenCalledTimes(1);

    const timedOut = provider.billingProjection();
    await flushMicrotasks();
    expect(getBillingProjection).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(BILLING_PROJECTION_TIMEOUT_MS);
    await expect(timedOut).resolves.toMatchObject({
      payer: { type: 'user', id: 'user-1' },
      sku: null,
      blocked: null,
    });

    await expect(provider.billingProjection()).resolves.toMatchObject({
      sku: 'cloud-agent-containers-standard-4-2026-09',
      blocked: true,
    });
    expect(getBillingProjection).toHaveBeenCalledTimes(3);
    await provider.billingProjection();
    expect(getBillingProjection).toHaveBeenCalledTimes(3);
  });

  it('coalesces an absent provider projection but does not cache it', async () => {
    const f = await fixture();
    const pending = deferred<undefined>();
    const getBillingProjection = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(undefined);
    const built = { ...adapter('containers'), getBillingProjection } as unknown as ProviderAdapter;
    const provider = f.runtime(() => built);
    await provider.bind(billingPin('user-1'), built);

    const first = provider.billingProjection();
    const second = provider.billingProjection();
    await flushMicrotasks();
    expect(getBillingProjection).toHaveBeenCalledTimes(1);
    pending.resolve(undefined);
    await expect(first).resolves.toMatchObject({ sku: null, blocked: null });
    await expect(second).resolves.toMatchObject({ sku: null, blocked: null });

    await expect(provider.billingProjection()).resolves.toMatchObject({ sku: null });
    expect(getBillingProjection).toHaveBeenCalledTimes(2);
    await provider.billingProjection();
    expect(getBillingProjection).toHaveBeenCalledTimes(3);
  });

  it('invalidates on successful pin or adapter changes but leaves state intact when binding fails', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    vi.setSystemTime(40_000);
    const reads: Record<string, ReturnType<typeof vi.fn>> = {};
    const builtFor = (id: string) => {
      reads[id] = vi.fn(async () => providerProjection(id, id === 'user-a'));
      return { ...adapter(id), getBillingProjection: reads[id] } as unknown as ProviderAdapter;
    };
    const adapterA = builtFor('user-a');
    const adapterB = builtFor('user-b');
    const adapterC = builtFor('user-c');
    const available: Record<string, ProviderAdapter> = {
      'cloudflare-containers': adapterA,
      'aws-ec2': adapterB,
      cloudflare: adapterC,
    };
    const provider = f.runtime(next => available[next.provider] ?? adapter(next.provider));
    const pinA = billingPin('user-a');
    await provider.bind(pinA, adapterA);

    await provider.billingProjection();
    await provider.billingProjection();
    expect(reads['user-a']).toHaveBeenCalledTimes(1);

    // A failed build leaves the pin, adapter, cache, and attribution untouched.
    const failingProvider = f.runtime(next => {
      if (next.provider === 'aws-ec2') throw new Error('build failed');
      return adapter(next.provider);
    });
    await failingProvider.bind(pinA, adapterA);
    await failingProvider.billingProjection();
    await expect(failingProvider.bind(billingPin('user-b', 'aws-ec2'))).rejects.toThrow(
      'build failed'
    );
    await expect(failingProvider.billingProjection()).resolves.toMatchObject({
      payer: { id: 'user-a' },
    });
    expect(reads['user-b']).not.toHaveBeenCalled();

    const pinB = billingPin('user-b', 'aws-ec2');
    await provider.bind(pinB, adapterB);
    await expect(provider.billingProjection()).resolves.toMatchObject({
      payer: { id: 'user-b' },
      blocked: false,
    });
    expect(reads['user-b']).toHaveBeenCalledTimes(1);

    provider.use(pinB, adapterC);
    await expect(provider.billingProjection()).resolves.toMatchObject({
      payer: { id: 'user-c' },
    });
    expect(reads['user-c']).toHaveBeenCalledTimes(1);

    const pinC = billingPin('user-c', 'cloudflare');
    f.sqlite
      .prepare("UPDATE allocation SET provider_pin = ? WHERE id = 'current'")
      .run(JSON.stringify(pinC));
    const restoredReads = vi.fn(async () => providerProjection('user-c', true));
    const restoredAdapter = {
      ...adapter('restored'),
      getBillingProjection: restoredReads,
    } as unknown as ProviderAdapter;
    const restored = f.runtime(() => restoredAdapter);
    await restored.bind(pinC, restoredAdapter);
    await restored.billingProjection();
    const nextPin = billingPin('user-a', 'cloudflare-containers');
    f.sqlite
      .prepare("UPDATE allocation SET provider_pin = ? WHERE id = 'current'")
      .run(JSON.stringify(nextPin));
    await restored.restore();
    await restored.billingProjection();
    expect(restoredReads).toHaveBeenCalledTimes(2);
  });

  it('invalidates on allocation identity or lifecycle-kind changes, not activity updates', async () => {
    const f = await fixture();
    const getBillingProjection = vi.fn(async () => providerProjection('user-1'));
    const built = { ...adapter('containers'), getBillingProjection } as unknown as ProviderAdapter;
    const provider = f.runtime(() => built);
    await provider.bind(billingPin('user-1'), built);

    await provider.billingProjection();
    await provider.billingProjection();
    expect(getBillingProjection).toHaveBeenCalledTimes(1);

    f.sqlite.prepare("UPDATE allocation SET last_activity_at = ? WHERE id = 'current'").run(123);
    await provider.billingProjection();
    expect(getBillingProjection).toHaveBeenCalledTimes(1);

    f.sqlite.prepare("UPDATE allocation SET state = 'connected' WHERE id = 'current'").run();
    await provider.billingProjection();
    expect(getBillingProjection).toHaveBeenCalledTimes(2);

    f.sqlite.prepare("UPDATE allocation SET allocation_id = 'alloc-2' WHERE id = 'current'").run();
    await provider.billingProjection();
    expect(getBillingProjection).toHaveBeenCalledTimes(3);
  });

  it('drops and fences an in-flight projection when the pin is replaced', async () => {
    const f = await fixture();
    const oldRead = deferred<ProviderBillingProjection>();
    const oldAdapter = {
      ...adapter('old'),
      getBillingProjection: vi.fn(() => oldRead.promise),
    } as unknown as ProviderAdapter;
    const newRead = vi.fn(async () => providerProjection('user-b', true));
    const newAdapter = {
      ...adapter('new'),
      getBillingProjection: newRead,
    } as unknown as ProviderAdapter;
    const provider = f.runtime(next => (next.provider === 'aws-ec2' ? newAdapter : oldAdapter));
    await provider.bind(billingPin('user-a'), oldAdapter);

    const stale = provider.billingProjection();
    await flushMicrotasks();
    expect(oldAdapter.getBillingProjection).toHaveBeenCalledTimes(1);

    await provider.bind(billingPin('user-b', 'aws-ec2'), newAdapter);
    const fresh = provider.billingProjection();
    await flushMicrotasks();
    expect(newRead).toHaveBeenCalledTimes(1);

    oldRead.resolve(providerProjection('user-a', false));
    await expect(stale).resolves.toBeNull();
    await expect(fresh).resolves.toMatchObject({
      payer: { id: 'user-b' },
      blocked: true,
    });

    await expect(provider.billingProjection()).resolves.toMatchObject({
      payer: { id: 'user-b' },
    });
    expect(newRead).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer in-flight read when an invalidated read times out and rejects late', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const oldRead = deferred<ProviderBillingProjection>();
    const oldProviderRead = vi.fn(() => oldRead.promise);
    const oldAdapter = {
      ...adapter('old'),
      getBillingProjection: oldProviderRead,
    } as unknown as ProviderAdapter;
    const newRead = deferred<ProviderBillingProjection>();
    const newProviderRead = vi.fn(() => newRead.promise);
    const newAdapter = {
      ...adapter('new'),
      getBillingProjection: newProviderRead,
    } as unknown as ProviderAdapter;
    const provider = f.runtime(next => (next.provider === 'aws-ec2' ? newAdapter : oldAdapter));
    await provider.bind(billingPin('user-a'), oldAdapter);

    const stale = provider.billingProjection();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1_500);
    await provider.bind(billingPin('user-b', 'aws-ec2'), newAdapter);
    const fresh = provider.billingProjection();
    await flushMicrotasks();
    expect(newProviderRead).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BILLING_PROJECTION_TIMEOUT_MS - 1_500);
    await expect(stale).resolves.toBeNull();
    oldRead.reject(new Error('late rejection'));
    await flushMicrotasks();

    const joined = provider.billingProjection();
    await flushMicrotasks();
    expect(newProviderRead).toHaveBeenCalledTimes(1);

    newRead.resolve(providerProjection('user-b', true));
    await expect(fresh).resolves.toMatchObject({
      payer: { id: 'user-b' },
      blocked: true,
    });
    await expect(joined).resolves.toMatchObject({
      payer: { id: 'user-b' },
      blocked: true,
    });
    await expect(provider.billingProjection()).resolves.toMatchObject({
      payer: { id: 'user-b' },
    });
    expect(newProviderRead).toHaveBeenCalledTimes(1);
  });
});

describe('provider stop diagnostics', () => {
  it('attributes a rejected provider stop with bounded sanitized fields', async () => {
    const rawMessage = `provider stop rejected: ${'x'.repeat(200)}`;
    const expectedCause = `provider_stop_rejected:_${'x'.repeat(200)}`.slice(0, 128);
    const { fields, dispatch } = await runFailureStop(async () => {
      throw new RangeError(rawMessage);
    });

    const records = stopOriginFields(fields);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      diagnosticEvent: 'stop_origin',
      origin: 'ladder',
      allocationName: SANDBOX_ID,
      allocationId: 'current',
      stopAttempt: 1,
      confirmed: false,
      errorName: 'RangeError',
      cause: expectedCause,
    });
    expect(records[0]?.cause).toHaveLength(128);
    expect(String(records[0]?.cause)).not.toBe(rawMessage);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'stop-result',
        allocationId: 'current',
        stopAttempt: 1,
        confirmed: false,
      })
    );
  });

  it('attributes a provider stop timeout and keeps the stop unconfirmed', async () => {
    vi.useFakeTimers();
    const { fields, dispatch } = await runFailureStop(() => new Promise<'terminal'>(() => {}), {
      timeoutMs: 25,
      advanceMs: 25,
    });

    const records = stopOriginFields(fields);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      diagnosticEvent: 'stop_origin',
      origin: 'ladder',
      allocationName: SANDBOX_ID,
      allocationId: 'current',
      stopAttempt: 1,
      confirmed: false,
      errorName: 'Error',
      cause: 'Sandbox_stop_timed_out',
    });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'stop-result', confirmed: false })
    );
  });

  it('keeps the successful stop diagnostic free of failure attribution', async () => {
    const { fields } = await runFailureStop(async () => 'terminal' as const);

    const records = stopOriginFields(fields);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      diagnosticEvent: 'stop_origin',
      origin: 'ladder',
      allocationName: SANDBOX_ID,
      allocationId: 'current',
      stopAttempt: 1,
      confirmed: true,
    });
    expect(records[0]).not.toHaveProperty('errorName');
    expect(records[0]).not.toHaveProperty('cause');
  });
});
