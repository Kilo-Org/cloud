import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as DiagnosticsModule from '../../sandbox-control/diagnostics.js';
import type * as DownloadedStartupModule from '../../sandbox-control/downloaded-startup.js';
import { ProviderCreationError, type ProviderAdapter } from '../../sandbox-control/provider.js';
import {
  COMPUTE_ADMISSION_TIMEOUT_MS,
  CONTROL_PLANE_TIMERS,
  FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS,
} from '../../shared/control-plane-timers.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import migrations from './drizzle/migrations.js';
import { createSqliteStorage } from './sqlite-test-storage.js';
import { createLaunchState, ensureCompute, runCreate, trackRetainedWorkspace } from './launch.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { dispatchProviderPin } from './provider-pin.js';
import { BILLING_PROJECTION_TIMEOUT_MS, createProviderRuntime } from './provider-runtime.js';
import { runDeliver } from './route-prepare.js';
import { createSessionPeers } from './session-peers.js';
import {
  computeAdmissionTimeoutMs,
  previewWorkspaceComputeAdmission,
  workspaceComputeAdmission,
} from './workspace-lease.js';
import { adoptWorkspaceSpec, beginWorkspacePrepare } from './workspace-spec.js';
import { readWorkspaceSnapshotAllocation } from './workspace-snapshot.js';

const diagnosticsLog = vi.hoisted(() => vi.fn());
const downloadedStartupMock = vi.hoisted(() =>
  vi.fn(async (_input: Parameters<typeof DownloadedStartupModule.downloadedStartup>[0]) => ({
    argv: [] as readonly string[],
  }))
);

vi.mock('../../sandbox-control/diagnostics.js', async importOriginal => ({
  ...(await importOriginal<typeof DiagnosticsModule>()),
  logControlDiagnostic: diagnosticsLog,
}));

vi.mock('../../sandbox-control/downloaded-startup.js', async importOriginal => ({
  ...(await importOriginal<typeof DownloadedStartupModule>()),
  downloadedStartup: downloadedStartupMock,
}));

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

const FAULT_SEED = 0x5eed1234;
const CALLER_TIMEOUT_MS = 25 + (FAULT_SEED & 0x7);
const SANDBOX_ID = 'sbx-000000000000000000000000000000000000000000000000';
const ALLOCATION_ID = '00000000-0000-4000-8000-000000000001';
const WORKSPACE_ID = 'worktree_00000000-0000-4000-8000-000000000001';
const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';

