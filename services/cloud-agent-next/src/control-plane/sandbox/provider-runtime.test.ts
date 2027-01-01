import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { logger } from '../../logger.js';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import migrations from './drizzle/migrations.js';
import type { Platform } from './platform.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { createProviderRuntime, runProviderStop } from './provider-runtime.js';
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

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kv = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => kv.get(key),
    put: async (key: string, value: unknown) => {
      kv.set(key, value);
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
  } as unknown as DurableObjectStorage;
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
