import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialAllocationState, type AllocationState } from './allocation.js';
import {
  expireOverdueRoutes,
  failExpiredRoutes,
  listRoutes,
  notifyWorkspacePreparationSettled,
  type RouteContext,
} from './routes.js';
import { applyAllocationEvent } from './allocation-events.js';
import { armSandboxAlarm, runSandboxAlarm, type SandboxAlarmBackoff } from './sandbox-alarm.js';
import {
  routes as routesTable,
  workspaceDiskAllocation,
  workspaceSpec as workspaceSpecTable,
} from './sqlite-schema.js';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import { SANDBOX_ALARM_OBLIGATIONS } from '../alarm-failure-backoff.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function conditionValue(condition: unknown): string | undefined {
  if (typeof condition === 'string') return condition;
  if (condition === null || typeof condition !== 'object') return undefined;
  const record = condition as { value?: unknown; queryChunks?: unknown };
  if (typeof record.value === 'string') return record.value;
  if (Array.isArray(record.queryChunks)) {
    for (const chunk of record.queryChunks) {
      const value = conditionValue(chunk);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

type RouteRow = Record<string, unknown>;

function fakeDb(
  initialRows: RouteRow[] = [],
  diskAllocation?: RouteRow,
  workspaceSpecRow?: RouteRow
) {
  const rows = [...initialRows];
  let routeSelects = 0;
  let fullRouteHydrations = 0;
  let workspaceSpecSelects = 0;
  let fullWorkspaceSpecHydrations = 0;
  const selectQuery = (table: unknown, selection?: unknown, condition?: unknown) => {
    const selected = () => {
      if (table === workspaceSpecTable) {
        workspaceSpecSelects += 1;
        if (selection === undefined) fullWorkspaceSpecHydrations += 1;
        if (workspaceSpecRow === undefined) return [];
        const id = condition === undefined ? undefined : conditionValue(condition);
        return id === undefined || id === workspaceSpecRow.id ? [workspaceSpecRow] : [];
      }
      if (table === workspaceDiskAllocation) {
        return diskAllocation === undefined ? [] : [{ id: 'current', data: diskAllocation }];
      }
      if (table !== routesTable) return [];
      if (condition === undefined) {
        routeSelects += 1;
        if (selection === undefined) fullRouteHydrations += rows.length;
        return rows;
      }
      const id = conditionValue(condition);
      return rows.filter(row => row.session_id === id);
    };
    const query = {
      where(next: unknown) {
        return selectQuery(table, selection, next);
      },
      get: () => selected()[0],
      all: () => selected(),
      then: (resolve: (value: RouteRow[]) => unknown) => Promise.resolve(selected()).then(resolve),
    };
    return query;
  };
  const db = {
    $client: {},
    select: (selection?: unknown) => ({
      from: (table: unknown) => selectQuery(table, selection),
    }),
    insert: (table: unknown) => ({
      values: (row: RouteRow) => ({
        onConflictDoUpdate: () => ({
          run: () => {
            if (table !== routesTable) return;
            const index = rows.findIndex(existing => existing.session_id === row.session_id);
            if (index === -1) rows.push(row);
            else rows[index] = { ...rows[index], ...row };
          },
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (values: RouteRow) => ({
        where: () => ({
          run: () => {
            if (table === workspaceSpecTable && workspaceSpecRow !== undefined)
              Object.assign(workspaceSpecRow, values);
          },
        }),
      }),
    }),
    delete: () => ({
      where: () => ({
        run: () => {},
      }),
    }),
    transaction: (fn: (tx: unknown) => void) => fn(db),
    transactionSync: (fn: () => void) => fn(),
  };
  return {
    db: db as never,
    rows,
    workspaceSpecRow,
    get routeSelects() {
      return routeSelects;
    },
    get fullRouteHydrations() {
      return fullRouteHydrations;
    },
    get workspaceSpecSelects() {
      return workspaceSpecSelects;
    },
    get fullWorkspaceSpecHydrations() {
      return fullWorkspaceSpecHydrations;
    },
  };
}

function alarmHarness(
  stateOverrides: Partial<AllocationState> = {},
  routeRows: RouteRow[] = [],
  diskAllocation?: RouteRow,
  workspaceSpecRow?: RouteRow
) {
  const state: AllocationState = {
    ...initialAllocationState(),
    kind: 'disconnected',
    allocationId: 'alloc-1',
    providerRef: 'provider-ref-1',
    ...stateOverrides,
  };
  const entries = new Map<string, unknown>();
  const kv = {
    get: <T>(key: string) => entries.get(key) as T | undefined,
    put: (key: string, value: unknown) => entries.set(key, value),
    delete: (key: string) => entries.delete(key),
    list: () => [],
  };
  let alarm: number | null = null;
  const storage = {
    kv,
    getAlarm: vi.fn(async () => alarm),
    setAlarm: vi.fn(async (at: number) => {
      alarm = at;
    }),
    deleteAlarm: vi.fn(async () => {
      alarm = null;
    }),
    get: vi.fn(async () => undefined),
    put: vi.fn(async () => {}),
    transactionSync: vi.fn((fn: () => void) => fn()),
  };
  const pending: Promise<unknown>[] = [];
  let queueDepth = 0;
  let enqueueCalls = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const events: string[] = [];
  const platform = {
    sandboxId: 'sbx-alarm-test',
    env: () => ({}) as never,
    timers: () => CONTROL_PLANE_TIMERS.sandbox,
    waitUntil: vi.fn((work: Promise<unknown>) => {
      pending.push(Promise.resolve(work).catch(() => undefined));
    }),
    enqueue: vi.fn(<T>(task: () => Promise<T>): Promise<T> => {
      enqueueCalls += 1;
      events.push('enqueue');
      const run = tail.then(async () => {
        queueDepth += 1;
        try {
          return await task();
        } finally {
          queueDepth -= 1;
        }
      });
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run as Promise<T>;
    }),
    dispatch: vi.fn(async () => state),
    reschedule: vi.fn(async () => {}),
    armBy: vi.fn(async () => {}),
  };
  const fake = fakeDb(routeRows, diskAllocation, workspaceSpecRow);
  const db = fake.db;
  const adapter: Record<string, unknown> = {};
  const owners = {
    allocation: {
      read: vi.fn(async () => state),
      commit: vi.fn(async (_state: AllocationState, _previous: AllocationState) => {}),
    },
    provider: {
      adapter: () => adapter,
      durable: () => true,
      kind: () => 'cloudflare-containers',
      pin: () => null,
      stopConfirmed: async () => true,
    },
    status: { alarmAt: () => null, recheck: vi.fn(async () => {}), broadcast: vi.fn() },
    wrapper: {
      bound: () => null,
      earliestHelloDeadlineAt: () => null,
      expireUnbound: vi.fn(),
      capturesWorkspace: () => false,
    },
    sessions: {
      redispatchStops: vi.fn(async () => {}),
      nextStopAt: () => null,
      retire: vi.fn(),
      claimOwner: async () => {},
    },
    lease: {
      nextCheckAt: (): number | null => null,
      scheduleFirstCheck: (): number | null => null,
      admit: vi.fn(async () => ({ ok: true as const })),
      readBillingAdmission: () => undefined,
      recordBillingAdmission: vi.fn(),
    },
    stop: {
      inFlight: (): boolean => false,
      factory: () => undefined,
      lease: () => undefined,
      reconnectRetry: () => undefined,
      setFactory: vi.fn(),
      setLease: vi.fn(),
    },
    snapshots: {
      capturing: () => false,
      abortCapture: vi.fn(),
      fence: vi.fn(),
    },
    pending: { requests: () => 0 },
    launch: { busy: () => false, begin: vi.fn(), end: vi.fn() },
    teardown: {
      retained: () => undefined,
      release: () => undefined,
      postponeDueRetry: vi.fn(),
      retryAt: () => null,
      nextRetryAt: () => null,
    },
    credentials: {
      renewDue: vi.fn(async () => {}),
      nextRenewalAt: vi.fn((): number | null => null),
      readyRetryAt: () => null,
      refreshReadyRuntime: vi.fn(),
    },
    artifacts: { earliestOrphanAt: () => null },
    workspaceScm: {
      renewalAt: () => null,
      renewDue: vi.fn(async () => {}),
      chatRepositories: () => ({ kind: 'none' as const }),
    },
    workspace: { idleTimeoutMs: () => 60_000, networkSecretGrants: () => undefined },
    processes: {
      nextWorkspaceProcessSignalAt: () => null,
      reconcileWorkspaceProcessSignals: vi.fn(),
    },
    prepare: { dispatching: () => false, authorizes: () => false },
    routes: {
      context: () =>
        ({
          db,
          acceptedHandles: storage.kv,
          now: () => Date.now(),
          routePreparationMs: CONTROL_PLANE_TIMERS.sandbox.routePreparationMs,
          sendPrepare: () => {},
          releasePreparation: () => {},
          notify: vi.fn(async () => {}),
          markInteractive: () => {},
          issueGrant: async () => {
            throw new Error('unexpected grant issuance');
          },
          publishGrant: () => {},
          announceRestart: () => {},
        }) as RouteContext,
      failCreationNow: vi.fn(async () => {}),
      failPreparing: vi.fn(async () => {}),
      applyEffects: vi.fn(async () => {}),
    },
    wakeup: { earlyCapture: () => false, snapshotIdleMs: () => 60_000 },
  };
  return {
    state,
    adapter,
    owners,
    platform,
    storage,
    db,
    pending,
    events,
    get rows() {
      return fake.rows;
    },
    get routeSelects() {
      return fake.routeSelects;
    },
    get fullRouteHydrations() {
      return fake.fullRouteHydrations;
    },
    get workspaceSpecSelects() {
      return fake.workspaceSpecSelects;
    },
    get fullWorkspaceSpecHydrations() {
      return fake.fullWorkspaceSpecHydrations;
    },
    get workspaceSpecRow() {
      return fake.workspaceSpecRow;
    },
    get queueDepth() {
      return queueDepth;
    },
    get enqueueCalls() {
      return enqueueCalls;
    },
  };
}

function runAlarm(h: ReturnType<typeof alarmHarness>) {
  return runSandboxAlarm(
    h.platform as never,
    h.storage as never,
    h.db,
    h.owners as never,
    new Map()
  );
}

function routeRow(sessionId: string, attemptDeadlineAt: number): RouteRow {
  const spec = {
    sessionId,
    kiloSessionId: `kilo_${sessionId}`,
    directory: `/workspace/${sessionId}`,
    attemptId: 'attempt-1',
  };
  return {
    session_id: sessionId,
    spec: JSON.stringify(spec),
    grant: null,
    credential_source: null,
    environment: null,
    state: 'preparing',
    attempt_id: 'attempt-1',
    attempt_deadline_at: attemptDeadlineAt,
    reason: null,
    failure_subtype: null,
    billing_failure: null,
    updated_at: 1,
  };
}

function workspaceSpecRow(overrides: RouteRow = {}): RouteRow {
  const spec = {
    mode: 'blank',
    directory: '/workspace',
    owner: { userId: 'user-1', orgId: null },
    provider: 'kilo-managed',
    providerBinding: null,
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: 'user-1' },
    placement: {},
    repositories: [],
    environment: null,
    environmentSetupCommandCount: 0,
    environmentId: null,
    profileId: null,
    label: null,
    idleTimeoutMs: null,
  };
  return {
    id: 'current',
    workspace_id: 'worktree_00000000-0000-4000-8000-000000000001',
    contract: 'sandbox_v1',
    harness: 'kilo2',
    origin: null,
    idle_timeout_ms: null,
    spec_json: JSON.stringify(spec),
    prepare_spec_json: null,
    spec_revision: 1,
    desired_state: 'ready',
    allocation_generation: 'gen-1',
    prepare_attempt: 0,
    prepare_deadline_at: null,
    ready_generation: 'gen-1',
    setup_executed_generation: null,
    last_error: null,
    updated_at: 1,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('sandbox alarm external obligations', () => {
  it('runs reconcile, SCM renewal, status recheck, and provider deadline concurrently off the serial queue', async () => {
    const h = alarmHarness();
    const reconcile = deferred<void>();
    const scm = deferred<void>();
    const recheck = deferred<void>();
    const deadline = deferred<undefined>();
    const started: string[] = [];
    h.adapter.reconcileLaunch = vi.fn(() => {
      started.push('reconcile');
      return reconcile.promise;
    });
    h.adapter.allocationDeadline = vi.fn(() => {
      started.push('deadline');
      expect(h.queueDepth).toBe(0);
      return deadline.promise;
    });
    h.owners.workspaceScm.renewDue.mockImplementation(() => {
      started.push('scm');
      expect(h.queueDepth).toBe(0);
      return scm.promise;
    });
    h.owners.status.recheck.mockImplementation(() => {
      started.push('recheck');
      expect(h.queueDepth).toBe(0);
      return recheck.promise;
    });

    const running = runAlarm(h);
    await flushMicrotasks();
    expect(started.sort()).toEqual(['deadline', 'recheck', 'reconcile', 'scm']);
    expect(h.enqueueCalls).toBe(0);

    recheck.resolve();
    scm.resolve();
    reconcile.resolve();
    deadline.resolve(undefined);
    await running;
    await Promise.all(h.pending);
    expect(h.queueDepth).toBe(0);
  });

  it('keeps maintenance and arming in one serialized pass when no renewal is due', async () => {
    const h = alarmHarness();
    await runAlarm(h);
    await Promise.all(h.pending);
    expect(h.enqueueCalls).toBe(1);
    expect(h.owners.credentials.renewDue).not.toHaveBeenCalled();
  });

  it('does not start a route grant renewal before it is due', async () => {
    const h = alarmHarness();
    const future = Date.now() + 60_000;
    h.owners.credentials.nextRenewalAt.mockReturnValue(future);
    await runAlarm(h);
    await Promise.all(h.pending);
    expect(h.enqueueCalls).toBe(1);
    expect(h.owners.credentials.renewDue).not.toHaveBeenCalled();
    expect(h.storage.setAlarm).toHaveBeenCalledWith(future);
  });

  it('starts a route grant renewal that is due exactly now', async () => {
    const h = alarmHarness();
    const now = Date.now();
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      h.owners.credentials.nextRenewalAt.mockReturnValue(now);
      await runAlarm(h);
      await Promise.all(h.pending);
      expect(h.owners.credentials.renewDue).toHaveBeenCalledTimes(1);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('runs a due route grant renewal off the queue and arms in a second serialized pass', async () => {
    const h = alarmHarness();
    let renewalAtCalls = 0;
    const dueAt = Date.now();
    h.owners.credentials.nextRenewalAt.mockImplementation(() => {
      renewalAtCalls += 1;
      return renewalAtCalls === 1 ? dueAt : dueAt + 60_000;
    });
    const renewOrder: string[] = [];
    h.owners.credentials.renewDue.mockImplementation(async () => {
      renewOrder.push(`renew:${h.queueDepth}:${h.enqueueCalls}`);
      expect(h.queueDepth).toBe(0);
    });
    h.storage.setAlarm.mockImplementation(async (at: number) => {
      renewOrder.push(`arm:${h.queueDepth}:${h.enqueueCalls}:${at}`);
    });

    await runAlarm(h);
    await Promise.all(h.pending);
    expect(h.enqueueCalls).toBe(2);
    expect(h.owners.credentials.renewDue).toHaveBeenCalledTimes(1);
    expect(renewOrder[0]).toBe('renew:0:1');
    expect(renewOrder[1]).toBe(`arm:1:2:${dueAt + 60_000}`);
  });

  it('still runs the maintenance pass and arms the alarm before propagating a status recheck failure', async () => {
    const h = alarmHarness();
    const failure = new Error('status recheck failed');
    h.owners.status.recheck.mockRejectedValue(failure);
    h.owners.credentials.nextRenewalAt.mockImplementation(() => Date.now() + 60_000);

    await expect(runAlarm(h)).rejects.toBe(failure);
    await Promise.all(h.pending);
    expect(h.owners.sessions.redispatchStops).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
  });

  it('fetches the provider deadline once off the queue and reuses it when arming', async () => {
    const h = alarmHarness();
    const deadlineAt = Date.now() + 60_000;
    const allocationDeadline = vi.fn(async () => {
      expect(h.queueDepth).toBe(0);
      return { at: deadlineAt, reason: 'provider_lifetime_exhausted' as const };
    });
    h.adapter.allocationDeadline = allocationDeadline;

    await runAlarm(h);
    await Promise.all(h.pending);
    expect(allocationDeadline).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledWith(deadlineAt);
  });

  it('discards a prefetched provider deadline after the allocation identity changes', async () => {
    const h = alarmHarness();
    const staleDeadline = {
      at: Date.now() - 1_000,
      reason: 'provider_lifetime_exhausted' as const,
    };
    const freshDeadline = {
      at: Date.now() + 60_000,
      reason: 'provider_lifetime_exhausted' as const,
    };
    const allocationDeadline = vi.fn(async () => {
      if (allocationDeadline.mock.calls.length === 1) {
        h.state.allocationId = 'alloc-2';
        return staleDeadline;
      }
      return freshDeadline;
    });
    h.adapter.allocationDeadline = allocationDeadline;

    await runAlarm(h);
    await Promise.all(h.pending);
    expect(allocationDeadline.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(h.platform.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'provider-failed' })
    );
    expect(h.storage.setAlarm).toHaveBeenCalledWith(freshDeadline.at);
  });

  it('discards a prefetched provider deadline after the provider reference changes', async () => {
    const h = alarmHarness();
    const staleDeadline = {
      at: Date.now() - 1_000,
      reason: 'provider_lifetime_exhausted' as const,
    };
    const freshDeadline = {
      at: Date.now() + 60_000,
      reason: 'provider_lifetime_exhausted' as const,
    };
    const allocationDeadline = vi.fn(async (ref: string) => {
      if (ref === 'provider-ref-1') {
        h.state.providerRef = 'provider-ref-2';
        return staleDeadline;
      }
      return freshDeadline;
    });
    h.adapter.allocationDeadline = allocationDeadline;

    await runAlarm(h);
    await Promise.all(h.pending);
    expect(allocationDeadline).toHaveBeenCalledWith('provider-ref-1');
    expect(allocationDeadline).toHaveBeenCalledWith('provider-ref-2');
    expect(allocationDeadline.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(h.platform.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'provider-failed' })
    );
    expect(h.storage.setAlarm).toHaveBeenCalledWith(freshDeadline.at);
  });

  it('discards a prefetched provider deadline when the allocation starts stopping', async () => {
    const h = alarmHarness();
    const stopAt = Date.now() + 60_000;
    const allocationDeadline = vi.fn(async () => {
      h.state.kind = 'stopping';
      h.state.stopAt = stopAt;
      return {
        at: Date.now() - 1_000,
        reason: 'provider_lifetime_exhausted' as const,
      };
    });
    h.adapter.allocationDeadline = allocationDeadline;

    await runAlarm(h);
    await Promise.all(h.pending);
    expect(allocationDeadline).toHaveBeenCalledTimes(1);
    expect(h.platform.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'provider-failed' })
    );
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledWith(stopAt);
  });

  it('reuses the prefetched provider deadline when re-arming after a due route renewal', async () => {
    const h = alarmHarness();
    const now = Date.now();
    const renewalDueAt = now;
    const renewedAt = now + 120_000;
    const deadlineAt = now + 30_000;
    h.owners.credentials.nextRenewalAt.mockReturnValueOnce(renewalDueAt).mockReturnValue(renewedAt);
    const allocationDeadline = vi.fn(async () => {
      expect(h.queueDepth).toBe(0);
      return { at: deadlineAt, reason: 'provider_lifetime_exhausted' as const };
    });
    h.adapter.allocationDeadline = allocationDeadline;
    const order: string[] = [];
    h.owners.credentials.renewDue.mockImplementation(async () => {
      order.push(`renew:${h.queueDepth}:${h.enqueueCalls}`);
      expect(h.queueDepth).toBe(0);
    });
    h.storage.setAlarm.mockImplementation(async (at: number) => {
      order.push(`arm:${h.queueDepth}:${h.enqueueCalls}:${at}`);
    });

    await runAlarm(h);
    await Promise.all(h.pending);
    expect(allocationDeadline).toHaveBeenCalledTimes(1);
    expect(h.enqueueCalls).toBe(2);
    expect(order).toEqual(['renew:0:1', `arm:1:2:${deadlineAt}`]);
  });

  it('fetches the current provider deadline when renewal changes the provider reference', async () => {
    const h = alarmHarness();
    const now = Date.now();
    const renewalDueAt = now;
    const renewedAt = now + 120_000;
    const oldDeadlineAt = now + 60_000;
    const newDeadlineAt = now + 90_000;
    h.owners.credentials.nextRenewalAt.mockReturnValueOnce(renewalDueAt).mockReturnValue(renewedAt);
    const allocationDeadline = vi.fn(async (ref: string) => ({
      at: ref === 'provider-ref-1' ? oldDeadlineAt : newDeadlineAt,
      reason: 'provider_lifetime_exhausted' as const,
    }));
    h.adapter.allocationDeadline = allocationDeadline;
    h.owners.credentials.renewDue.mockImplementation(async () => {
      h.state.providerRef = 'provider-ref-2';
    });

    await runAlarm(h);
    await Promise.all(h.pending);
    expect(allocationDeadline.mock.calls.map(([ref]) => ref)).toEqual([
      'provider-ref-1',
      'provider-ref-2',
    ]);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledWith(newDeadlineAt);
  });

  it('renews and re-arms after the first serialized pass throws with renewal deferred', async () => {
    const h = alarmHarness();
    const dueAt = Date.now();
    h.owners.credentials.nextRenewalAt.mockReturnValueOnce(dueAt).mockReturnValue(dueAt + 60_000);
    const failure = new Error('allocation read failed');
    h.owners.allocation.read
      .mockResolvedValueOnce(h.state)
      .mockResolvedValueOnce(h.state)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(h.state);

    await expect(runAlarm(h)).rejects.toBe(failure);
    await Promise.all(h.pending);
    expect(h.owners.credentials.renewDue).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledWith(dueAt + 60_000);
  });

  it('renews and re-arms when teardown retry postponement throws with renewal deferred', async () => {
    const h = alarmHarness();
    const dueAt = Date.now();
    h.owners.credentials.nextRenewalAt.mockReturnValueOnce(dueAt).mockReturnValue(dueAt + 60_000);
    const failure = new Error('teardown retry postponement failed');
    h.owners.teardown.postponeDueRetry.mockImplementationOnce(() => {
      throw failure;
    });

    await expect(runAlarm(h)).rejects.toBe(failure);
    await Promise.all(h.pending);
    expect(h.owners.credentials.renewDue).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
  });
});

describe('expired route notifications', () => {
  it('still notifies workspace preparation settled when a failed notification rejects', async () => {
    const now = Date.now();
    const expiredAt = now - 1_000;
    const first = routeRow('workspace_first', expiredAt);
    const second = routeRow('workspace_second', expiredAt);
    const { db } = fakeDb([first, second]);
    const states: string[] = [];
    const failure = new Error('session notification failed');
    const notify = vi.fn(async (sessionId: string, update: { state: string }) => {
      states.push(`${sessionId}:${update.state}`);
      if (sessionId === 'workspace_first' && update.state === 'failed') throw failure;
    });
    const ctx = {
      db,
      acceptedHandles: {},
      now: () => now,
      routePreparationMs: 60_000,
      sendPrepare: () => {},
      releasePreparation: () => {},
      notify,
      markInteractive: () => {},
      issueGrant: async () => {
        throw new Error('unexpected grant issuance');
      },
      publishGrant: () => {},
      announceRestart: () => {},
    } as unknown as RouteContext;

    await expect(failExpiredRoutes(ctx)).rejects.toBe(failure);
    expect(states).toContain('workspace_first:failed');
    expect(states).toContain('workspace_second:failed');
    expect(states).toContain('workspace_first:workspace-preparation-settled');
    expect(states).toContain('workspace_second:workspace-preparation-settled');
    expect(states.indexOf('workspace_first:workspace-preparation-settled')).toBeGreaterThan(
      states.indexOf('workspace_second:failed')
    );
  });

  it('waits for every workspace-preparation-settled notification before reporting failures', async () => {
    const now = Date.now();
    const first = { ...routeRow('workspace_first', now), state: 'ready' };
    const second = { ...routeRow('workspace_second', now), state: 'ready' };
    const { db } = fakeDb([first, second]);
    const failure = new Error('session notification failed');
    const pending = deferred<void>();
    let secondSettled = false;
    const notify = vi.fn((sessionId: string) => {
      if (sessionId === 'workspace_first') return Promise.reject(failure);
      return pending.promise.then(() => {
        secondSettled = true;
      });
    });
    const running = notifyWorkspacePreparationSettled({ db, notify });
    let observed: 'pending' | 'resolved' | { reason: unknown } = 'pending';
    void running.then(
      () => {
        observed = 'resolved';
      },
      reason => {
        observed = { reason };
      }
    );
    await flushMicrotasks();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(observed).toBe('pending');
    pending.resolve();
    await expect(running).rejects.toBe(failure);
    expect(secondSettled).toBe(true);
    expect(observed).toEqual({ reason: failure });
  });

  it('commits all expiries before notifying concurrently and settles workspace preparation once', async () => {
    const now = Date.now();
    const expiredAt = now - 1_000;
    const first = routeRow('workspace_first', expiredAt);
    const second = routeRow('workspace_second', expiredAt);
    const { db } = fakeDb([first, second]);
    type PendingNotification = {
      sessionId: string;
      state: string;
      resolve: () => void;
    };
    const pending: PendingNotification[] = [];
    const notify = vi.fn((sessionId: string, update: { state: string }) => {
      const waiter = deferred<void>();
      pending.push({ sessionId, state: update.state, resolve: waiter.resolve });
      return waiter.promise;
    });
    const releasePreparation = vi.fn();
    const ctx = {
      db,
      acceptedHandles: {},
      now: () => now,
      routePreparationMs: 60_000,
      sendPrepare: () => {},
      releasePreparation,
      notify,
      markInteractive: () => {},
      issueGrant: async () => {
        throw new Error('unexpected grant issuance');
      },
      publishGrant: () => {},
      announceRestart: () => {},
    } as unknown as RouteContext;

    const running = failExpiredRoutes(ctx);
    await flushMicrotasks();
    expect(releasePreparation).toHaveBeenCalledTimes(2);
    expect(pending.map(entry => entry.state)).toEqual(['failed', 'failed']);
    expect(pending.map(entry => entry.sessionId).sort()).toEqual([
      'workspace_first',
      'workspace_second',
    ]);

    for (const entry of pending.splice(0)) entry.resolve();
    await flushMicrotasks();
    expect(pending.map(entry => entry.state)).toEqual([
      'workspace-preparation-settled',
      'workspace-preparation-settled',
    ]);
    for (const entry of pending.splice(0)) entry.resolve();
    await running;
  });

  it('releases the queue while expired-route notifications are pending', async () => {
    const now = Date.now();
    const h = alarmHarness({}, [routeRow('workspace_expired', now - 1_000)]);
    h.owners.credentials.nextRenewalAt.mockReturnValue(now + 60_000);
    const notification = deferred<void>();
    const failedStarted = deferred<void>();
    const states: string[] = [];
    const notify = vi.fn((sessionId: string, update: { state: string }) => {
      states.push(`${sessionId}:${update.state}`);
      if (update.state === 'failed') {
        failedStarted.resolve();
        return notification.promise;
      }
      return Promise.resolve();
    });
    const context = h.owners.routes.context;
    h.owners.routes.context = () => ({ ...context(), notify });

    const running = runAlarm(h);
    await failedStarted.promise;
    let progressed = false;
    const queued = h.platform.enqueue(async () => {
      progressed = true;
    });
    await flushMicrotasks();
    expect(progressed).toBe(true);
    expect(h.storage.setAlarm).not.toHaveBeenCalled();
    notification.resolve();
    await running;
    await queued;
    await Promise.all(h.pending);
    expect(states).toEqual([
      'workspace_expired:failed',
      'workspace_expired:workspace-preparation-settled',
    ]);
    expect(h.owners.credentials.renewDue).not.toHaveBeenCalled();
    expect(h.storage.setAlarm).toHaveBeenCalled();
  });

  it('skips settled notifications when a new preparing route appears during a failed notification', async () => {
    const now = Date.now();
    const h = alarmHarness({}, [routeRow('workspace_expired', now - 1_000)]);
    const notification = deferred<void>();
    const failedStarted = deferred<void>();
    const states: string[] = [];
    const notify = vi.fn((sessionId: string, update: { state: string }) => {
      states.push(`${sessionId}:${update.state}`);
      if (update.state === 'failed') {
        failedStarted.resolve();
        return notification.promise;
      }
      return Promise.resolve();
    });
    const context = h.owners.routes.context;
    h.owners.routes.context = () => ({ ...context(), notify });

    const running = runAlarm(h);
    await failedStarted.promise;
    h.rows.push(routeRow('workspace_new', now + 60_000));
    notification.resolve();
    await running;
    await Promise.all(h.pending);
    expect(states).toEqual(['workspace_expired:failed']);
  });

  it('starts a due route grant renewal while expired-route notifications are pending', async () => {
    const now = Date.now();
    const h = alarmHarness({}, [routeRow('workspace_expired', now - 1_000)]);
    const dueAt = now;
    h.owners.credentials.nextRenewalAt.mockReturnValueOnce(dueAt).mockReturnValue(dueAt + 60_000);
    const notification = deferred<void>();
    const failedStarted = deferred<void>();
    const renewal = deferred<void>();
    h.owners.credentials.renewDue.mockImplementation(() => {
      expect(h.queueDepth).toBe(0);
      return renewal.promise;
    });
    const notify = vi.fn((sessionId: string, update: { state: string }) => {
      if (update.state === 'failed') {
        failedStarted.resolve();
        return notification.promise;
      }
      return Promise.resolve();
    });
    const context = h.owners.routes.context;
    h.owners.routes.context = () => ({ ...context(), notify });

    const running = runAlarm(h);
    await failedStarted.promise;
    await flushMicrotasks();
    expect(h.owners.credentials.nextRenewalAt).toHaveBeenCalledWith([
      expect.objectContaining({ sessionId: 'workspace_expired' }),
    ]);
    expect(h.owners.credentials.renewDue).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).not.toHaveBeenCalled();

    notification.resolve();
    await flushMicrotasks();
    expect(h.storage.setAlarm).not.toHaveBeenCalled();
    renewal.resolve();
    await running;
    await Promise.all(h.pending);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledWith(dueAt + 60_000);
  });

  it('waits for pending notifications before re-arming when renewal fails', async () => {
    const now = Date.now();
    const h = alarmHarness({}, [routeRow('workspace_expired', now - 1_000)]);
    h.owners.credentials.nextRenewalAt.mockReturnValue(now);
    const notification = deferred<void>();
    const failedStarted = deferred<void>();
    const failure = new Error('route grant renewal failed');
    h.owners.credentials.renewDue.mockRejectedValue(failure);
    const notify = vi.fn((sessionId: string, update: { state: string }) => {
      if (update.state === 'failed') {
        failedStarted.resolve();
        return notification.promise;
      }
      return Promise.resolve();
    });
    const context = h.owners.routes.context;
    h.owners.routes.context = () => ({ ...context(), notify });
    const backoff: SandboxAlarmBackoff = new Map();

    const running = runSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      backoff
    );
    await failedStarted.promise;
    await flushMicrotasks();
    expect(h.owners.credentials.renewDue).toHaveBeenCalledTimes(1);
    expect(backoff.get(SANDBOX_ALARM_OBLIGATIONS.renewRouteGrants)).toBeGreaterThan(now);
    expect(h.storage.setAlarm).not.toHaveBeenCalled();

    notification.resolve();
    await running;
    await Promise.all(h.pending);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
  });

  it('backs off and re-arms when an expired-route notification fails', async () => {
    const now = Date.now();
    const h = alarmHarness({}, [routeRow('workspace_expired', now - 1_000)]);
    h.owners.credentials.nextRenewalAt.mockReturnValue(now + 60_000);
    const failure = new Error('expired route notification failed');
    const notify = vi.fn(async () => {
      throw failure;
    });
    const context = h.owners.routes.context;
    h.owners.routes.context = () => ({ ...context(), notify });
    const backoff: SandboxAlarmBackoff = new Map();

    await runSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      backoff
    );
    await Promise.all(h.pending);
    expect(notify).toHaveBeenCalledWith(
      'workspace_expired',
      expect.objectContaining({ state: 'failed' })
    );
    expect(backoff.get(SANDBOX_ALARM_OBLIGATIONS.expiredRoutes)).toBeGreaterThan(now);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
  });

  it('skips the initial renewal scan while grant renewal is backed off', async () => {
    const h = alarmHarness();
    h.owners.credentials.nextRenewalAt.mockReturnValue(Date.now());
    const backoff: SandboxAlarmBackoff = new Map([
      [SANDBOX_ALARM_OBLIGATIONS.renewRouteGrants, Date.now() + 60_000],
    ]);
    await runSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      backoff
    );
    await Promise.all(h.pending);
    expect(h.owners.credentials.nextRenewalAt).toHaveBeenCalledTimes(1);
    expect(h.owners.credentials.nextRenewalAt).toHaveBeenCalledWith([]);
    expect(h.owners.credentials.renewDue).not.toHaveBeenCalled();
    expect(h.routeSelects).toBe(2);
  });
});

describe('sandbox alarm route snapshot', () => {
  it('loads routes once and shares them across alarm candidate consumers', async () => {
    const now = Date.now();
    const routeDeadline = now + 30_000;
    const createDeadline = now + 60_000;
    const diskAllocation = {
      allocationId: 'alloc-1',
      runtimeIdentity: 'runtime-1',
      owner: {
        sandboxId: 'sbx-alarm-test',
        workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
        directory: '/workspace',
        userId: 'user-1',
      },
      lastMutationAt: now,
    };
    const h = alarmHarness(
      { kind: 'creating', createDeadlineAt: createDeadline },
      [routeRow('workspace_route', routeDeadline)],
      diskAllocation
    );

    await armSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      new Map(),
      h.state
    );

    expect(h.routeSelects).toBe(1);
    expect(h.owners.credentials.nextRenewalAt).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ sessionId: 'workspace_route' })])
    );
    expect(h.storage.setAlarm).toHaveBeenCalledWith(routeDeadline);
  });
});