function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = realSetTimeout(() => reject(new Error(`Promise did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) realClearTimeout(timer);
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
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

function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };
}

async function sqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kvStore = new Map<string, unknown>();
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  const storage = createSqliteStorage(sqlite, {
    kvStore,
    onExec: (sql, params) => statements.push({ sql, params }),
  });
  const db = drizzle(storage);
  await migrate(db, migrations);
  return { db, sqlite, kvStore, kv: storage.kv, storage, statements };
}

function workspaceSpec(factoryGrantId?: string) {
  return {
    mode: 'blank' as const,
    directory: '/workspace',
    owner: { userId: 'user-1', orgId: null },
    provider: 'kilo-managed' as const,
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user' as const, id: 'user-1' },
    placement: {},
    repositories: [],
    environment: null,
    environmentSetupCommandCount: 0,
    environmentId: null,
    profileId: null,
    label: null,
    idleTimeoutMs: null,
    ...(factoryGrantId === undefined ? {} : { factoryGrantId }),
  };
}

function seedWorkspace(db: ReturnType<typeof drizzle>, options: { factoryGrantId?: string } = {}) {
  return adoptWorkspaceSpec(db, {
    workspaceId: WORKSPACE_ID,
    contract: 'sandbox_v1',
    origin: null,
    spec: workspaceSpec(options.factoryGrantId),
  });
}

function workspaceSpecSelectCount(statements: { sql: string }[]): number {
  return statements.filter(
    ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?workspace_spec"?\b/i.test(sql)
  ).length;
}

function admissionPlatform() {
  return {
    sandboxId: SANDBOX_ID,
    env: () => ({}),
  } as never;
}

function connectedState(): AllocationState {
  return {
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: ALLOCATION_ID,
    providerRef: 'provider-ref-1',
  };
}

beforeEach(() => {
  diagnosticsLog.mockClear();
  downloadedStartupMock.mockClear();
});

describe('workspace compute admission deadlines', () => {
  it('bounds a stalled owners.lease.admit behind a single caller deadline', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<never>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(() => stalled.promise),
      },
      allocation: { read: vi.fn(async () => connectedState()) },
      provider: { adapter: () => ({}) },
    };
    const started = Date.now();

    const result = await settleWithin(
      workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        Date.now() + CALLER_TIMEOUT_MS
      ),
      1_000
    );

    expect(result).toEqual({
      ok: false,
      reason: 'entitlement_check_unavailable',
      retryable: true,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(diagnosticsLog).toHaveBeenCalledWith(
      'sandbox_v1_compute_refused',
      expect.objectContaining({ reason: 'entitlement_check_unavailable' }),
      'warn'
    );
  });

  it('propagates non-timeout owners.lease.admit exceptions unchanged', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const failure = new Error('admission dependency rejected');
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(async () => {
          throw failure;
        }),
      },
      allocation: { read: vi.fn(async () => connectedState()) },
      provider: { adapter: () => ({}) },
    };

    await expect(
      workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        Date.now() + 1_000
      )
    ).rejects.toBe(failure);
  });

  it('bounds a stalled billing projection read and degrades to unavailable', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<never>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(async () => ({
          ok: true as const,
          freshAdmission: { policy: 'charged' as const, admitted: true as const },
        })),
      },
      allocation: { read: vi.fn(async () => connectedState()) },
      provider: { adapter: () => ({ getBillingProjection: () => stalled.promise }) },
    };
    const started = Date.now();

    const result = await settleWithin(
      workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        Date.now() + CALLER_TIMEOUT_MS
      ),
      1_000
    );

    expect(result).toEqual({
      ok: false,
      reason: 'billing_generation_unavailable',
      retryable: true,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(owners.lease.recordBillingAdmission).not.toHaveBeenCalled();
    expect(diagnosticsLog).toHaveBeenCalledWith(
      'sandbox_v1_billing_generation_unavailable',
      expect.objectContaining({ phase: 'record' }),
      'warn'
    );
  });

  it('bounds a stalled allocation read by the remaining shared deadline without recording admission', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<AllocationState>();
    const admitGate = deferred<{
      ok: true;
      freshAdmission: { policy: 'charged'; admitted: true };
    }>();
    const admitDelay = Math.floor(CALLER_TIMEOUT_MS / 2);
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(() => admitGate.promise),
      },
      allocation: { read: vi.fn(() => stalled.promise) },
      provider: {
        adapter: () => ({
          getBillingProjection: async () => ({
            sandboxClassName: 'SandboxContainersStandard3' as const,
            blocked: false,
            admittedGeneration: 'generation-1',
          }),
        }),
      },
    };
    vi.useFakeTimers();
    try {
      const started = Date.now();
      const callerDeadlineAt = started + CALLER_TIMEOUT_MS;
      const admission = workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        callerDeadlineAt
      );
      let settled = false;
      void admission.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      await vi.advanceTimersByTimeAsync(admitDelay);
      admitGate.resolve({
        ok: true,
        freshAdmission: { policy: 'charged', admitted: true },
      });
      await flushMicrotasks();
      expect(owners.allocation.read).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(CALLER_TIMEOUT_MS - admitDelay - 1);
      await flushMicrotasks();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await expect(admission).resolves.toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
      expect(Date.now()).toBe(callerDeadlineAt);
      expect(owners.lease.recordBillingAdmission).not.toHaveBeenCalled();
      expect(diagnosticsLog).toHaveBeenCalledWith(
        'sandbox_v1_compute_refused',
        expect.objectContaining({ reason: 'entitlement_check_unavailable' }),
        'warn'
      );

      stalled.resolve(connectedState());
      await flushMicrotasks();
      expect(owners.lease.recordBillingAdmission).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps a stalled allocation read at the factory admission bound when the caller deadline is later', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db, { factoryGrantId: '00000000-0000-4000-8000-000000000002' });
    const stalled = deferred<AllocationState>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(async () => ({
          ok: true as const,
          freshAdmission: { policy: 'charged' as const, admitted: true as const },
        })),
      },
      allocation: { read: vi.fn(() => stalled.promise) },
      provider: {
        adapter: () => ({
          getBillingProjection: async () => ({
            sandboxClassName: 'SandboxContainersStandard3' as const,
            blocked: false,
            admittedGeneration: 'generation-1',
          }),
        }),
      },
    };
    vi.useFakeTimers();
    try {
      const started = Date.now();
      const admission = workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        started + 60_000
      );
      let settled = false;
      void admission.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      await vi.advanceTimersByTimeAsync(FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS - 1);
      await flushMicrotasks();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await expect(admission).resolves.toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
      expect(Date.now()).toBe(started + FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS);
      expect(owners.lease.recordBillingAdmission).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('absorbs a late rejection from a timed-out allocation read', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<AllocationState>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(async () => ({
          ok: true as const,
          freshAdmission: { policy: 'charged' as const, admitted: true as const },
        })),
      },
      allocation: { read: vi.fn(() => stalled.promise) },
      provider: {
        adapter: () => ({
          getBillingProjection: async () => ({
            sandboxClassName: 'SandboxContainersStandard3' as const,
            blocked: false,
            admittedGeneration: 'generation-1',
          }),
        }),
      },
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers();
    try {
      const admission = workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        Date.now() + CALLER_TIMEOUT_MS
      );
      let settled = false;
      void admission.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await vi.advanceTimersByTimeAsync(CALLER_TIMEOUT_MS);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await expect(admission).resolves.toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
      stalled.reject(new Error('late allocation failure'));
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks();
      expect(unhandled).toEqual([]);
      expect(owners.lease.recordBillingAdmission).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('shares one caller deadline across the projection read and admission', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<never>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => ({
          allocationId: ALLOCATION_ID,
          admitted: true as const,
          policy: 'charged' as const,
          billingGeneration: 'generation-1',
        })),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(() => stalled.promise),
      },
      allocation: { read: vi.fn(async () => connectedState()) },
      provider: {
        adapter: () => ({
          getBillingProjection: async () => {
            await new Promise(resolve => setTimeout(resolve, CALLER_TIMEOUT_MS * 2));
            return {
              sandboxClassName: 'SandboxContainersStandard3' as const,
              blocked: false,
              admittedGeneration: 'generation-1',
            };
          },
        }),
      },
    };
    vi.useFakeTimers();
    try {
      const started = Date.now();
      const callerDeadlineAt = started + CALLER_TIMEOUT_MS * 4;
      const admission = workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        callerDeadlineAt
      );
      let settled = false;
      void admission.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      await vi.advanceTimersByTimeAsync(CALLER_TIMEOUT_MS * 2 - 1);
      expect(owners.lease.admit).not.toHaveBeenCalled();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(owners.lease.admit).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(CALLER_TIMEOUT_MS * 2 - 1);
      await flushMicrotasks();
      expect(settled).toBe(false);
      expect(Date.now()).toBe(callerDeadlineAt - 1);

      await vi.advanceTimersByTimeAsync(1);
      await expect(admission).resolves.toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
      expect(settled).toBe(true);
      expect(Date.now()).toBe(callerDeadlineAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps a stalled factory renewal projection to billing_generation_unavailable once', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db, { factoryGrantId: '00000000-0000-4000-8000-000000000002' });
    const stalled = deferred<never>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => ({
          allocationId: ALLOCATION_ID,
          admitted: true as const,
          policy: 'charged' as const,
          billingGeneration: 'generation-1',
        })),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(
          async (input: {
            loadRecordedAdmission?: () => Promise<
              { admitted: true; policy: 'charged'; billingGeneration: string } | 'unavailable'
            >;
          }) => {
            await Promise.resolve();
            const recorded = await input.loadRecordedAdmission?.();
            return recorded === 'unavailable'
              ? {
                  ok: false as const,
                  reason: 'billing_generation_unavailable',
                  retryable: true as const,
                }
              : { ok: true as const };
          }
        ),
      },
      allocation: { read: vi.fn(async () => connectedState()) },
      provider: { adapter: () => ({ getBillingProjection: () => stalled.promise }) },
    };
    vi.useFakeTimers();
    try {
      const admission = workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        Date.now() + CALLER_TIMEOUT_MS
      );
      let settled = false;
      void admission.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      await vi.advanceTimersByTimeAsync(CALLER_TIMEOUT_MS - 1);
      await flushMicrotasks();
      expect(settled).toBe(false);
      expect(diagnosticsLog).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await expect(admission).resolves.toEqual({
        ok: false,
        reason: 'billing_generation_unavailable',
        retryable: true,
      });
      expect(settled).toBe(true);
      expect(owners.lease.admit).toHaveBeenCalledTimes(1);
      expect(diagnosticsLog).toHaveBeenCalledTimes(1);
      expect(diagnosticsLog).toHaveBeenCalledWith(
        'sandbox_v1_billing_generation_unavailable',
        expect.objectContaining({ phase: 'renewal' }),
        'warn'
      );

      stalled.reject(new Error('late projection failure'));
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(0);
      expect(diagnosticsLog).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('abandons a factory billing read that starts after the admission deadline', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db, { factoryGrantId: '00000000-0000-4000-8000-000000000002' });
    const gate = deferred<void>();
    const getBillingProjection = vi.fn(() => deferred<never>().promise);
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => ({
          allocationId: ALLOCATION_ID,
          admitted: true as const,
          policy: 'charged' as const,
          billingGeneration: 'generation-1',
        })),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(
          async (input: {
            loadRecordedAdmission?: () => Promise<
              { admitted: true; policy: 'charged'; billingGeneration: string } | 'unavailable'
            >;
          }) => {
            await gate.promise;
            const recorded = await input.loadRecordedAdmission?.();
            return recorded === 'unavailable'
              ? {
                  ok: false as const,
                  reason: 'billing_generation_unavailable',
                  retryable: true as const,
                }
              : { ok: true as const };
          }
        ),
      },
      allocation: { read: vi.fn(async () => connectedState()) },
      provider: { adapter: () => ({ getBillingProjection }) },
    };
    vi.useFakeTimers();
    try {
      const admission = workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        Date.now() + CALLER_TIMEOUT_MS
      );
      await vi.advanceTimersByTimeAsync(CALLER_TIMEOUT_MS);
      await expect(admission).resolves.toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
      expect(diagnosticsLog).toHaveBeenCalledTimes(1);
      expect(diagnosticsLog).toHaveBeenCalledWith(
        'sandbox_v1_compute_refused',
        expect.objectContaining({ reason: 'entitlement_check_unavailable' }),
        'warn'
      );

      gate.resolve();
      await flushMicrotasks();
      expect(owners.lease.admit).toHaveBeenCalledTimes(1);
      expect(getBillingProjection).not.toHaveBeenCalled();
      expect(diagnosticsLog).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds previewWorkspaceComputeAdmission with the caller deadline', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<never>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(() => stalled.promise),
      },
      provider: { adapter: () => ({}) },
    };
    const started = Date.now();

    const result = await settleWithin(
      previewWorkspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        Date.now() + CALLER_TIMEOUT_MS
      ),
      1_000
    );

    expect(result).toEqual({
      ok: false,
      reason: 'entitlement_check_unavailable',
      retryable: true,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('absorbs a late rejection from an admission call skipped by an expired deadline', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<never>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(() => stalled.promise),
      },
      allocation: { read: vi.fn(async () => connectedState()) },
      provider: { adapter: () => ({}) },
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const result = await settleWithin(
        workspaceComputeAdmission(
          admissionPlatform(),
          f.db,
          owners as never,
          ALLOCATION_ID,
          Date.now() - 1
        ),
        1_000
      );
      expect(result).toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
      expect(owners.lease.admit).toHaveBeenCalledTimes(1);
      stalled.reject(new Error('late admission failure'));
      await new Promise(resolve => realSetTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('uses the factory bound for factory workspaces', async () => {
    const nonFactory = await sqliteFixture();
    seedWorkspace(nonFactory.db);
    const factory = await sqliteFixture();
    seedWorkspace(factory.db, { factoryGrantId: '00000000-0000-4000-8000-000000000002' });

    expect(computeAdmissionTimeoutMs(nonFactory.db as never)).toBe(COMPUTE_ADMISSION_TIMEOUT_MS);
    expect(computeAdmissionTimeoutMs(factory.db as never)).toBe(10_000);
  });

  it('caps a stalled non-factory admission at its internal bound when the caller deadline is later', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<never>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(() => stalled.promise),
      },
      allocation: { read: vi.fn(async () => connectedState()) },
      provider: { adapter: () => ({}) },
    };
    vi.useFakeTimers();
    let settled = false;
    try {
      const admission = workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        Date.now() + 60_000
      );
      void admission.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await flushMicrotasks();
      expect(owners.lease.admit).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(COMPUTE_ADMISSION_TIMEOUT_MS - 1);
      await flushMicrotasks();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await expect(settleWithin(admission, 1_000)).resolves.toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
    } finally {
      if (!settled) vi.clearAllTimers();
      stalled.resolve(undefined as never);
      await flushMicrotasks();
      vi.useRealTimers();
    }
  });

  it('caps a stalled factory admission at its longer internal bound when the caller deadline is later', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db, { factoryGrantId: '00000000-0000-4000-8000-000000000002' });
    const stalled = deferred<never>();
    const owners = {
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(() => stalled.promise),
      },
      allocation: { read: vi.fn(async () => connectedState()) },
      provider: { adapter: () => ({}) },
    };
    vi.useFakeTimers();
    let settled = false;
    try {
      const admission = workspaceComputeAdmission(
        admissionPlatform(),
        f.db,
        owners as never,
        ALLOCATION_ID,
        Date.now() + 60_000
      );
      void admission.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await flushMicrotasks();
      expect(owners.lease.admit).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS - 1);
      await flushMicrotasks();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await expect(settleWithin(admission, 1_000)).resolves.toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
    } finally {
      if (!settled) vi.clearAllTimers();
      stalled.resolve(undefined as never);
      await flushMicrotasks();
      vi.useRealTimers();
    }
  });
});

describe('sandbox serial queue and launch window resilience', () => {
  it('releases the serial queue after a stalled admission in ensureCompute', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<never>();
    const enqueue = serialQueue();
    const owners = {
      allocation: { read: vi.fn(async () => initialAllocationState()) },
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(() => stalled.promise),
      },
      stop: { factoryGrantDenied: () => false, inFlight: () => false },
      provider: { adapter: () => ({}) },
    };
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({}),
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      enqueue,
      reschedule: vi.fn(async () => {}),
    } as never;

    const ensure = ensureCompute(platform, f.db, owners as never, {} as never);
    const followUp = enqueue(async () => 'alarm-processed');
    let followUpRan = false;
    void followUp.then(() => {
      followUpRan = true;
    });

    await expect(settleWithin(ensure, 5_000)).rejects.toMatchObject({
      name: 'WorkspaceStartRefusal',
      refusal: {
        code: 'compute_admission_unavailable',
        retryable: true,
      },
    });
    await expect(settleWithin(followUp, 1_000)).resolves.toBe('alarm-processed');
    expect(followUpRan).toBe(true);
  });

  it('fails create at an earlier create deadline when admission stalls', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    f.sqlite
      .prepare('INSERT INTO scope_grants (id, grant) VALUES (?, ?)')
      .run('scope-preparing', '{"scopeId":"scope-preparing"}');
    f.sqlite
      .prepare(
        `INSERT INTO routes
          (session_id, spec, grant, credential_source, state, attempt_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        SESSION_ID,
        JSON.stringify({
          sessionId: SESSION_ID,
          kiloSessionId: 'ses_1',
          directory: '/workspace',
          attemptId: 'attempt-1',
        }),
        'scope-preparing',
        JSON.stringify({
          userId: 'user-1',
          kiloSessionId: 'ses_1',
          kiloToken: 'not-a-real-token',
          runtimeCredentialKind: 'bot-runtime',
        }),
        'preparing',
        'attempt-1',
        1
      );
    f.statements.length = 0;
    const enqueue = serialQueue();
    const stalled = deferred<never>();
    const admissionStarted = deferred<void>();
    const admit = vi.fn(() => {
      admissionStarted.resolve(undefined);
      return stalled.promise;
    });
    const create = vi.fn(async () => ({ providerRef: 'provider-ref-1' }));
    const adapter = { create } as unknown as ProviderAdapter;
    const pin: StoredProviderPin = {
      provider: 'cloudflare-containers',
      allocationName: SANDBOX_ID,
      configuration: { provider: 'cloudflare-containers' },
      billing: null,
      containment: null,
    };
    vi.useFakeTimers();
    const creating: AllocationState = {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: ALLOCATION_ID,
      createDeadlineAt: Date.now() + 500,
      createAttempt: 1,
    };
    const failCreation = vi.fn(async () => {});
    const dispatch = vi.fn(async () => connectedState());
    const launch = createLaunchState();
    const owners = {
      allocation: { read: vi.fn(async () => creating) },
      launch,
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit,
      },
      provider: {
        pin: () => pin,
        adapter: () => adapter,
        harness: async () => 'kilo2',
        containment: () => ({}),
        setHarness: (harness: string) => ({ runtime_harness: harness }),
        allocationName: () => SANDBOX_ID,
        stopRef: vi.fn(),
        kind: () => 'cloudflare-containers',
        leaseMs: () => 60_000,
        durable: () => false,
        build: vi.fn(),
        bind: vi.fn(),
      },
      wrapper: {
        expect: (hash: string) => ({ credential_hash: hash }),
        expected: async () => undefined,
      },
      prepare: { authorizes: () => false, dispatching: () => false },
      teardown: { retained: () => undefined, releaseStarted: () => false },
      routes: {
        context: () => ({ db: f.db, now: () => Date.now() }),
        sendPrepare: vi.fn(),
        failCreation,
        failCreationNow: vi.fn(async () => {}),
      },
      stop: {
        inFlight: () => false,
        factoryGrantDenied: () => false,
        read: async () => ({}),
      },
      workspace: { networkSecretGrants: () => [] },
      pending: {},
      snapshots: {},
    } as never;
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({
        WORKER_URL: 'https://worker.example.test',
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: 'descriptor',
        RUNTIME_STARTUP_MODE: 'downloaded',
        NATIVE_RUNTIME_IMAGE: 'runtime-free',
        NEXTAUTH_SECRET: 'test-signing-secret',
      }),
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      waitUntil: vi.fn(),
      enqueue,
      dispatch,
      reschedule: vi.fn(async () => {}),
      armBy: vi.fn(async () => {}),
    } as never;
    let settled = false;
    try {
      const createPromise = runCreate(platform, f.storage, f.db as never, owners, ALLOCATION_ID);
      void createPromise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await settleWithin(admissionStarted.promise, 1_000);
      await vi.advanceTimersByTimeAsync(499);
      await flushMicrotasks();
      expect(settled).toBe(false);
      expect(launch.busy()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await expect(settleWithin(createPromise, 1_000)).resolves.toBeUndefined();
      expect(create).not.toHaveBeenCalled();
      expect(launch.busy()).toBe(false);
      expect(failCreation).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'create-failed', allocationId: ALLOCATION_ID })
      );
      const followUp = enqueue(async () => 'create-failure-processed');
      await expect(settleWithin(followUp, 1_000)).resolves.toBe('create-failure-processed');
      const routeSelects = f.statements.filter(
        ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?routes"?/i.test(sql)
      );
      expect(routeSelects.length).toBeGreaterThan(0);
      expect(routeSelects.every(({ sql }) => /\bwhere\b/i.test(sql))).toBe(true);
      expect(
        f.statements.filter(
          ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?scope_grants"?/i.test(sql)
        )
      ).toHaveLength(0);
    } finally {
      if (!settled) vi.clearAllTimers();
      stalled.resolve(undefined as never);
      await flushMicrotasks();
      vi.useRealTimers();
    }
  });

  it('maps an account read outage during create admission to billing_unavailable', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const enqueue = serialQueue();
    const create = vi.fn(async () => ({ providerRef: 'provider-ref-1' }));
    const adapter = { create } as unknown as ProviderAdapter;
    const pin: StoredProviderPin = {
      provider: 'cloudflare-containers',
      allocationName: SANDBOX_ID,
      configuration: { provider: 'cloudflare-containers' },
      billing: {
        sandboxId: SANDBOX_ID,
        subject: { type: 'user', id: 'user-1' },
        actor: { type: 'user', id: 'user-1' },
        workspaceId: WORKSPACE_ID,
        metadata: { origin: 'sandbox-v1' },
      },
      containment: null,
    };
    const creating: AllocationState = {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: ALLOCATION_ID,
      createDeadlineAt: Date.now() + 60_000,
      createAttempt: 1,
    };
    const failCreation = vi.fn(async () => {});
    const dispatch = vi.fn(async () => creating);
    const owners = {
      allocation: { read: vi.fn(async () => creating) },
      launch: createLaunchState(),
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(
          async (input: { accountAdmission?: { read(userId: string): Promise<unknown> } }) => {
            try {
              await input.accountAdmission?.read('user-1');
            } catch {
              // The shared account read records the failed user for refusal mapping.
            }
            return {
              ok: false as const,
              reason: 'account_check_unavailable',
              retryable: true as const,
            };
          }
        ),
      },
      provider: {
        pin: () => pin,
        adapter: () => adapter,
        harness: async () => 'kilo2',
        containment: () => ({}),
        setHarness: (harness: string) => ({ runtime_harness: harness }),
        allocationName: () => SANDBOX_ID,
        stopRef: vi.fn(),
        kind: () => 'cloudflare-containers',
        leaseMs: () => 60_000,
        durable: () => false,
        build: vi.fn(),
        bind: vi.fn(),
      },
      wrapper: {
        expect: (hash: string) => ({ credential_hash: hash }),
        expected: async () => undefined,
      },
      prepare: { authorizes: () => false, dispatching: () => false },
      teardown: { retained: () => undefined, releaseStarted: () => false },
      routes: {
        context: () => ({}),
        sendPrepare: vi.fn(),
        failCreation,
        failCreationNow: vi.fn(async () => {}),
      },
      stop: {
        inFlight: () => false,
        factoryGrantDenied: () => false,
        read: async () => ({}),
      },
      workspace: { networkSecretGrants: () => [] },
      pending: {},
      snapshots: {},
    } as never;
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({
        WORKER_URL: 'https://worker.example.test',
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: 'descriptor',
        RUNTIME_STARTUP_MODE: 'downloaded',
        NATIVE_RUNTIME_IMAGE: 'runtime-free',
        NEXTAUTH_SECRET: 'fixture-value',
      }),
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      waitUntil: vi.fn(),
      enqueue,
      dispatch,
      reschedule: vi.fn(async () => {}),
      armBy: vi.fn(async () => {}),
    } as never;

    await expect(
      settleWithin(runCreate(platform, f.storage, f.db as never, owners, ALLOCATION_ID), 1_000)
    ).resolves.toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(failCreation).toHaveBeenCalledWith(ALLOCATION_ID, false, 'billing_unavailable');
    expect(dispatch).not.toHaveBeenCalled();
    await new Promise(resolve => realSetTimeout(resolve, 300));
  });

  it('keeps the meter retry deadline when an exact-stop create failure has no live demand', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db, { factoryGrantId: '00000000-0000-4000-8000-000000000002' });
    const enqueue = serialQueue();
    const create = vi.fn(async () => {
      throw new ProviderCreationError('meter_unavailable');
    });
    const adapter = { create } as unknown as ProviderAdapter;
    const pin: StoredProviderPin = {
      provider: 'cloudflare-containers',
      allocationName: SANDBOX_ID,
      configuration: { provider: 'cloudflare-containers' },
      billing: null,
      containment: null,
    };
    const creating: AllocationState = {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: ALLOCATION_ID,
      createDeadlineAt: Date.now() + 60_000,
      createAttempt: 1,
    };
    const dispatch = vi.fn(async (_event: { type: string; retryDeadlineAt?: number }) => creating);
    const owners = {
      allocation: { read: vi.fn(async () => creating) },
      launch: createLaunchState(),
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(async () => ({
          ok: true as const,
          freshAdmission: { policy: 'charged' as const, admitted: true as const },
        })),
      },
      provider: {
        pin: () => pin,
        adapter: () => adapter,
        harness: async () => 'kilo2',
        containment: () => ({}),
        setHarness: (harness: string) => ({ runtime_harness: harness }),
        allocationName: () => SANDBOX_ID,
        stopRef: vi.fn(),
        kind: () => 'cloudflare-containers',
        leaseMs: () => 60_000,
        durable: () => false,
        build: vi.fn(),
        bind: vi.fn(),
      },
      wrapper: {
        expect: () => ({}),
        expected: async () => undefined,
      },
      prepare: { authorizes: () => false, dispatching: () => false },
      teardown: { retained: () => undefined, releaseStarted: () => false },
      routes: {
        context: () => ({ db: f.db, now: () => Date.now() }),
        sendPrepare: vi.fn(),
        failCreation: vi.fn(async () => {}),
        failCreationNow: vi.fn(async () => {}),
      },
      stop: {
        inFlight: () => false,
        factoryGrantDenied: () => false,
        read: async () => ({}),
      },
      pending: {},
      snapshots: {},
    } as never;
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({
        WORKER_URL: 'https://worker.example.test',
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: 'descriptor',
        RUNTIME_STARTUP_MODE: 'downloaded',
        NATIVE_RUNTIME_IMAGE: 'runtime-free',
        NEXTAUTH_SECRET: 'fixture-value',
      }),
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      waitUntil: vi.fn(),
      enqueue,
      dispatch,
      reschedule: vi.fn(async () => {}),
      armBy: vi.fn(async () => {}),
    } as never;
    const startedAt = Date.now();

    await expect(
      settleWithin(runCreate(platform, f.storage, f.db as never, owners, ALLOCATION_ID), 1_000)
    ).resolves.toBeUndefined();
    expect(create).toHaveBeenCalledOnce();
    const savedDeadline = f.kvStore.get('native_billing_admission_deadline') as
      | { deadlineAt: number }
      | undefined;
    expect(savedDeadline?.deadlineAt).toBeGreaterThan(startedAt);
    const failed = dispatch.mock.calls
      .map(([event]) => event)
      .find(event => event.type === 'create-failed');
    expect(failed).toBeDefined();
    expect(failed?.retryDeadlineAt).toBe(savedDeadline?.deadlineAt);
  });

  it('aborts a timed-out launch preflight and runs a fresh preflight on the next launch', async () => {
    const f = await sqliteFixture();
    const enqueue = serialQueue();
    const pin: StoredProviderPin = {
      provider: 'cloudflare-containers',
      allocationName: SANDBOX_ID,
      configuration: { provider: 'cloudflare-containers' },
      billing: null,
      containment: null,
    };
    vi.useFakeTimers();
    const creating: AllocationState = {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: ALLOCATION_ID,
      createDeadlineAt: Date.now() + 500,
      createAttempt: 1,
    };
    const create = vi.fn(async () => {
      throw new Error('provider unavailable');
    });
    const adapter = { create } as unknown as ProviderAdapter;
    const failCreation = vi.fn(async () => {});
    const dispatch = vi.fn(async () => connectedState());
    const owners = {
      allocation: { read: vi.fn(async () => creating) },
      launch: createLaunchState(),
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(async () => ({
          ok: true as const,
          freshAdmission: { policy: 'charged' as const, admitted: true as const },
        })),
      },
      provider: {
        pin: () => pin,
        adapter: () => adapter,
        harness: async () => 'kilo2',
        containment: () => ({}),
        setHarness: (harness: string) => ({ runtime_harness: harness }),
        allocationName: () => SANDBOX_ID,
        stopRef: vi.fn(),
        kind: () => 'cloudflare-containers',
        leaseMs: () => 60_000,
        durable: () => false,
        build: vi.fn(),
        bind: vi.fn(),
      },
      wrapper: {
        expect: (hash: string) => ({ credential_hash: hash }),
        expected: async () => undefined,
      },
      prepare: { authorizes: () => false, dispatching: () => false },
      teardown: { retained: () => undefined, releaseStarted: () => false },
      routes: {
        context: () => ({ db: f.db, now: () => Date.now() }),
        sendPrepare: vi.fn(),
        failCreation,
        failCreationNow: vi.fn(async () => {}),
      },
      stop: {
        inFlight: () => false,
        factoryGrantDenied: () => false,
        read: async () => ({}),
      },
      workspace: { networkSecretGrants: () => [] },
      pending: {},
      snapshots: {},
    } as never;
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({
        WORKER_URL: 'https://worker.example.test',
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: 'descriptor',
        RUNTIME_STARTUP_MODE: 'downloaded',
        NATIVE_RUNTIME_IMAGE: 'runtime-free',
        NEXTAUTH_SECRET: 'test-signing-secret',
      }),
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      waitUntil: vi.fn(),
      enqueue,
      dispatch,
      reschedule: vi.fn(async () => {}),
      armBy: vi.fn(async () => {}),
    } as never;

    let firstSignal: AbortSignal | undefined;
    let secondSignal: AbortSignal | undefined;
    downloadedStartupMock.mockImplementationOnce(input => {
      firstSignal = input.signal;
      return new Promise<{ argv: readonly string[] }>(() => {});
    });
    downloadedStartupMock.mockImplementationOnce(async input => {
      secondSignal = input.signal;
      return { argv: [] as readonly string[] };
    });
    try {
      const first = runCreate(platform, f.storage, f.db as never, owners, ALLOCATION_ID);
      await vi.advanceTimersByTimeAsync(500);
      await expect(settleWithin(first, 1_000)).resolves.toBeUndefined();
      expect(firstSignal?.aborted).toBe(true);
      expect(create).not.toHaveBeenCalled();

      creating.createDeadlineAt = Date.now() + 500;
      const second = runCreate(platform, f.storage, f.db as never, owners, ALLOCATION_ID);
      await vi.advanceTimersByTimeAsync(0);
      await expect(settleWithin(second, 1_000)).resolves.toBeUndefined();
      expect(secondSignal).toBeInstanceOf(AbortSignal);
      expect(secondSignal).not.toBe(firstSignal);
      expect(secondSignal?.aborted).toBe(false);
      expect(create).toHaveBeenCalledTimes(1);
      expect(downloadedStartupMock).toHaveBeenCalledTimes(2);
    } finally {
      downloadedStartupMock.mockImplementation(async () => ({ argv: [] as readonly string[] }));
      vi.useRealTimers();
    }
  });

  it('aborts an active launch preflight before a sibling admission refusal starts failure handling', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const enqueue = serialQueue();
    const pin: StoredProviderPin = {
      provider: 'cloudflare-containers',
      allocationName: SANDBOX_ID,
      configuration: { provider: 'cloudflare-containers' },
      billing: null,
      containment: null,
    };
    vi.useFakeTimers();
    const creating: AllocationState = {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: ALLOCATION_ID,
      createDeadlineAt: Date.now() + 60_000,
      createAttempt: 1,
    };
    const create = vi.fn(async () => ({ providerRef: 'provider-ref-1' }));
    const adapter = { create } as unknown as ProviderAdapter;
    const admissionStarted = deferred<void>();
    const admissionGate = deferred<{
      ok: false;
      reason: 'compute_not_entitled';
      retryable: false;
    }>();
    const preflightStarted = deferred<void>();
    const startupGate = deferred<{ argv: readonly string[] }>();
    let preflightSignal: AbortSignal | undefined;
    downloadedStartupMock.mockImplementationOnce(input => {
      preflightSignal = input.signal;
      preflightStarted.resolve(undefined);
      return startupGate.promise;
    });
    let signalAbortedAtFailure: boolean | undefined;
    let launchBusyAtFailure: boolean | undefined;
    const launch = createLaunchState();
    const failCreation = vi.fn(async () => {
      signalAbortedAtFailure = preflightSignal?.aborted;
      launchBusyAtFailure = launch.busy();
    });
    const dispatch = vi.fn(async () => connectedState());
    const owners = {
      allocation: { read: vi.fn(async () => creating) },
      launch,
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(() => {
          admissionStarted.resolve(undefined);
          return admissionGate.promise;
        }),
      },
      provider: {
        pin: () => pin,
        adapter: () => adapter,
        harness: async () => 'kilo2',
        containment: () => ({}),
        setHarness: (harness: string) => ({ runtime_harness: harness }),
        allocationName: () => SANDBOX_ID,
        stopRef: vi.fn(),
        kind: () => 'cloudflare-containers',
        leaseMs: () => 60_000,
        durable: () => false,
        build: vi.fn(),
        bind: vi.fn(),
      },
      wrapper: {
        expected: async () => undefined,
      },
      prepare: { authorizes: () => false, dispatching: () => false },
      teardown: { retained: () => undefined, releaseStarted: () => false },
      routes: {
        context: () => ({ db: f.db, now: () => Date.now() }),
        sendPrepare: vi.fn(),
        failCreation,
        failCreationNow: vi.fn(async () => {}),
      },
      stop: {
        inFlight: () => false,
        factoryGrantDenied: () => false,
        read: async () => ({}),
      },
      pending: {},
      snapshots: {},
    } as never;
    const fixtureEnv: Record<string, unknown> = {
      WORKER_URL: 'https://worker.example.test',
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: 'descriptor',
      RUNTIME_STARTUP_MODE: 'downloaded',
      NATIVE_RUNTIME_IMAGE: 'runtime-free',
    };
    const platformEnv = new Proxy(fixtureEnv, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        if (typeof prop === 'string' && prop.startsWith('NEXTAUTH')) return 'fixture-value';
        return undefined;
      },
    });
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => platformEnv,
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      waitUntil: vi.fn(),
      enqueue,
      dispatch,
      reschedule: vi.fn(async () => {}),
      armBy: vi.fn(async () => {}),
    } as never;
    try {
      const createPromise = runCreate(platform, f.storage, f.db as never, owners, ALLOCATION_ID);
      await settleWithin(preflightStarted.promise, 1_000);
      await settleWithin(admissionStarted.promise, 1_000);
      await flushMicrotasks();
      expect(preflightSignal).toBeInstanceOf(AbortSignal);
      expect(preflightSignal?.aborted).toBe(false);
      expect(launch.busy()).toBe(true);
      expect(create).not.toHaveBeenCalled();

      admissionGate.resolve({
        ok: false,
        reason: 'compute_not_entitled',
        retryable: false,
      });
      await expect(settleWithin(createPromise, 1_000)).resolves.toBeUndefined();
      await flushMicrotasks();

      expect(signalAbortedAtFailure).toBe(true);
      expect(launchBusyAtFailure).toBe(true);
      expect(preflightSignal?.aborted).toBe(true);
      expect(create).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(failCreation).toHaveBeenCalledTimes(1);
      expect(failCreation).toHaveBeenCalledWith(ALLOCATION_ID, false, 'billing_blocked');
      expect(diagnosticsLog).toHaveBeenCalledWith(
        'sandbox_v1_compute_refused',
        expect.objectContaining({ reason: 'compute_not_entitled' }),
        'warn'
      );
      expect(launch.busy()).toBe(false);
    } finally {
      admissionGate.resolve({
        ok: false,
        reason: 'compute_not_entitled',
        retryable: false,
      });
      startupGate.resolve({ argv: [] });
      await flushMicrotasks();
      downloadedStartupMock.mockReset();
      downloadedStartupMock.mockImplementation(async () => ({ argv: [] as readonly string[] }));
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('releases the launch window after a stalled post-create billing projection', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const enqueue = serialQueue();
    const stalledProjection = deferred<undefined>();
    const projectionStarted = deferred<void>();
    const getBillingProjection = vi.fn();
    getBillingProjection.mockResolvedValueOnce(undefined);
    getBillingProjection.mockImplementationOnce(() => {
      projectionStarted.resolve(undefined);
      return stalledProjection.promise;
    });
    const create = vi.fn(async () => ({ providerRef: 'provider-ref-1' }));
    const stopRef = vi.fn(async () => ({
      confirmed: true,
      errorName: 'none',
      cause: 'stop_confirmed',
    }));
    const adapter = {
      create,
      getBillingProjection,
    } as unknown as ProviderAdapter;
    const pin: StoredProviderPin = {
      provider: 'cloudflare-containers',
      allocationName: SANDBOX_ID,
      configuration: { provider: 'cloudflare-containers' },
      billing: null,
      containment: null,
    };
    const creating: AllocationState = {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: ALLOCATION_ID,
      createDeadlineAt: Date.now() + 500,
      createAttempt: 1,
    };
    const stopped: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: null,
    };
    const connected = { ...connectedState(), allocationId: 'alloc-other' };
    const allocationReads = [creating, creating, creating, stopped, connected];
    let allocationIndex = 0;
    const allocationRead = vi.fn(
      async () => allocationReads[Math.min(allocationIndex++, allocationReads.length - 1)]!
    );
    const launch = createLaunchState();
    const owners = {
      allocation: { read: allocationRead },
      launch,
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit: vi.fn(async () => ({
          ok: true as const,
          freshAdmission: { policy: 'charged' as const, admitted: true as const },
        })),
      },
      provider: {
        pin: () => pin,
        adapter: () => adapter,
        harness: async () => 'kilo2',
        containment: () => ({}),
        setHarness: (harness: string) => ({ runtime_harness: harness }),
        allocationName: () => SANDBOX_ID,
        stopRef,
        kind: () => 'cloudflare-containers',
        leaseMs: () => 60_000,
        durable: () => false,
        build: vi.fn(),
        bind: vi.fn(),
      },
      wrapper: {
        expect: (hash: string) => ({ credential_hash: hash }),
        expected: async () => undefined,
      },
      prepare: { authorizes: () => false, dispatching: () => false },
      teardown: { retained: () => undefined, releaseStarted: () => false },
      routes: {
        context: () => ({}),
        sendPrepare: vi.fn(),
        failCreation: vi.fn(async () => {}),
        failCreationNow: vi.fn(async () => {}),
      },
      stop: {
        inFlight: () => false,
        factoryGrantDenied: () => false,
        read: async () => ({}),
      },
      workspace: { networkSecretGrants: () => [] },
      pending: {},
      snapshots: {},
    } as never;
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({
        WORKER_URL: 'https://worker.example.test',
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: 'descriptor',
        RUNTIME_STARTUP_MODE: 'downloaded',
        NATIVE_RUNTIME_IMAGE: 'runtime-free',
        NEXTAUTH_SECRET: 'test-signing-secret',
      }),
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      waitUntil: vi.fn(),
      enqueue,
      dispatch: vi.fn(async () => connected),
      reschedule: vi.fn(async () => {}),
      armBy: vi.fn(async () => {}),
    } as never;

    const createPromise = runCreate(platform, f.storage, f.db as never, owners, ALLOCATION_ID);
    await settleWithin(projectionStarted.promise, 1_000);
    expect(launch.busy()).toBe(true);
    let followUpRan = false;
    const followUp = enqueue(async () => {
      followUpRan = true;
      return 'alarm-processed';
    });
    await expect(settleWithin(followUp, 1_000)).resolves.toBe('alarm-processed');
    expect(followUpRan).toBe(true);

    await settleWithin(createPromise, 3_000);
    expect(create).toHaveBeenCalledTimes(1);
    expect(launch.busy()).toBe(false);
    const afterCreate = enqueue(async () => 'lifecycle-processed');
    await expect(settleWithin(afterCreate, 1_000)).resolves.toBe('lifecycle-processed');
    expect(stopRef).toHaveBeenCalledWith('provider-ref-1', ALLOCATION_ID);
    expect(diagnosticsLog).toHaveBeenCalledWith(
      'sandbox_v1_billing_generation_unavailable',
      expect.objectContaining({ phase: 'record' }),
      'warn'
    );
    stalledProjection.resolve(undefined);
  });
});

