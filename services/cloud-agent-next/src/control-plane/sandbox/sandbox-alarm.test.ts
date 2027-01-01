import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialAllocationState, type AllocationState } from './allocation.js';
import {
  createRouteSnapshotCache,
  failExpiredRoutes,
  notifyWorkspacePreparationSettled,
  type RouteContext,
} from './routes.js';
import { armSandboxAlarm, runSandboxAlarm, type SandboxAlarmBackoff } from './sandbox-alarm.js';
import { applyAllocationEvent } from './allocation-events.js';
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
  const specRow = workspaceSpecRow;
  let routeSelects = 0;
  let routeFullSelects = 0;
  let routeProjectedSelects = 0;
  let workspaceSpecSelects = 0;
  const selectQuery = (table: unknown, condition?: unknown, fields?: unknown) => {
    const selected = () => {
      if (table === workspaceDiskAllocation) {
        return diskAllocation === undefined ? [] : [{ id: 'current', data: diskAllocation }];
      }
      if (table === workspaceSpecTable) {
        workspaceSpecSelects += 1;
        if (specRow === undefined) return [];
        if (condition === undefined) return [specRow];
        const id = conditionValue(condition);
        return id === undefined || id === specRow.id ? [specRow] : [];
      }
      if (table !== routesTable) return [];
      if (condition === undefined) {
        routeSelects += 1;
        if (fields === undefined) routeFullSelects += 1;
        else routeProjectedSelects += 1;
        return rows;
      }
      const id = conditionValue(condition);
      return rows.filter(row => row.session_id === id);
    };
    const query = {
      where(next: unknown) {
        return selectQuery(table, next, fields);
      },
      get: () => selected()[0],
      all: () => selected(),
      then: (resolve: (value: RouteRow[]) => unknown) => Promise.resolve(selected()).then(resolve),
    };
    return query;
  };
  const db = {
    $client: {},
    select: (fields?: unknown) => ({
      from: (table: unknown) => selectQuery(table, undefined, fields),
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
      set: (values: RouteRow) => {
        const apply = () => {
          if (table === workspaceSpecTable && specRow !== undefined) Object.assign(specRow, values);
        };
        return {
          where: () => ({
            run: () => {
              apply();
            },
            returning: () => ({
              all: () => {
                apply();
                return [];
              },
              get: () => {
                apply();
                return undefined;
              },
            }),
          }),
        };
      },
    }),
    delete: () => ({
      where: () => ({
        run: () => {},
        returning: () => ({
          all: () => [],
          get: () => undefined,
        }),
      }),
    }),
    transaction: (fn: (tx: unknown) => void) => fn(db),
    transactionSync: (fn: () => void) => fn(),
  };
  return {
    db: db as never,
    rows,
    get routeSelects() {
      return routeSelects;
    },
    get routeFullSelects() {
      return routeFullSelects;
    },
    get routeProjectedSelects() {
      return routeProjectedSelects;
    },
    get workspaceSpecSelects() {
      return workspaceSpecSelects;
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
    dispatch: vi.fn(async (..._args: unknown[]) => state),
    reschedule: vi.fn(async (..._args: unknown[]) => {}),
    armBy: vi.fn(async (..._args: unknown[]) => {}),
  };
  const fake = fakeDb(routeRows, diskAllocation, workspaceSpecRow);
  const db = fake.db;
  const adapter: Record<string, unknown> = {};
  const owners = {
    allocation: {
      read: vi.fn(async () => state),
      commit: vi.fn(
        async (_state: AllocationState, _previous: AllocationState, _commit?: () => void) => {}
      ),
    },
    provider: {
      adapter: () => adapter,
      durable: () => true,
      kind: () => 'cloudflare-containers',
      pin: () => null,
      allocationName: () => 'sbx-alarm-test',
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
      nextCheckAt: () => null,
      scheduleFirstCheck: () => null,
      admit: vi.fn(async () => ({ ok: true as const })),
      readBillingAdmission: () => undefined,
      recordBillingAdmission: vi.fn(),
    },
    stop: {
      inFlight: () => false,
      factory: vi.fn(
        (): { grantId: string; allocationId: string | null; forceAt: number | null } | undefined =>
          undefined
      ),
      lease: vi.fn((): { allocationId: string; forceAt: number | null } | undefined => undefined),
      setFactory: vi.fn(),
      setLease: vi.fn(),
      setReconnectRetry: vi.fn(),
      bumpEpochSync: vi.fn(),
      read: vi.fn(async () => ({ epoch: 0, at: 0 })),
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
      settleProcesses: vi.fn(),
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
    get routeFullSelects() {
      return fake.routeFullSelects;
    },
    get routeProjectedSelects() {
      return fake.routeProjectedSelects;
    },
    get workspaceSpecSelects() {
      return fake.workspaceSpecSelects;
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

function workspaceSpecRow(overrides: RouteRow = {}): RouteRow {
  return {
    id: 'current',
    workspace_id: 'worktree_00000000-0000-4000-8000-000000000001',
    contract: 'sandbox_v1',
    harness: 'kilo2',
    origin: null,
    idle_timeout_ms: null,
    spec_json: JSON.stringify({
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
    }),
    prepare_spec_json: null,
    spec_revision: 1,
    desired_state: 'ready',
    allocation_generation: null,
    prepare_attempt: 0,
    prepare_deadline_at: null,
    ready_generation: null,
    setup_executed_generation: null,
    last_error: null,
    updated_at: 1,
    ...overrides,
  };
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

describe('sandbox alarm work bounds', () => {
  it('bounds route hydrations, spec reads and candidate computations for a stable pass', async () => {
    const now = Date.now();
    const routes = Array.from({ length: 6 }, (_, index) =>
      routeRow(`workspace_${index}`, now + 30_000 + index)
    );
    const h = alarmHarness(
      { kind: 'creating', createDeadlineAt: now + 60_000 },
      routes,
      undefined,
      workspaceSpecRow()
    );
    h.owners.credentials.nextRenewalAt.mockReturnValue(now + 120_000);
    const backoff: SandboxAlarmBackoff = new Map();

    await runSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      backoff
    );
    await Promise.all(h.pending);

    expect(h.routeFullSelects).toBe(2);
    expect(h.routeProjectedSelects).toBe(1);
    expect(h.workspaceSpecSelects).toBeLessThanOrEqual(6);
    expect(h.owners.credentials.nextRenewalAt).toHaveBeenCalledTimes(2);
    expect(h.storage.setAlarm).toHaveBeenCalledWith(now + 30_000);
  });

  it('reads the workspace spec once for every eligible route in one arm', async () => {
    const now = Date.now();
    const routes = ['a', 'b', 'c'].map(sessionId => ({
      ...routeRow(`workspace_${sessionId}`, now + 60_000),
      state: 'ready',
    }));
    const diskAllocation = {
      allocationId: 'alloc-1',
      runtimeIdentity: 'runtime-1',
      owner: {
        sandboxId: 'sbx-alarm-test',
        workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
        directory: '/workspace',
        userId: 'user-1',
      },
      idleConnectionId: 'conn-1',
      lastMutationAt: now,
    };
    const h = alarmHarness(
      {
        kind: 'connected',
        allocationId: 'alloc-1',
        connectionId: 'conn-1',
        providerRef: 'provider-ref-1',
        lastFrameAt: now,
        lastActivityAt: now,
      },
      routes,
      diskAllocation,
      workspaceSpecRow()
    );
    h.adapter.workspaceSnapshots = {
      provider: 'cloudflare-containers',
      capture: vi.fn(),
    };

    await armSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      new Map(),
      h.state
    );

    expect(h.routeFullSelects).toBe(1);
    expect(h.workspaceSpecSelects).toBe(1);
  });

  it('defers candidate computation for alarm-originated dispatches on the real allocation-event path', async () => {
    const now = Date.now();
    const createDeadline = now + 60_000;
    const h = alarmHarness({
      kind: 'creating',
      allocationId: 'alloc-1',
      providerRef: 'provider-ref-1',
      createDeadlineAt: createDeadline,
    });
    let stored = { ...h.state };
    h.owners.allocation.read.mockImplementation(async () => stored);
    h.owners.allocation.commit = vi.fn(
      async (next: AllocationState, _previous: AllocationState, commit?: () => void) => {
        commit?.();
        stored = next;
      }
    );
    const backoff: SandboxAlarmBackoff = new Map();
    h.platform.reschedule.mockImplementation(async (...args: unknown[]) => {
      const state = args[0] as AllocationState | undefined;
      await armSandboxAlarm(
        h.platform as never,
        h.storage as never,
        h.db,
        h.owners as never,
        backoff,
        state ?? (await h.owners.allocation.read())
      );
    });
    h.platform.dispatch.mockImplementation((...args: unknown[]) =>
      applyAllocationEvent(
        h.platform as never,
        h.storage as never,
        h.db,
        h.owners as never,
        args[0] as Parameters<typeof applyAllocationEvent>[4],
        args[1] as Parameters<typeof applyAllocationEvent>[5],
        args[2] as Parameters<typeof applyAllocationEvent>[6]
      )
    );
    h.owners.credentials.nextRenewalAt.mockReturnValue(createDeadline + 60_000);

    await runSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      backoff
    );
    await Promise.all(h.pending);

    expect(h.owners.credentials.nextRenewalAt).toHaveBeenCalledTimes(2);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledWith(createDeadline);
  });

  it('rereads the allocation and refreshes reads after a post-commit dispatch failure', async () => {
    const now = Date.now();
    const h = alarmHarness({
      kind: 'connected',
      allocationId: 'alloc-1',
      connectionId: 'conn-1',
      providerRef: 'provider-ref-1',
      lastFrameAt: null,
      lastActivityAt: now - CONTROL_PLANE_TIMERS.sandbox.idleMs - 1_000,
    });
    let stored = { ...h.state };
    h.owners.allocation.read.mockImplementation(async () => stored);
    h.owners.allocation.commit = vi.fn(
      async (next: AllocationState, _previous: AllocationState, commit?: () => void) => {
        commit?.();
        stored = next;
      }
    );
    const failure = new Error('route effect failed after commit');
    h.owners.routes.applyEffects.mockRejectedValueOnce(failure);
    h.platform.dispatch.mockImplementation((...args: unknown[]) =>
      applyAllocationEvent(
        h.platform as never,
        h.storage as never,
        h.db,
        h.owners as never,
        args[0] as Parameters<typeof applyAllocationEvent>[4],
        args[1] as Parameters<typeof applyAllocationEvent>[5],
        args[2] as Parameters<typeof applyAllocationEvent>[6]
      )
    );
    const backoff: SandboxAlarmBackoff = new Map();

    await runSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      backoff
    );
    await Promise.all(h.pending);

    expect(stored.kind).toBe('stopping');
    expect(backoff.get(SANDBOX_ALARM_OBLIGATIONS.allocationTick)).toBeGreaterThan(now);
    expect(h.storage.setAlarm).toHaveBeenCalledWith(stored.stopAt);
  });

  it('refreshes the shared workspace spec after a stop mutation in the pass', async () => {
    const now = Date.now();
    const spec = workspaceSpecRow();
    const h = alarmHarness(
      {
        kind: 'connected',
        allocationId: 'alloc-1',
        connectionId: 'conn-1',
        providerRef: 'provider-ref-1',
        lastFrameAt: now,
        lastActivityAt: now + 60_000,
      },
      [],
      undefined,
      spec
    );
    let stored = { ...h.state };
    h.owners.allocation.read.mockImplementation(async () => stored);
    h.owners.allocation.commit = vi.fn(
      async (next: AllocationState, _previous: AllocationState, commit?: () => void) => {
        commit?.();
        stored = next;
      }
    );
    h.owners.stop.lease.mockReturnValue({ allocationId: 'alloc-1', forceAt: now - 1_000 });
    h.platform.dispatch.mockImplementation((...args: unknown[]) =>
      applyAllocationEvent(
        h.platform as never,
        h.storage as never,
        h.db,
        h.owners as never,
        args[0] as Parameters<typeof applyAllocationEvent>[4],
        args[1] as Parameters<typeof applyAllocationEvent>[5],
        args[2] as Parameters<typeof applyAllocationEvent>[6]
      )
    );

    await runSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      new Map()
    );
    await Promise.all(h.pending);

    expect(spec.desired_state).toBe('stopped');
    expect(stored.kind).toBe('stopping');
    expect(h.storage.setAlarm).toHaveBeenCalledWith(stored.stopAt);
  });

  it('refreshes the shared workspace spec after a preparation mutation in the pass', async () => {
    const now = Date.now();
    const spec = workspaceSpecRow({
      desired_state: 'preparing',
      allocation_generation: 'gen-1',
      prepare_attempt: 2,
      prepare_deadline_at: now - 1_000,
    });
    const h = alarmHarness(
      { kind: 'disconnected', allocationId: null, providerRef: null },
      [],
      undefined,
      spec
    );

    await runSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      new Map()
    );
    await Promise.all(h.pending);

    expect(spec.desired_state).toBe('stopped');
    expect(spec.prepare_deadline_at).toBeNull();
    expect(h.storage.setAlarm).not.toHaveBeenCalled();
  });

  it('expires preparing routes at the deadline boundary and with a null stored deadline', async () => {
    const now = Date.now();
    const h = alarmHarness({}, [
      routeRow('workspace_equal', now),
      { ...routeRow('workspace_null', now + 60_000), attempt_deadline_at: null },
    ]);
    h.owners.credentials.nextRenewalAt.mockReturnValue(now + 120_000);
    const notify = vi.fn(async () => {});
    const context = h.owners.routes.context;
    h.owners.routes.context = () => ({ ...context(), notify });

    await runSandboxAlarm(
      h.platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      new Map()
    );
    await Promise.all(h.pending);

    expect(notify).toHaveBeenCalledWith(
      'workspace_equal',
      expect.objectContaining({ state: 'failed' })
    );
    expect(notify).toHaveBeenCalledWith(
      'workspace_null',
      expect.objectContaining({ state: 'failed' })
    );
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

  it('reloads one route snapshot view without discarding the other', async () => {
    const start = Date.now();
    let now = start;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const h = alarmHarness({}, [routeRow('workspace_a', start + 60_000)]);
      const cache = createRouteSnapshotCache(h.db);
      expect(await cache.list()).toHaveLength(1);
      now = start + 40_000;
      expect(await cache.deadlineCandidates()).toHaveLength(1);
      expect(h.routeFullSelects).toBe(1);
      expect(h.routeProjectedSelects).toBe(1);
      now = start + 61_000;
      expect(await cache.list()).toHaveLength(1);
      expect(h.routeFullSelects).toBe(2);
      expect(await cache.deadlineCandidates()).toHaveLength(1);
      expect(h.routeProjectedSelects).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('defers reschedule and nested dispatch requests made by route effects', async () => {
    const now = Date.now();
    const h = alarmHarness({
      kind: 'stopping',
      allocationId: 'alloc-1',
      providerRef: 'provider-ref-1',
    });
    let stored = { ...h.state };
    h.owners.allocation.read.mockImplementation(async () => stored);
    h.owners.allocation.commit = vi.fn(
      async (next: AllocationState, _previous: AllocationState, commit?: () => void) => {
        commit?.();
        stored = next;
      }
    );
    const rawReschedule = vi.fn(async () => {});
    const rawDispatch = vi.fn(async (..._args: unknown[]) => stored);
    const onDeferredReschedule = vi.fn();
    let effectState: AllocationState | null = null;
    h.owners.routes.applyEffects = vi.fn(async (...args: unknown[]) => {
      const next = args[1] as AllocationState;
      const platform = args[4] as {
        reschedule(state?: AllocationState): Promise<void>;
        dispatch(event: unknown): Promise<AllocationState>;
      };
      effectState = next;
      await platform.reschedule(next);
      await platform.dispatch({
        type: 'stop-requested',
        at: now,
        reason: 'sandbox_stopped',
      });
    }) as never;
    const platform = { ...h.platform, reschedule: rawReschedule, dispatch: rawDispatch };
    const next = await applyAllocationEvent(
      platform as never,
      h.storage as never,
      h.db,
      h.owners as never,
      { type: 'provider-failed', at: now, reason: 'sandbox_stopped' },
      undefined,
      { deferReschedule: true, onDeferredReschedule }
    );

    expect(rawReschedule).not.toHaveBeenCalled();
    expect(rawDispatch).toHaveBeenCalledTimes(1);
    const dispatchOptions = rawDispatch.mock.calls[0]?.[2] as {
      deferReschedule?: boolean;
      onDeferredReschedule?: (state: AllocationState) => void;
    };
    expect(dispatchOptions.deferReschedule).toBe(true);
    dispatchOptions.onDeferredReschedule?.(next);
    expect(onDeferredReschedule).toHaveBeenCalledWith(effectState);
    expect(onDeferredReschedule).toHaveBeenCalledWith(next);
  });
});