describe('sandbox alarm maintenance pass work and invalidation', () => {
  it('suppresses alarm-originated dispatch re-arming and threads dispatch state', async () => {
    const now = Date.now();
    const h = alarmHarness({
      kind: 'connected',
      allocationId: 'alloc-1',
      connectionId: 'conn-1',
      providerRef: 'provider-ref-1',
      lastActivityAt: now,
      lastFrameAt: now,
    });
    h.owners.lease.nextCheckAt = () => now + 60_000;
    const reschedule = vi.fn(async () => {});
    h.platform.reschedule = reschedule as never;
    const dispatches: Array<{ event: unknown; options?: { suppressReschedule?: boolean } }> = [];
    h.platform.dispatch = vi.fn(
      async (event: unknown, _commit?: unknown, options?: { suppressReschedule?: boolean }) => {
        dispatches.push({ event, options });
        if (options?.suppressReschedule !== true) await reschedule();
        return h.state;
      }
    ) as never;
    h.owners.allocation.read.mockClear();

    await runAlarm(h);
    await Promise.all(h.pending);

    expect(reschedule).not.toHaveBeenCalled();
    expect(dispatches.length).toBeGreaterThan(0);
    expect(dispatches.every(entry => entry.options?.suppressReschedule === true)).toBe(true);
    expect(h.owners.allocation.read).toHaveBeenCalledTimes(3);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
  });

  it('re-arms ordinary dispatches while suppressing an explicit alarm dispatch', async () => {
    const h = alarmHarness();
    const event = {
      type: 'socket-closed',
      at: Date.now(),
      allocationId: 'other',
      connectionId: 'other',
      origin: 'peer',
    } as const;

    await applyAllocationEvent(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      event
    );
    expect(h.platform.reschedule).toHaveBeenCalledTimes(1);

    h.platform.reschedule.mockClear();
    await applyAllocationEvent(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      event,
      undefined,
      { suppressReschedule: true }
    );
    expect(h.platform.reschedule).not.toHaveBeenCalled();
  });

  it('re-reads a workspace spec changed during the pass instead of reusing a stale snapshot', async () => {
    const now = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const spec = workspaceSpecRow({
      desired_state: 'preparing',
      allocation_generation: 'gen-1',
      prepare_attempt: 1,
      prepare_deadline_at: now - 1_000,
    });
    const h = alarmHarness(
      {
        kind: 'connected',
        allocationId: 'alloc-1',
        connectionId: 'conn-1',
        providerRef: 'provider-ref-1',
        lastActivityAt: now,
        lastFrameAt: now,
      },
      [],
      undefined,
      spec
    );
    h.owners.lease.nextCheckAt = () => now + 60_000;

    await runAlarm(h);
    await Promise.all(h.pending);

    expect(h.workspaceSpecRow?.desired_state).toBe('stopped');
    expect(h.workspaceSpecRow?.prepare_deadline_at).toBeNull();
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledWith(now + CONTROL_PLANE_TIMERS.sandbox.heartbeatMs);
  });

  it('uses the state committed by a nested socket-close dispatch for the rest of the pass', async () => {
    const now = Date.now();
    const lastFrameAt = now - CONTROL_PLANE_TIMERS.sandbox.heartbeatMs - 1_000;
    const h = alarmHarness(
      {
        kind: 'connected',
        allocationId: 'alloc-1',
        connectionId: 'conn-1',
        providerRef: 'provider-ref-1',
        lastActivityAt: now,
        lastFrameAt,
      },
      [],
      undefined,
      workspaceSpecRow()
    );
    h.owners.lease.nextCheckAt = () => now + 60_000;
    Object.assign(h.owners.wrapper, { closeTimedOut: vi.fn() });
    Object.assign(h.owners.pending, { disconnect: vi.fn() });
    let current = h.state;
    h.owners.allocation.read.mockImplementation(async () => current);
    h.owners.allocation.commit.mockImplementation(async (next: AllocationState) => {
      current = next;
    });
    h.platform.dispatch = vi.fn(
      async (
        event: Parameters<typeof applyAllocationEvent>[4],
        commit?: Parameters<typeof applyAllocationEvent>[5],
        options?: Parameters<typeof applyAllocationEvent>[6]
      ) =>
        applyAllocationEvent(
          h.platform as never,
          h.storage as never,
          h.db,
          h.owners as never,
          event,
          commit,
          options
        )
    ) as never;

    await runAlarm(h);
    await Promise.all(h.pending);

    expect(current.kind).toBe('disconnected');
    expect(h.owners.credentials.refreshReadyRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'disconnected' })
    );
    expect(h.owners.processes.reconcileWorkspaceProcessSignals).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'disconnected' })
    );
    expect(h.platform.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'socket-closed' }),
      undefined,
      expect.objectContaining({ suppressReschedule: true, snapshot: expect.any(Object) })
    );
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm.mock.calls[0]?.[0]).toBeGreaterThan(now + 1_000);
  });

  it('hydrates routes and validates the workspace spec once across an unchanged full pass', async () => {
    const now = Date.now();
    const diskAllocation = {
      allocationId: 'alloc-1',
      runtimeIdentity: 'runtime-1',
      idleConnectionId: 'conn-1',
      owner: {
        sandboxId: 'sbx-alarm-test',
        workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
        directory: '/workspace',
        userId: 'user-1',
      },
      lastMutationAt: now,
    };
    const h = alarmHarness(
      {
        kind: 'connected',
        allocationId: 'alloc-1',
        connectionId: 'conn-1',
        providerRef: 'provider-ref-1',
        lastActivityAt: now,
        lastFrameAt: now,
      },
      [
        { ...routeRow('workspace_route_1', now + 30_000), state: 'ready' },
        { ...routeRow('workspace_route_2', now + 30_000), state: 'ready' },
        { ...routeRow('workspace_route_3', now + 30_000), state: 'ready' },
      ],
      diskAllocation,
      workspaceSpecRow()
    );
    h.adapter.workspaceSnapshots = { capture: vi.fn(async () => ({ status: 'failed' })) };
    h.owners.stop.inFlight = () => true;
    h.owners.lease.nextCheckAt = () => now + 60_000;
    h.owners.allocation.commit = vi.fn(
      async (_state: AllocationState, _previous: AllocationState) => {}
    );
    h.owners.routes.applyEffects = vi.fn(async () => {});
    h.owners.routes.failPreparing = vi.fn(async () => {});
    h.platform.dispatch = vi.fn(
      async (
        event: Parameters<typeof applyAllocationEvent>[4],
        commit?: Parameters<typeof applyAllocationEvent>[5],
        options?: Parameters<typeof applyAllocationEvent>[6]
      ) =>
        applyAllocationEvent(
          h.platform as never,
          h.storage as never,
          h.db,
          h.owners as never,
          event,
          commit,
          options
        )
    ) as never;

    await runAlarm(h);
    await Promise.all(h.pending);

    expect(h.fullRouteHydrations).toBeLessThanOrEqual(3);
    expect(h.fullWorkspaceSpecHydrations).toBeLessThanOrEqual(3);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
  });

  it('invalidates a route snapshot before persisting an expired route', async () => {
    const now = Date.now();
    const h = alarmHarness({}, [routeRow('workspace_expired', now - 1_000)]);
    const snapshot = { routes: await listRoutes(h.db) };

    const expired = await expireOverdueRoutes(h.owners.routes.context(), snapshot);

    expect(expired.map(route => route.sessionId)).toEqual(['workspace_expired']);
    expect(snapshot.routes).toBeUndefined();
    expect(h.rows[0]?.state).toBe('failed');
  });

  it('uses the updated route set after expiring overdue routes in a full pass', async () => {
    const now = Date.now();
    const freshDeadline = now + 30_000;
    const h = alarmHarness({}, [
      routeRow('workspace_expired', now - 1_000),
      routeRow('workspace_fresh', freshDeadline),
    ]);
    h.owners.credentials.nextRenewalAt.mockReturnValue(now + 60_000);

    await runAlarm(h);
    await Promise.all(h.pending);

    expect(h.rows.find(row => row.session_id === 'workspace_expired')?.state).toBe('failed');
    expect(h.storage.setAlarm).toHaveBeenCalledWith(freshDeadline);
  });
});