describe('retained workspace owner resolution', () => {
  const platform = {
    sandboxId: SANDBOX_ID,
    enqueue: <T>(task: () => Promise<T>): Promise<T> => task(),
  } as never;
  const owners = {
    allocation: {
      read: async () => ({
        ...initialAllocationState(),
        kind: 'creating',
        allocationId: ALLOCATION_ID,
      }),
    },
    stop: { read: async () => ({}) },
  } as never;
  const routeSelects = (f: Awaited<ReturnType<typeof sqliteFixture>>) =>
    f.statements.filter(
      ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?routes"?/i.test(sql)
    );
  const scopeGrantSelects = (f: Awaited<ReturnType<typeof sqliteFixture>>) =>
    f.statements.filter(
      ({ sql }) => /^\s*select\b/i.test(sql.trim()) && /\bfrom\s+"?scope_grants"?/i.test(sql)
    );

  it('uses the workspace spec without loading routes or grants', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    f.sqlite.prepare('INSERT INTO scope_grants (id, grant) VALUES (?, ?)').run('scope-a', '{}');
    f.sqlite
      .prepare(
        `INSERT INTO routes
          (session_id, spec, grant, credential_source, state, attempt_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        SESSION_ID,
        JSON.stringify({
          sessionId: SESSION_ID,
          kiloSessionId: 'ses_1',
          directory: '/workspace',
          attemptId: 'attempt-1',
        }),
        'scope-a',
        null,
        'ready',
        'attempt-1',
        1
      );
    f.statements.length = 0;

    await trackRetainedWorkspace(platform, f.db, owners, ALLOCATION_ID, 'runtime-1');

    expect(readWorkspaceSnapshotAllocation(f.db)?.owner).toEqual({
      sandboxId: SANDBOX_ID,
      workspaceId: WORKSPACE_ID,
      directory: '/workspace',
      userId: 'user-1',
    });
    expect(routeSelects(f)).toHaveLength(0);
    expect(scopeGrantSelects(f)).toHaveLength(0);
  });

  it('falls back to routes for a legacy workspace without a workspace spec', async () => {
    const f = await sqliteFixture();
    f.sqlite
      .prepare(
        `INSERT INTO routes
          (session_id, spec, grant, credential_source, state, attempt_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        SESSION_ID,
        JSON.stringify({
          sessionId: SESSION_ID,
          kiloSessionId: 'ses_1',
          directory: '/workspace',
          attemptId: 'attempt-1',
        }),
        null,
        JSON.stringify({
          userId: 'user-1',
          kiloSessionId: 'ses_1',
          runtimeCredentialKind: 'uts-inference',
          workspaceId: WORKSPACE_ID,
          scopeId: WORKSPACE_ID,
        }),
        'ready',
        'attempt-1',
        1
      );
    f.statements.length = 0;

    await trackRetainedWorkspace(platform, f.db, owners, ALLOCATION_ID, 'runtime-1');

    expect(readWorkspaceSnapshotAllocation(f.db)?.owner).toEqual({
      sandboxId: SANDBOX_ID,
      workspaceId: WORKSPACE_ID,
      directory: '/workspace',
      userId: 'user-1',
    });
    expect(routeSelects(f)).toHaveLength(1);
  });
});

describe('ensureCompute queue split and admission handoff', () => {
  function prepareWorkspace(f: Awaited<ReturnType<typeof sqliteFixture>>) {
    adoptWorkspaceSpec(f.db, {
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: null,
      spec: {
        ...workspaceSpec(),
        placement: { sandboxKind: 'isolated' as const },
      },
    });
    beginWorkspacePrepare(f.db, {
      allocationGeneration: 'gen-1',
      deadlineAt: Date.now() + 60_000,
    });
  }

  function ensureOwners(options: {
    read: () => Promise<AllocationState>;
    admit: ReturnType<typeof vi.fn>;
    admitStart?: () => Promise<{
      billingGeneration?: string;
      billingAdmissionClaim?: string;
    } | void>;
    settleAdmission?: ReturnType<typeof vi.fn>;
    bind?: ReturnType<typeof vi.fn>;
    recordBillingAdmission?: ReturnType<typeof vi.fn>;
    factoryGrantDenied?: () => boolean;
    inFlight?: () => boolean;
    stopRequestCount?: () => number;
  }) {
    const bind = options.bind ?? vi.fn(async () => {});
    const recordBillingAdmission = options.recordBillingAdmission ?? vi.fn();
    return {
      allocation: { read: vi.fn(options.read) },
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission,
        admit: options.admit,
      },
      stop: {
        factoryGrantDenied: options.factoryGrantDenied ?? (() => false),
        inFlight: options.inFlight ?? (() => false),
        requestCount: options.stopRequestCount ?? (() => 0),
        read: async () => ({}),
      },
      prepare: {
        authorizes: (generation: string | null) => generation === 'gen-1',
        dispatching: () => false,
      },
      workspace: { networkSecretGrants: () => [] },
      provider: {
        adapter: () => ({}),
        build: vi.fn(() => ({
          admitStart: options.admitStart,
          ...(options.settleAdmission === undefined
            ? {}
            : { settleAdmission: options.settleAdmission }),
          create: vi.fn(),
        })),
        bind,
      },
      launch: createLaunchState(),
    } as never;
  }

  function ensurePlatform(
    enqueue: ReturnType<typeof serialQueue>,
    dispatch: ReturnType<typeof vi.fn>,
    waitUntil: (work: Promise<unknown>) => void = vi.fn()
  ) {
    return {
      sandboxId: SANDBOX_ID,
      env: () => ({ WORKER_URL: 'https://worker.example.test' }),
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      enqueue,
      dispatch,
      reschedule: vi.fn(async () => {}),
      armBy: vi.fn(async () => {}),
      waitUntil,
    } as never;
  }

  it('reads the workspace once in each queued stopped ensure phase', async () => {
    const f = await sqliteFixture();
    prepareWorkspace(f);
    const queue = serialQueue();
    const phaseWorkspaceReads: number[] = [];
    const enqueue = <T>(task: () => Promise<T>): Promise<T> =>
      queue(async () => {
        f.statements.length = 0;
        const result = await task();
        phaseWorkspaceReads.push(workspaceSpecSelectCount(f.statements));
        return result;
      });
    const dispatch = vi.fn(async (event: { allocationId: string }) => ({
      ...initialAllocationState(),
      kind: 'creating' as const,
      allocationId: event.allocationId,
    }));
    const bind = vi.fn(async () => {});
    const owners = ensureOwners({
      read: async () => initialAllocationState(),
      admit: vi.fn(async () => ({
        ok: true as const,
        freshAdmission: { policy: 'charged' as const, admitted: true as const },
      })),
      bind,
    });
    const platform = ensurePlatform(enqueue, dispatch);

    await expect(
      settleWithin(ensureCompute(platform, f.db as never, owners, {} as never), 1_000)
    ).resolves.toBeUndefined();

    expect(bind).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(phaseWorkspaceReads).toEqual([1, 1, 1]);
  });

  it('releases the serial queue while the meter admission is stalled and records once on commit', async () => {
    const f = await sqliteFixture();
    prepareWorkspace(f);
    const enqueue = serialQueue();
    const meterStarted = deferred<void>();
    const meter = deferred<{ billingGeneration: string }>();
    const dispatch = vi.fn(async (event: { allocationId: string }) => ({
      ...initialAllocationState(),
      kind: 'creating' as const,
      allocationId: event.allocationId,
    }));
    const bind = vi.fn(async () => {});
    const recordBillingAdmission = vi.fn();
    const settleAdmission = vi.fn(async () => {});
    const admit = vi.fn(async () => ({
      ok: true as const,
      freshAdmission: { policy: 'charged' as const, admitted: true as const },
    }));
    const owners = ensureOwners({
      read: async () => initialAllocationState(),
      admit,
      admitStart: () => {
        meterStarted.resolve(undefined);
        return meter.promise;
      },
      settleAdmission,
      bind,
      recordBillingAdmission,
    });
    const platform = ensurePlatform(enqueue, dispatch);

    const ensure = ensureCompute(platform, f.db as never, owners, {} as never);
    await settleWithin(meterStarted.promise, 1_000);
    const followUp = enqueue(async () => 'alarm-processed');
    await expect(settleWithin(followUp, 1_000)).resolves.toBe('alarm-processed');
    expect(dispatch).not.toHaveBeenCalled();

    meter.resolve({ billingGeneration: 'gen-meter-1' });
    await expect(settleWithin(ensure, 1_000)).resolves.toBeUndefined();
    expect(admit).toHaveBeenCalledTimes(1);
    expect(bind).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const allocationId = dispatch.mock.calls[0]![0].allocationId;
    expect(recordBillingAdmission).toHaveBeenCalledWith({
      allocationId,
      admitted: true,
      policy: 'charged',
      billingGeneration: 'gen-meter-1',
    });
    expect(settleAdmission).not.toHaveBeenCalled();
  });

  it('settles an opened meter admission when the attempt is discarded after admitStart', async () => {
    const f = await sqliteFixture();
    prepareWorkspace(f);
    const enqueue = serialQueue();
    let current: AllocationState = initialAllocationState();
    const dispatch = vi.fn();
    const bind = vi.fn(async () => {});
    const recordBillingAdmission = vi.fn();
    const settleAdmission = vi.fn(async () => {});
    const admit = vi.fn(async () => ({
      ok: true as const,
      freshAdmission: { policy: 'charged' as const, admitted: true as const },
    }));
    const owners = ensureOwners({
      read: async () => current,
      admit,
      admitStart: async () => {
        current = connectedState();
        return { billingGeneration: 'gen-discarded' };
      },
      settleAdmission,
      bind,
      recordBillingAdmission,
    });
    const platform = ensurePlatform(enqueue, dispatch);

    await expect(
      settleWithin(ensureCompute(platform, f.db as never, owners, {} as never), 1_000)
    ).resolves.toBeUndefined();
    expect(settleAdmission).toHaveBeenCalledTimes(1);
    expect(settleAdmission).toHaveBeenCalledWith('gen-discarded');
    expect(bind).not.toHaveBeenCalled();
    expect(recordBillingAdmission).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('keeps a timed-out meter settlement alive and surfaces its failure', async () => {
    const f = await sqliteFixture();
    prepareWorkspace(f);
    vi.useFakeTimers();
    try {
      const enqueue = serialQueue();
      const meterStarted = deferred<void>();
      const meter = deferred<{ billingGeneration: string; billingAdmissionClaim: string }>();
      const dispatch = vi.fn();
      const bind = vi.fn(async () => {});
      const settleAdmission = vi.fn(async () => {
        throw new Error('settlement unavailable');
      });
      const waitUntilTasks: Promise<unknown>[] = [];
      const owners = ensureOwners({
        read: async () => initialAllocationState(),
        admit: vi.fn(async () => ({
          ok: true as const,
          freshAdmission: { policy: 'charged' as const, admitted: true as const },
        })),
        admitStart: () => {
          meterStarted.resolve(undefined);
          return meter.promise;
        },
        settleAdmission,
        bind,
      });
      const platform = ensurePlatform(enqueue, dispatch, work => {
        waitUntilTasks.push(Promise.resolve(work));
      });

      const ensure = ensureCompute(platform, f.db as never, owners, {} as never);
      const outcome = ensure.then(
        () => undefined,
        error => error
      );
      await settleWithin(meterStarted.promise, 1_000);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(settleWithin(outcome, 1_000)).resolves.toMatchObject({
        refusal: { code: 'compute_admission_unavailable' },
      });
      expect(settleAdmission).not.toHaveBeenCalled();

      meter.resolve({
        billingGeneration: 'gen-late',
        billingAdmissionClaim: 'claim-late',
      });
      await flushMicrotasks();
      await Promise.all(waitUntilTasks);

      expect(waitUntilTasks).toHaveLength(1);
      expect(settleAdmission).toHaveBeenCalledWith('gen-late', 'claim-late');
      expect(diagnosticsLog).toHaveBeenCalledWith(
        'meter_admission_settlement_failed',
        expect.objectContaining({
          sandboxId: SANDBOX_ID,
          billingGeneration: 'gen-late',
          errorName: 'Error',
        }),
        'warn'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards a late admission when the allocation state changed before commit', async () => {
    const f = await sqliteFixture();
    prepareWorkspace(f);
    const enqueue = serialQueue();
    const admissionStarted = deferred<void>();
    const admissionGate = deferred<{
      ok: true;
      freshAdmission: { policy: 'charged'; admitted: true };
    }>();
    let current = initialAllocationState();
    const dispatch = vi.fn();
    const bind = vi.fn(async () => {});
    const recordBillingAdmission = vi.fn();
    const owners = ensureOwners({
      read: async () => current,
      admit: vi.fn(() => {
        admissionStarted.resolve(undefined);
        return admissionGate.promise;
      }),
      bind,
      recordBillingAdmission,
    });
    const platform = ensurePlatform(enqueue, dispatch);

    const ensure = ensureCompute(platform, f.db as never, owners, {} as never);
    await settleWithin(admissionStarted.promise, 1_000);
    current = { ...connectedState(), allocationId: '00000000-0000-4000-8000-000000000099' };
    admissionGate.resolve({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });

    await expect(settleWithin(ensure, 1_000)).resolves.toBeUndefined();
    expect(bind).not.toHaveBeenCalled();
    expect(recordBillingAdmission).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('shares one admission and dispatches one allocation for concurrent ensures', async () => {
    const f = await sqliteFixture();
    prepareWorkspace(f);
    const enqueue = serialQueue();
    const admissionStarted = deferred<void>();
    const admissionGate = deferred<{
      ok: true;
      freshAdmission: { policy: 'charged'; admitted: true };
    }>();
    const admit = vi.fn(() => {
      admissionStarted.resolve(undefined);
      return admissionGate.promise;
    });
    const bind = vi.fn(async () => {});
    const settleAdmission = vi.fn(async () => {});
    let current = initialAllocationState();
    const dispatch = vi.fn(async (event: { allocationId: string }) => {
      current = {
        ...initialAllocationState(),
        kind: 'creating' as const,
        allocationId: event.allocationId,
        createDeadlineAt: Date.now() + 60_000,
      };
      return current;
    });
    const owners = ensureOwners({
      read: async () => current,
      admit,
      admitStart: async () => ({ billingGeneration: 'gen-shared' }),
      settleAdmission,
      bind,
    });
    const platform = ensurePlatform(enqueue, dispatch);

    const first = ensureCompute(platform, f.db as never, owners, {} as never);
    await settleWithin(admissionStarted.promise, 1_000);
    const second = ensureCompute(platform, f.db as never, owners, {} as never);
    await flushMicrotasks();
    admissionGate.resolve({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });

    await expect(settleWithin(Promise.all([first, second]), 1_000)).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(bind).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(settleAdmission).not.toHaveBeenCalled();
  });

  it('reuses the fresh admission for the matching create across the dispatched pin name', async () => {
    const f = await sqliteFixture();
    adoptWorkspaceSpec(f.db, {
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: null,
      spec: {
        ...workspaceSpec(),
        provider: 'aws-ec2',
        providerBinding: {
          kind: 'aws-ec2',
          source: {
            kind: 'byoc',
            userId: 'user-1',
            credentialId: '00000000-0000-4000-8000-000000000123',
          },
        },
        allocation: 'aws-ec2-4g',
        placement: { sandboxKind: 'isolated' as const },
      },
    });
    beginWorkspacePrepare(f.db, {
      allocationGeneration: 'gen-1',
      deadlineAt: Date.now() + 60_000,
    });
    const enqueue = serialQueue();
    const secretGet = vi.fn(async () => 'test-signing-secret');
    let current: AllocationState = initialAllocationState();
    let boundPin: StoredProviderPin | null = null;
    const admit = vi.fn(async () => ({
      ok: true as const,
      freshAdmission: { policy: 'charged' as const, admitted: true as const },
    }));
    const create = vi.fn(async () => ({ providerRef: 'provider-ref-1' }));
    const stopRef = vi.fn(async () => ({
      confirmed: true,
      errorName: 'none',
      cause: 'stop_confirmed',
    }));
    const failCreation = vi.fn(async () => {});
    const dispatch = vi.fn(async (event: { type: string; allocationId: string }) => {
      if (event.type === 'ensure') {
        current = {
          ...initialAllocationState(),
          kind: 'creating',
          allocationId: event.allocationId,
          createDeadlineAt: Date.now() + 60_000,
        };
        if (boundPin !== null) boundPin = dispatchProviderPin(boundPin, event.allocationId);
        return current;
      }
      if (event.type === 'provider-ref') {
        current = initialAllocationState();
      }
      return current;
    });
    const adapter = { create } as unknown as ProviderAdapter;
    const owners = {
      allocation: { read: vi.fn(async () => current) },
      launch: createLaunchState(),
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit,
      },
      provider: {
        pin: () => boundPin,
        adapter: () => adapter,
        harness: async () => 'kilo2',
        containment: () => ({}),
        setHarness: (harness: string) => ({ runtime_harness: harness }),
        allocationName: () => SANDBOX_ID,
        stopRef,
        kind: () => 'aws-ec2',
        leaseMs: () => 60_000,
        durable: () => false,
        build: vi.fn(() => ({ create })),
        bind: vi.fn(async (next: StoredProviderPin) => {
          boundPin = next;
        }),
      },
      wrapper: {
        expect: (hash: string) => ({ credential_hash: hash }),
        expected: async () => undefined,
      },
      prepare: {
        authorizes: (generation: string | null) => generation === 'gen-1',
        dispatching: () => false,
      },
      teardown: { retained: () => undefined, releaseStarted: () => false },
      routes: {
        context: () => ({ db: f.db, now: () => Date.now() }),
        sendPrepare: vi.fn(),
        failCreation,
        failCreationNow: vi.fn(async () => {}),
      },
      stop: {
        inFlight: () => false,
        factoryGrantDenied: () => false,
        read: async () => ({}),
      },
      workspace: { networkSecretGrants: () => [] },
      pending: {},
      snapshots: {},
    } as never;
    const phaseWorkspaceReads: number[] = [];
    let createPhaseWorkspaceReads: number | undefined;
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({
        WORKER_URL: 'https://worker.example.test',
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: 'descriptor',
        RUNTIME_STARTUP_MODE: 'downloaded',
        NATIVE_RUNTIME_IMAGE: 'runtime-free',
        CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED: 'true',
        NEXTAUTH_SECRET: { get: secretGet },
      }),
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      waitUntil: vi.fn(),
      enqueue: <T>(task: () => Promise<T>): Promise<T> =>
        enqueue(async () => {
          f.statements.length = 0;
          const createsBefore = create.mock.calls.length;
          const result = await task();
          const reads = workspaceSpecSelectCount(f.statements);
          phaseWorkspaceReads.push(reads);
          if (create.mock.calls.length > createsBefore) createPhaseWorkspaceReads = reads;
          return result;
        }),
      dispatch,
      reschedule: vi.fn(async () => {}),
      armBy: vi.fn(async () => {}),
    } as never;

    downloadedStartupMock.mockImplementationOnce(async input => {
      await input.readSigningSecret?.();
      return { argv: [] as readonly string[] };
    });
    let allocationId = '';
    try {
      await ensureCompute(platform, f.db as never, owners, {} as never);
      expect(admit).toHaveBeenCalledTimes(1);
      allocationId = dispatch.mock.calls[0]![0].allocationId;
      phaseWorkspaceReads.length = 0;
      await expect(
        settleWithin(runCreate(platform, f.storage, f.db as never, owners, allocationId), 1_000)
      ).resolves.toBeUndefined();
    } finally {
      downloadedStartupMock.mockImplementation(async () => ({ argv: [] as readonly string[] }));
    }

    expect(admit).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(secretGet).toHaveBeenCalledTimes(1);
    expect(stopRef).toHaveBeenCalledWith('provider-ref-1', allocationId);
    expect(phaseWorkspaceReads.length).toBeGreaterThan(0);
    expect(createPhaseWorkspaceReads).toBe(1);
  });

  it('discards a running-allocation commit when a workspace appears after the snapshot', async () => {
    const f = await sqliteFixture();
    const runEnqueue = serialQueue();
    let enqueueCalls = 0;
    const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
      enqueueCalls += 1;
      if (enqueueCalls !== 2) return runEnqueue(task);
      return runEnqueue(async () => {
        adoptWorkspaceSpec(f.db, {
          workspaceId: WORKSPACE_ID,
          contract: 'legacy_chat_workspace',
          origin: null,
          spec: workspaceSpec(),
        });
        return task();
      });
    };
    const dispatch = vi.fn(async () => connectedState());
    const bind = vi.fn(async () => {});
    const owners = ensureOwners({
      read: async () => connectedState(),
      admit: vi.fn(async () => ({
        ok: true as const,
        freshAdmission: { policy: 'charged' as const, admitted: true as const },
      })),
      bind,
    });
    const platform = ensurePlatform(enqueue, dispatch);

    await expect(
      settleWithin(ensureCompute(platform, f.db as never, owners, {} as never), 1_000)
    ).resolves.toBeUndefined();
    expect(enqueueCalls).toBe(2);
    expect(bind).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('discards a running-allocation commit when the workspace disappears after the snapshot', async () => {
    const f = await sqliteFixture();
    adoptWorkspaceSpec(f.db, {
      workspaceId: WORKSPACE_ID,
      contract: 'legacy_chat_workspace',
      origin: null,
      spec: workspaceSpec(),
    });
    const runEnqueue = serialQueue();
    let enqueueCalls = 0;
    const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
      enqueueCalls += 1;
      if (enqueueCalls !== 2) return runEnqueue(task);
      return runEnqueue(async () => {
        f.sqlite.exec('DELETE FROM workspace_spec');
        return task();
      });
    };
    const dispatch = vi.fn(async () => connectedState());
    const owners = ensureOwners({
      read: async () => connectedState(),
      admit: vi.fn(async () => ({
        ok: true as const,
        freshAdmission: { policy: 'charged' as const, admitted: true as const },
      })),
    });
    const platform = ensurePlatform(enqueue, dispatch);

    await expect(
      settleWithin(ensureCompute(platform, f.db as never, owners, {} as never), 1_000)
    ).resolves.toBeUndefined();
    expect(enqueueCalls).toBe(2);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses a stop requested during off-queue admission before meter admission', async () => {
    const f = await sqliteFixture();
    prepareWorkspace(f);
    const enqueue = serialQueue();
    let stopRequests = 0;
    const admitStart = vi.fn(async () => ({ billingGeneration: 'gen-1' }));
    const owners = ensureOwners({
      read: async () => initialAllocationState(),
      admit: vi.fn(async () => {
        stopRequests += 1;
        return {
          ok: true as const,
          freshAdmission: { policy: 'charged' as const, admitted: true as const },
        };
      }),
      admitStart,
      stopRequestCount: () => stopRequests,
    });
    const dispatch = vi.fn(async () => initialAllocationState());
    const platform = ensurePlatform(enqueue, dispatch);

    await expect(
      settleWithin(ensureCompute(platform, f.db as never, owners, {} as never), 1_000)
    ).rejects.toThrow('The workspace is stopping');
    expect(admitStart).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses a stop joined while the snapshot is queued behind pending work', async () => {
    const f = await sqliteFixture();
    prepareWorkspace(f);
    const runEnqueue = serialQueue();
    const gate = deferred<void>();
    let enqueueCalls = 0;
    const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
      enqueueCalls += 1;
      if (enqueueCalls !== 1) return runEnqueue(task);
      return runEnqueue(async () => {
        await gate.promise;
        return task();
      });
    };
    let stopRequests = 0;
    const admitStart = vi.fn(async () => ({ billingGeneration: 'gen-1' }));
    const owners = ensureOwners({
      read: async () => initialAllocationState(),
      admit: vi.fn(async () => ({
        ok: true as const,
        freshAdmission: { policy: 'charged' as const, admitted: true as const },
      })),
      admitStart,
      stopRequestCount: () => stopRequests,
    });
    const dispatch = vi.fn(async () => initialAllocationState());
    const platform = ensurePlatform(enqueue, dispatch);

    const ensure = ensureCompute(platform, f.db as never, owners, {} as never);
    stopRequests += 1;
    gate.resolve(undefined);

    await expect(settleWithin(ensure, 1_000)).rejects.toThrow('The workspace is stopping');
    expect(admitStart).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('passive billing projection and reset notices', () => {
  it('degrades billingProjection to undefined when the provider stalls', async () => {
    const f = await sqliteFixture();
    const stalled = deferred<never>();
    const built = { getBillingProjection: () => stalled.promise } as unknown as ProviderAdapter;
    const provider = createProviderRuntime(f.db, f.storage, SANDBOX_ID, {
      build: () => built,
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      idleTimeoutMs: () => 60_000,
    });
    const pin: StoredProviderPin = {
      provider: 'cloudflare-containers',
      allocationName: SANDBOX_ID,
      configuration: { provider: 'cloudflare-containers' },
      billing: null,
      containment: null,
    };
    await provider.bind(pin, built);

    vi.useFakeTimers();
    try {
      const pending = provider.billingProjection();
      await vi.advanceTimersByTimeAsync(BILLING_PROJECTION_TIMEOUT_MS);
      const projection = await settleWithin(pending, 1_000);
      expect(projection).toMatchObject({
        payer: null,
        sku: null,
        blocked: false,
        enforcementRequested: false,
        meterInstanceId: null,
      });
    } finally {
      vi.useRealTimers();
    }
    stalled.reject(new Error('late projection failure'));
    await new Promise(resolve => realSetTimeout(resolve, 20));
  });

  it('bounds a stalled recordWorkspaceReset notice and keeps the marker for retry', async () => {
    const stalled = deferred<never>();
    const recordWorkspaceReset = vi.fn(() => stalled.promise);
    const storage = {
      get: async (key: string) => (key === 'control_plane_owner' ? 'user-1' : undefined),
    };
    const sessions = createSessionPeers(
      { storage, waitUntil: vi.fn() } as never,
      {} as never,
      SANDBOX_ID,
      {
        timers: () => ({ ...CONTROL_PLANE_TIMERS.sandbox, sessionNotifyDeadlineMs: 40 }),
        allocation: async () => connectedState(),
        peerFor: () => ({ recordWorkspaceReset }) as never,
      }
    );
    const started = Date.now();

    const recorded = await settleWithin(
      sessions.recordWorkspaceReset(SESSION_ID, 'attempt-1', 'workspace reset notice detail'),
      1_000
    );

    expect(recorded).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(recordWorkspaceReset).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      detail: 'workspace reset notice detail',
    });
    stalled.reject(new Error('late reset notice failure'));
    await new Promise(resolve => realSetTimeout(resolve, 20));
  });
});

describe('delivery admission bounds', () => {
  function deliverPlatform() {
    return {
      sandboxId: SANDBOX_ID,
      env: () => ({}),
    } as never;
  }

  function deliverOwners(admit: ReturnType<typeof vi.fn>) {
    return {
      allocation: { read: vi.fn(async () => connectedState()) },
      stop: { inFlight: () => false },
      lease: {
        readBillingAdmission: vi.fn(() => undefined),
        recordBillingAdmission: vi.fn(),
        admit,
      },
      provider: { adapter: () => ({}) },
    } as never;
  }

  it('returns not_ready when a non-factory delivery admission stalls past its bound', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db);
    const stalled = deferred<never>();
    const owners = deliverOwners(vi.fn(() => stalled.promise));

    vi.useFakeTimers();
    try {
      const delivery = runDeliver(deliverPlatform(), f.storage, f.db as never, owners, {
        sessionId: SESSION_ID,
        messages: [],
      } as never);
      let settled = false;
      void delivery.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(COMPUTE_ADMISSION_TIMEOUT_MS - 1);
      await flushMicrotasks();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(settleWithin(delivery, 1_000)).resolves.toBe('not_ready');
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the longer factory delivery bound on stalled admission', async () => {
    const f = await sqliteFixture();
    seedWorkspace(f.db, { factoryGrantId: '00000000-0000-4000-8000-000000000002' });
    const stalled = deferred<never>();
    const owners = deliverOwners(vi.fn(() => stalled.promise));

    vi.useFakeTimers();
    try {
      const delivery = runDeliver(deliverPlatform(), f.storage, f.db as never, owners, {
        sessionId: SESSION_ID,
        messages: [],
      } as never);
      let settled = false;
      void delivery.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(9_999);
      await flushMicrotasks();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(settleWithin(delivery, 1_000)).resolves.toBe('compute_admission_unavailable');
    } finally {
      vi.useRealTimers();
    }
  });
});
