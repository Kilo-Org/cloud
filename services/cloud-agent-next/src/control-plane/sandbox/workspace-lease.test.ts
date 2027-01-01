import { describe, expect, it, vi } from 'vitest';
import type * as WorkspaceSpecModule from './workspace-spec.js';
import type * as WrapperLinkModule from './wrapper-link.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import { DEADLINE_MS } from '../../sandbox-control/deadlines.js';
import {
  createWorkspaceLeaseState,
  recheckWorkspaceLease,
  renewWorkspaceLease,
  workspaceComputeAdmission,
  workspaceReconnectAdmission,
  workspaceTick,
  type WorkspaceAdmissionResult,
} from './workspace-lease.js';
import { finishWrapperHello } from './wrapper-frames.js';
import { applyAllocationEvent } from './allocation-events.js';
import { armSandboxAlarm } from './sandbox-alarm.js';
import {
  COMPUTE_ADMISSION_TIMEOUT_MS,
  CONTROL_PLANE_TIMERS,
} from '../../shared/control-plane-timers.js';
import type { admitWorkspaceCompute } from '../../v1/admission.js';

const workspaceSpec = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('./workspace-spec.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSpecModule>()),
  readWorkspaceSpec: () => workspaceSpec.current,
  isSandboxV1Workspace: (record: unknown) =>
    (record as { contract?: string } | null)?.contract === 'sandbox_v1',
  workspaceMutable: () => true,
  requiresSandboxV1: () =>
    (workspaceSpec.current as { contract?: string } | null)?.contract === 'sandbox_v1',
}));
vi.mock('./wrapper-link.js', async importOriginal => ({
  ...(await importOriginal<typeof WrapperLinkModule>()),
  validateAllocationCredential: vi.fn(async () => true),
}));

type Facts = Parameters<typeof workspaceTick>[0];

const AT = 1_000_000;
const INTERVAL_MS = 60_000;
const RETRY_MS = 5_000;

const connected: AllocationState = {
  ...initialAllocationState(),
  kind: 'connected',
  allocationId: 'alloc-1',
  connectionId: 'conn-1',
  providerRef: 'i-1',
  lastFrameAt: AT - 1_000,
  lastActivityAt: AT - 1_000,
};

const disconnected: AllocationState = { ...connected, kind: 'disconnected' };

/** A tick of a connected workspace on durable compute whose admission check is not due. */
function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    state: connected,
    at: AT,
    now: AT + 10,
    durable: true,
    reconnectAt: AT + 30_000,
    checkAt: AT + 1_000,
    stopping: false,
    forcedStop: false,
    idleDue: false,
    ...overrides,
  };
}

describe('workspace lease billing admission', () => {
  const ADMISSION_KEY = 'workspace_billing_admission';

  function leaseState(entries = new Map<string, unknown>(), admit = vi.fn()) {
    const kv = {
      get: <T>(key: string) => entries.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        entries.set(key, value);
      },
    } as unknown as DurableObjectStorage['kv'];
    return createWorkspaceLeaseState(kv, admit);
  }

  it('records admission per allocation and requires a new record for a new allocation', () => {
    const lease = leaseState();
    lease.recordBillingAdmission({
      allocationId: 'alloc-1',
      admitted: true,
      policy: 'charged',
      billingGeneration: 'generation-1',
    });
    expect(lease.readBillingAdmission('alloc-1')).toEqual({
      allocationId: 'alloc-1',
      admitted: true,
      policy: 'charged',
      billingGeneration: 'generation-1',
    });
    expect(lease.readBillingAdmission('alloc-2')).toBeUndefined();
    expect(lease.readBillingAdmission(null)).toBeUndefined();

    lease.recordBillingAdmission({
      allocationId: 'alloc-2',
      admitted: true,
      policy: 'shadow',
      billingGeneration: 'generation-2',
    });
    expect(lease.readBillingAdmission('alloc-1')).toBeUndefined();
    expect(lease.readBillingAdmission('alloc-2')).toMatchObject({
      allocationId: 'alloc-2',
      billingGeneration: 'generation-2',
    });
  });

  it.each(['charged', 'exempt', 'shadow'] as const)(
    'accepts a persisted admission with %s policy',
    policy => {
      const entries = new Map<string, unknown>([
        [
          ADMISSION_KEY,
          {
            allocationId: 'alloc-1',
            admitted: true,
            policy,
            billingGeneration: 'generation-1',
          },
        ],
      ]);
      expect(leaseState(entries).readBillingAdmission('alloc-1')).toEqual({
        allocationId: 'alloc-1',
        admitted: true,
        policy,
        billingGeneration: 'generation-1',
      });
    }
  );

  it('accepts a persisted admission with the optional policy omitted', () => {
    const entries = new Map<string, unknown>([
      [
        ADMISSION_KEY,
        { allocationId: 'alloc-1', admitted: true, billingGeneration: 'generation-1' },
      ],
    ]);
    expect(leaseState(entries).readBillingAdmission('alloc-1')).toEqual({
      allocationId: 'alloc-1',
      admitted: true,
      billingGeneration: 'generation-1',
    });
  });

  it.each([null, '', 'unknown', 42])(
    'ignores a persisted admission with malformed policy %j',
    policy => {
      const entries = new Map<string, unknown>([
        [
          ADMISSION_KEY,
          {
            allocationId: 'alloc-1',
            admitted: true,
            policy,
            billingGeneration: 'generation-1',
          },
        ],
      ]);
      expect(leaseState(entries).readBillingAdmission('alloc-1')).toBeUndefined();
    }
  );

  it('ignores a persisted admission with an empty allocationId even when queried with an empty id', () => {
    const entries = new Map<string, unknown>([
      [ADMISSION_KEY, { allocationId: '', admitted: true, billingGeneration: 'generation-1' }],
    ]);
    const lease = leaseState(entries);
    expect(lease.readBillingAdmission('')).toBeUndefined();
    expect(lease.readBillingAdmission('alloc-1')).toBeUndefined();
  });

  it.each([
    ['missing', { admitted: true, billingGeneration: 'generation-1' }],
    ['null', { allocationId: null, admitted: true, billingGeneration: 'generation-1' }],
    ['non-string', { allocationId: 42, admitted: true, billingGeneration: 'generation-1' }],
  ])('ignores a persisted admission with a %s allocationId', (_case, record) => {
    const entries = new Map<string, unknown>([[ADMISSION_KEY, record]]);
    expect(leaseState(entries).readBillingAdmission('alloc-1')).toBeUndefined();
  });

  it('ignores a persisted admission with unexpected extra fields', () => {
    const entries = new Map<string, unknown>([
      [
        ADMISSION_KEY,
        {
          allocationId: 'alloc-1',
          admitted: true,
          policy: 'charged',
          billingGeneration: 'generation-1',
          unexpected: 'value',
        },
      ],
    ]);
    expect(leaseState(entries).readBillingAdmission('alloc-1')).toBeUndefined();
  });

  it.each([
    ['admitted false', { allocationId: 'alloc-1', admitted: false, billingGeneration: 'gen-1' }],
    [
      'admitted non-boolean',
      { allocationId: 'alloc-1', admitted: 'true', billingGeneration: 'gen-1' },
    ],
    ['admitted missing', { allocationId: 'alloc-1', billingGeneration: 'gen-1' }],
    ['empty billingGeneration', { allocationId: 'alloc-1', admitted: true, billingGeneration: '' }],
    ['missing billingGeneration', { allocationId: 'alloc-1', admitted: true }],
    [
      'non-string billingGeneration',
      { allocationId: 'alloc-1', admitted: true, billingGeneration: 1 },
    ],
    ['missing allocationId', { admitted: true, billingGeneration: 'gen-1' }],
  ])('ignores a persisted admission with %s', (_case, record) => {
    const entries = new Map<string, unknown>([[ADMISSION_KEY, record]]);
    expect(leaseState(entries).readBillingAdmission('alloc-1')).toBeUndefined();
  });

  it.each([[null], [undefined], ['record'], [42], [[]]])(
    'ignores a non-object persisted admission %j',
    record => {
      const entries = new Map<string, unknown>([[ADMISSION_KEY, record]]);
      expect(leaseState(entries).readBillingAdmission('alloc-1')).toBeUndefined();
    }
  );

  it('forces fresh compute admission when the persisted record is malformed', async () => {
    workspaceSpec.current = {
      contract: 'sandbox_v1',
      desiredState: 'ready',
      workspaceId: 'ws-1',
      spec: {
        owner: { userId: 'user-1', orgId: null },
        providerBinding: { kind: 'cloudflare-containers' },
        allocation: 'cloudflare-containers-standard-3',
      },
    };
    const entries = new Map<string, unknown>([
      [
        ADMISSION_KEY,
        {
          allocationId: 'alloc-1',
          admitted: true,
          policy: 'not-a-policy',
          billingGeneration: 'generation-1',
          unexpected: 'value',
        },
      ],
    ]);
    const admit = vi.fn(async (_input: Parameters<typeof admitWorkspaceCompute>[0]) => ({
      ok: true as const,
    }));
    const lease = leaseState(entries, admit);
    const getBillingProjection = vi.fn(async () => ({
      sandboxClassName: 'SandboxContainersStandard3' as const,
      blocked: false,
      admittedGeneration: 'generation-1',
    }));
    const owners = {
      lease,
      allocation: { read: vi.fn(async () => ({ ...connected })) },
      provider: { adapter: () => ({ getBillingProjection }) },
    };
    const platform = { sandboxId: 'sbx-test', env: () => ({}) };

    await expect(
      workspaceComputeAdmission(platform as never, {} as never, owners as never, 'alloc-1')
    ).resolves.toEqual({ ok: true });
    expect(admit).toHaveBeenCalledTimes(1);
    expect(admit.mock.calls[0]?.[0]).not.toHaveProperty('recordedAdmission');
    expect(getBillingProjection).not.toHaveBeenCalled();
  });
});

describe('workspaceTick', () => {
  it.each([
    ['before its reconnect window ends', AT + 1, false],
    ['when its reconnect window ends', AT, true],
    ['after its reconnect window ended', AT - 1, true],
    ['with no reconnect window', null, false],
  ] as const)(
    'holds a durable disconnected allocation from the reducer %s',
    (_case, reconnectAt, reconnectStop) => {
      expect(workspaceTick(facts({ state: disconnected, reconnectAt }))).toEqual({
        kind: 'hold',
        reconnectStop,
        scheduleCheckAt: undefined,
        recheckLease: false,
      });
    }
  );

  it('leaves an ephemeral disconnected allocation to the reducer', () => {
    expect(
      workspaceTick(facts({ state: disconnected, durable: false, reconnectAt: AT - 1 }))
    ).toEqual({ kind: 'reduce' });
  });

  it.each(['stopped', 'creating', 'starting', 'stopping'] as const)(
    'leaves a %s allocation to the reducer, even when the check is due',
    kind => {
      expect(
        workspaceTick(facts({ state: { ...connected, kind }, checkAt: AT - 1, idleDue: true }))
      ).toEqual({ kind: 'reduce' });
    }
  );

  it('does nothing for a connected workspace whose check is not due', () => {
    expect(workspaceTick(facts())).toEqual({
      kind: 'connected',
      scheduleCheckAt: undefined,
      recheckLease: false,
      idleStop: false,
    });
  });

  it.each([
    ['at', AT],
    ['after', AT - 1],
  ] as const)(
    'rechecks the lease %s its check time and moves the check out by the retry pause',
    (_case, checkAt) => {
      expect(workspaceTick(facts({ checkAt }))).toEqual({
        kind: 'connected',
        scheduleCheckAt: AT + RETRY_MS,
        recheckLease: true,
        idleStop: false,
      });
    }
  );

  it('moves a due check out while a stop runs, without a recheck', () => {
    expect(workspaceTick(facts({ checkAt: AT, stopping: true }))).toEqual({
      kind: 'connected',
      scheduleCheckAt: AT + RETRY_MS,
      recheckLease: false,
      idleStop: false,
    });
  });

  it('schedules the first check an interval from now when none is, without a recheck', () => {
    expect(workspaceTick(facts({ checkAt: undefined }))).toEqual({
      kind: 'connected',
      scheduleCheckAt: AT + 10 + INTERVAL_MS,
      recheckLease: false,
      idleStop: false,
    });
  });

  it('stops an idle workspace and rechecks a due lease on the same tick', () => {
    expect(workspaceTick(facts({ checkAt: AT, idleDue: true }))).toEqual({
      kind: 'connected',
      scheduleCheckAt: AT + RETRY_MS,
      recheckLease: true,
      idleStop: true,
    });
  });

  it.each([AT + 3_600_000, null] as const)(
    'rechecks a due admission check for a durable disconnected allocation with reconnect at %s',
    reconnectAt => {
      expect(workspaceTick(facts({ state: disconnected, reconnectAt, checkAt: AT }))).toEqual({
        kind: 'hold',
        reconnectStop: false,
        scheduleCheckAt: AT + INTERVAL_MS,
        recheckLease: true,
      });
    }
  );

  it('schedules the first check for a durable disconnected allocation with none', () => {
    expect(workspaceTick(facts({ state: disconnected, checkAt: undefined }))).toEqual({
      kind: 'hold',
      reconnectStop: false,
      scheduleCheckAt: AT + 10 + INTERVAL_MS,
      recheckLease: false,
    });
  });

  it('rechecks a due disconnected admission while an ordinary stop is in flight', () => {
    expect(workspaceTick(facts({ state: disconnected, checkAt: AT, stopping: true }))).toEqual({
      kind: 'hold',
      reconnectStop: false,
      scheduleCheckAt: AT + INTERVAL_MS,
      recheckLease: true,
    });
  });

  it('suppresses a due disconnected admission only when a forced stop guarantees termination', () => {
    expect(
      workspaceTick(facts({ state: disconnected, checkAt: AT, stopping: true, forcedStop: true }))
    ).toEqual({
      kind: 'hold',
      reconnectStop: false,
      scheduleCheckAt: AT + INTERVAL_MS,
      recheckLease: false,
    });
  });
});

describe('workspace lease stops', () => {
  function deniedHarness(
    options: {
      factoryGrantId?: string;
      admission?: WorkspaceAdmissionResult;
      state?: AllocationState;
      initialLease?: { allocationId: string; expiresAt?: number; retryUntil?: number };
      initialCheckAt?: number;
      stopInFlight?: boolean;
      ensureLeaseAtLeast?: ReturnType<typeof vi.fn>;
      getBillingProjection?: ReturnType<typeof vi.fn>;
      leaseMs?: () => number;
    } = {}
  ) {
    workspaceSpec.current = {
      contract: 'sandbox_v1',
      desiredState: 'ready',
      workspaceId: 'ws-1',
      spec: {
        owner: { userId: 'user-1', orgId: null },
        providerBinding: { kind: 'cloudflare-containers' },
        allocation: 'cloudflare-containers-standard-3',
        ...(options.factoryGrantId === undefined ? {} : { factoryGrantId: options.factoryGrantId }),
      },
    };
    const entries = new Map<string, unknown>();
    const kv = {
      get: <T>(key: string) => entries.get(key) as T | undefined,
      put: (key: string, value: unknown) => entries.set(key, value),
      delete: (key: string) => entries.delete(key),
    } as unknown as DurableObjectStorage['kv'];
    if (options.initialLease !== undefined)
      entries.set('workspace_provider_lease', options.initialLease);
    if (options.initialCheckAt !== undefined)
      entries.set('workspace_compute_admission_check', options.initialCheckAt);
    const admit = vi.fn(
      async (): Promise<WorkspaceAdmissionResult> =>
        options.admission ?? { ok: false as const, reason: 'entitlement_denied' }
    );
    const lease = createWorkspaceLeaseState(kv, admit);
    let leaseStop: { allocationId: string; forceAt: number | null } | undefined;
    let factoryStop:
      | { grantId: string; allocationId: string | null; forceAt: number | null }
      | undefined;
    const setLease = vi.fn((stop: { allocationId: string; forceAt: number | null } | null) => {
      leaseStop = stop ?? undefined;
    });
    const setFactory = vi.fn(
      (stop: { grantId: string; allocationId: string | null; forceAt: number | null }) => {
        factoryStop = stop;
      }
    );
    const stop = {
      inFlight: vi.fn(() => options.stopInFlight === true),
      factory: vi.fn(() => factoryStop),
      setFactory,
      lease: vi.fn(() => leaseStop),
      setLease,
      join: vi.fn(() => Promise.resolve(false)),
    };
    const armBy = vi.fn(async () => {});
    const waitUntil = vi.fn((work: Promise<unknown>) => {
      void work;
    });
    const reschedule = vi.fn(async () => {});
    const enqueue = vi.fn(async (task: () => Promise<unknown> | unknown) => await task());
    const adapter = {
      ...(options.ensureLeaseAtLeast === undefined
        ? {}
        : { ensureLeaseAtLeast: options.ensureLeaseAtLeast }),
      ...(options.getBillingProjection === undefined
        ? {}
        : { getBillingProjection: options.getBillingProjection }),
    };
    const owners = {
      lease,
      stop,
      allocation: { read: vi.fn(async () => options.state ?? disconnected) },
      provider: { adapter: () => adapter, leaseMs: options.leaseMs ?? (() => 60_000) },
      processes: { settleProcesses: vi.fn() },
    };
    const platform = {
      sandboxId: 'sbx-test',
      env: () => ({}),
      waitUntil,
      enqueue,
      reschedule,
      armBy,
    };
    return {
      owners,
      platform,
      armBy,
      waitUntil,
      setLease,
      setFactory,
      lease,
      admit,
      factoryStop: () => factoryStop,
      leaseStop: () => leaseStop,
    };
  }

  it('starts a durable forced-stop fallback for a denied non-factory disconnected allocation', async () => {
    const h = deniedHarness({});
    await recheckWorkspaceLease(h.platform as never, {} as never, h.owners as never, disconnected);
    expect(h.setLease).toHaveBeenCalledWith({
      allocationId: 'alloc-1',
      forceAt: expect.any(Number),
    });
    expect(h.leaseStop()?.allocationId).toBe('alloc-1');
    expect(h.armBy).toHaveBeenCalledWith(h.leaseStop()?.forceAt);
    expect(h.waitUntil).toHaveBeenCalled();
  });

  it('starts a durable forced-stop fallback for a denied factory disconnected allocation', async () => {
    const h = deniedHarness({ factoryGrantId: 'grant-1' });
    await recheckWorkspaceLease(h.platform as never, {} as never, h.owners as never, disconnected);
    expect(h.setFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        grantId: 'grant-1',
        allocationId: 'alloc-1',
        forceAt: expect.any(Number),
      })
    );
    expect(h.armBy).toHaveBeenCalledWith(h.factoryStop()?.forceAt);
    expect(h.waitUntil).toHaveBeenCalled();
  });

  it('records a denied admission while a non-forced stop is already in flight', async () => {
    const h = deniedHarness({ state: disconnected, stopInFlight: true });
    await recheckWorkspaceLease(h.platform as never, {} as never, h.owners as never, disconnected);
    expect(h.setLease).toHaveBeenCalledWith({
      allocationId: 'alloc-1',
      forceAt: expect.any(Number),
    });
  });

  it('skips provider lease renewal while a non-forced stop is in flight', async () => {
    const ensureLeaseAtLeast = vi.fn(async () => {});
    const h = deniedHarness({
      state: connected,
      stopInFlight: true,
      admission: { ok: true },
      initialLease: { allocationId: 'alloc-1', expiresAt: 0 },
      ensureLeaseAtLeast,
    });
    await recheckWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
    expect(ensureLeaseAtLeast).not.toHaveBeenCalled();
    expect(h.setLease).not.toHaveBeenCalled();
    expect(h.lease.nextCheckAt()).toBeGreaterThan(Date.now());
  });

  it('records a retry window without renewing when the admission allocation read stalls', async () => {
    let resolveAllocation!: (state: AllocationState) => void;
    const stalled = new Promise<AllocationState>(resolve => {
      resolveAllocation = resolve;
    });
    const ensureLeaseAtLeast = vi.fn(async () => {});
    const getBillingProjection = vi.fn(async () => ({
      sandboxClassName: 'SandboxContainersStandard3' as const,
      blocked: false,
      admittedGeneration: 'generation-1',
    }));
    const h = deniedHarness({
      state: connected,
      admission: { ok: true, freshAdmission: { policy: 'charged', admitted: true } },
      ensureLeaseAtLeast,
      getBillingProjection,
    });
    h.owners.allocation.read.mockImplementationOnce(() => stalled).mockResolvedValue(connected);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(AT);
      const check = recheckWorkspaceLease(
        h.platform as never,
        {} as never,
        h.owners as never,
        connected,
        true
      );
      let settled = false;
      void check.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      await vi.advanceTimersByTimeAsync(COMPUTE_ADMISSION_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      await expect(check).resolves.toBeUndefined();
      expect(ensureLeaseAtLeast).not.toHaveBeenCalled();
      expect(h.setLease).not.toHaveBeenCalled();
      expect(h.lease.read('alloc-1')?.retryUntil).toBe(AT + 20_000);
      expect(h.lease.readBillingAdmission('alloc-1')).toBeUndefined();

      resolveAllocation(connected);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.lease.readBillingAdmission('alloc-1')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('records a retry window for a retryable admission failure while disconnected', async () => {
    const h = deniedHarness({
      admission: { ok: false, reason: 'entitlement_check_unavailable', retryable: true },
    });
    await recheckWorkspaceLease(h.platform as never, {} as never, h.owners as never, disconnected);
    expect(h.lease.read('alloc-1')?.retryUntil).toEqual(expect.any(Number));
    expect(h.setLease).not.toHaveBeenCalled();
  });

  it('stops a disconnected allocation once its retry window has expired', async () => {
    const h = deniedHarness({
      admission: { ok: false, reason: 'entitlement_check_unavailable', retryable: true },
      initialLease: { allocationId: 'alloc-1', retryUntil: Date.now() - 1 },
    });
    await recheckWorkspaceLease(h.platform as never, {} as never, h.owners as never, disconnected);
    expect(h.setLease).toHaveBeenCalledWith({
      allocationId: 'alloc-1',
      forceAt: expect.any(Number),
    });
  });

  it('clears a retry window when admission succeeds while disconnected', async () => {
    const h = deniedHarness({
      admission: { ok: true },
      initialLease: { allocationId: 'alloc-1', retryUntil: Date.now() + 10_000 },
    });
    await recheckWorkspaceLease(h.platform as never, {} as never, h.owners as never, disconnected);
    expect(h.lease.read('alloc-1')?.retryUntil).toBeUndefined();
    expect(h.setLease).not.toHaveBeenCalled();
  });

  it('schedules a disconnected check in the future despite an expired provider lease', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
    try {
      const h = deniedHarness({
        admission: { ok: true },
        initialLease: { allocationId: 'alloc-1', expiresAt: AT - 120_000 },
      });
      await recheckWorkspaceLease(
        h.platform as never,
        {} as never,
        h.owners as never,
        disconnected
      );
      expect(h.lease.nextCheckAt()).toBe(AT + INTERVAL_MS);
      expect(h.setLease).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  describe('activity-driven lease renewal', () => {
    const LEASE_MS = 180_000;
    const HEALTHY_MARGIN_MS = DEADLINE_MS.idleStopLeaseMargin / 2;
    const THRESHOLD_REMAINING_MS = LEASE_MS - HEALTHY_MARGIN_MS;
    const activityHarness = (options: Parameters<typeof deniedHarness>[0] = {}) =>
      deniedHarness({ leaseMs: () => LEASE_MS, ...options });

    it('skips admission and provider renewal for repeated sequential activity with ample coverage', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
      try {
        const ensureLeaseAtLeast = vi.fn(async () => {});
        const h = activityHarness({
          state: connected,
          admission: { ok: true },
          initialLease: { allocationId: 'alloc-1', expiresAt: AT + LEASE_MS },
          initialCheckAt: AT + INTERVAL_MS,
          ensureLeaseAtLeast,
        });
        for (let index = 0; index < 10; index += 1)
          await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
        expect(h.admit).not.toHaveBeenCalled();
        expect(ensureLeaseAtLeast).not.toHaveBeenCalled();
        expect(h.lease.read('alloc-1')).toEqual({
          allocationId: 'alloc-1',
          expiresAt: AT + LEASE_MS,
        });
        expect(h.lease.nextCheckAt()).toBe(AT + INTERVAL_MS);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it.each([
      ['at the renewal threshold', THRESHOLD_REMAINING_MS, false],
      ['below the renewal threshold', THRESHOLD_REMAINING_MS - 1, true],
    ])('%s %s suppression', async (_case, remaining, shouldRecheck) => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
      try {
        const ensureLeaseAtLeast = vi.fn(async () => {});
        const h = activityHarness({
          state: connected,
          admission: { ok: true },
          initialLease: { allocationId: 'alloc-1', expiresAt: AT + remaining },
          initialCheckAt: AT + INTERVAL_MS,
          ensureLeaseAtLeast,
        });
        await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
        if (shouldRecheck) {
          expect(h.admit).toHaveBeenCalledTimes(1);
          expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(1);
        } else {
          expect(h.admit).not.toHaveBeenCalled();
          expect(ensureLeaseAtLeast).not.toHaveBeenCalled();
        }
      } finally {
        nowSpy.mockRestore();
      }
    });

    it.each([
      ['at lease expiry', AT + LEASE_MS],
      ['within the stop margin', AT + LEASE_MS - DEADLINE_MS.idleStopLeaseMargin],
    ])(
      'rechecks when the scheduled check is not before the lease stop deadline (%s)',
      async (_case, checkAt) => {
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
        try {
          const ensureLeaseAtLeast = vi.fn(async () => {});
          const h = activityHarness({
            state: connected,
            admission: { ok: true },
            initialLease: { allocationId: 'alloc-1', expiresAt: AT + LEASE_MS },
            initialCheckAt: checkAt,
            ensureLeaseAtLeast,
          });
          await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
          expect(h.admit).toHaveBeenCalledTimes(1);
          expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(1);
        } finally {
          nowSpy.mockRestore();
        }
      }
    );

    it('falls back to rechecking when the lease duration cannot be read', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
      try {
        const ensureLeaseAtLeast = vi.fn(async () => {});
        const leaseMs = vi.fn<() => number>(() => 60_000);
        leaseMs.mockImplementationOnce(() => {
          throw new Error('workspace spec unreadable');
        });
        const h = activityHarness({
          state: connected,
          admission: { ok: true },
          initialLease: { allocationId: 'alloc-1', expiresAt: AT + LEASE_MS },
          initialCheckAt: AT + INTERVAL_MS,
          leaseMs,
          ensureLeaseAtLeast,
        });
        await expect(
          renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected)
        ).resolves.toBeUndefined();
        expect(h.admit).toHaveBeenCalledTimes(1);
        expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(1);
        expect(leaseMs).toHaveBeenCalledTimes(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('rechecks when the stored lease belongs to another allocation', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
      try {
        const ensureLeaseAtLeast = vi.fn(async () => {});
        const h = activityHarness({
          state: connected,
          admission: { ok: true },
          initialLease: { allocationId: 'alloc-other', expiresAt: AT + LEASE_MS },
          initialCheckAt: AT + INTERVAL_MS,
          ensureLeaseAtLeast,
        });
        await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
        expect(h.admit).toHaveBeenCalledTimes(1);
        expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it.each([
      ['a missing lease', undefined, AT + INTERVAL_MS],
      [
        'a missing check schedule',
        { allocationId: 'alloc-1', expiresAt: AT + LEASE_MS },
        undefined,
      ],
      ['a due check schedule', { allocationId: 'alloc-1', expiresAt: AT + LEASE_MS }, AT],
      ['an expired lease', { allocationId: 'alloc-1', expiresAt: AT }, AT + INTERVAL_MS],
    ] as const)('rechecks with %s', async (_case, initialLease, initialCheckAt) => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
      try {
        const ensureLeaseAtLeast = vi.fn(async () => {});
        const h = activityHarness({
          state: connected,
          admission: { ok: true },
          ...(initialLease === undefined ? {} : { initialLease }),
          ...(initialCheckAt === undefined ? {} : { initialCheckAt }),
          ensureLeaseAtLeast,
        });
        await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
        expect(h.admit).toHaveBeenCalledTimes(1);
        expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('keeps suppressing during an open retry window and rechecks once it is due', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
      try {
        const ensureLeaseAtLeast = vi.fn(async () => {});
        const open = activityHarness({
          state: connected,
          admission: { ok: true },
          initialLease: {
            allocationId: 'alloc-1',
            expiresAt: AT + LEASE_MS,
            retryUntil: AT + 10_000,
          },
          initialCheckAt: AT + INTERVAL_MS,
          ensureLeaseAtLeast,
        });
        await renewWorkspaceLease(
          open.platform as never,
          {} as never,
          open.owners as never,
          connected
        );
        expect(open.admit).not.toHaveBeenCalled();
        expect(ensureLeaseAtLeast).not.toHaveBeenCalled();

        const due = activityHarness({
          state: connected,
          admission: { ok: true },
          initialLease: {
            allocationId: 'alloc-1',
            expiresAt: AT + LEASE_MS,
            retryUntil: AT - 1,
          },
          initialCheckAt: AT,
          ensureLeaseAtLeast,
        });
        await renewWorkspaceLease(
          due.platform as never,
          {} as never,
          due.owners as never,
          connected
        );
        expect(due.admit).toHaveBeenCalledTimes(1);
        expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('renews and then suppresses activity again while coverage is ample', async () => {
      let now = AT;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const ensureLeaseAtLeast = vi.fn(async () => {});
        const h = activityHarness({
          state: connected,
          admission: { ok: true },
          initialLease: { allocationId: 'alloc-1', expiresAt: AT + THRESHOLD_REMAINING_MS - 1 },
          initialCheckAt: AT + INTERVAL_MS,
          ensureLeaseAtLeast,
        });
        await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
        expect(h.admit).toHaveBeenCalledTimes(1);
        expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(1);
        expect(h.lease.read('alloc-1')?.expiresAt).toBe(AT + LEASE_MS);

        await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
        expect(h.admit).toHaveBeenCalledTimes(1);
        expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(1);

        now = AT + HEALTHY_MARGIN_MS + 1;
        await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
        expect(h.admit).toHaveBeenCalledTimes(2);
        expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('still records a denial and starts the stop when a due activity check is refused', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
      try {
        const ensureLeaseAtLeast = vi.fn(async () => {});
        const h = activityHarness({
          state: connected,
          admission: { ok: false, reason: 'entitlement_denied' },
          initialLease: { allocationId: 'alloc-1', expiresAt: AT + LEASE_MS },
          initialCheckAt: AT,
          ensureLeaseAtLeast,
        });
        await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
        expect(h.admit).toHaveBeenCalledTimes(1);
        expect(ensureLeaseAtLeast).not.toHaveBeenCalled();
        expect(h.setLease).toHaveBeenCalledWith({
          allocationId: 'alloc-1',
          forceAt: expect.any(Number),
        });
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('records a retry window when a due activity renewal fails at the provider', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
      try {
        const ensureLeaseAtLeast = vi.fn(async () => {
          throw new Error('provider unavailable');
        });
        const h = activityHarness({
          state: connected,
          admission: { ok: true },
          initialLease: { allocationId: 'alloc-1', expiresAt: AT + LEASE_MS * 2 },
          initialCheckAt: AT,
          ensureLeaseAtLeast,
        });
        await renewWorkspaceLease(h.platform as never, {} as never, h.owners as never, connected);
        expect(h.admit).toHaveBeenCalledTimes(1);
        expect(ensureLeaseAtLeast).toHaveBeenCalledTimes(1);
        expect(h.lease.read('alloc-1')).toMatchObject({
          allocationId: 'alloc-1',
          expiresAt: AT + LEASE_MS * 2,
          retryUntil: AT + 20_000,
        });
        expect(h.setLease).not.toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it('clears a non-factory lease stop record when the stop ladder ends unconfirmed', async () => {
    workspaceSpec.current = {
      contract: 'sandbox_v1',
      desiredState: 'ready',
      workspaceId: 'ws-1',
      spec: {
        owner: { userId: 'user-1', orgId: null },
        providerBinding: { kind: 'cloudflare-containers' },
        allocation: 'cloudflare-containers-standard-3',
      },
    };
    const stopAttempt = CONTROL_PLANE_TIMERS.sandbox.providerStopLadderMs.length + 1;
    const stopping: AllocationState = {
      ...connected,
      kind: 'stopping',
      stopAttempt,
      stopPending: false,
      stopAt: AT,
    };
    let leaseStop: { allocationId: string; forceAt: number | null } | undefined = {
      allocationId: 'alloc-1',
      forceAt: AT + 20_000,
    };
    const setLease = vi.fn((stop: { allocationId: string; forceAt: number | null } | null) => {
      leaseStop = stop ?? undefined;
    });
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            get: () => undefined,
          }),
        }),
      }),
    } as never;
    const owners = {
      allocation: { read: vi.fn(async () => stopping), commit: vi.fn(async () => {}) },
      provider: {
        adapter: () => ({}),
        pin: () => null,
        allocationName: () => 'sbx-test',
      },
      workspace: { idleTimeoutMs: () => 60_000 },
      snapshots: { abortCapture: vi.fn() },
      stop: { lease: vi.fn(() => leaseStop), setLease },
      workspaceScm: { issueForConnected: vi.fn() },
      routes: { failPreparing: vi.fn(async () => {}), applyEffects: vi.fn(async () => {}) },
    };
    const platform = {
      sandboxId: 'sbx-test',
      timers: () => CONTROL_PLANE_TIMERS.sandbox,
      waitUntil: vi.fn(),
      reschedule: vi.fn(async () => {}),
    };
    await applyAllocationEvent(platform as never, {} as never, db, owners as never, {
      type: 'stop-result',
      at: AT,
      allocationId: 'alloc-1',
      stopAttempt,
      confirmed: false,
    });
    expect(owners.allocation.commit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'stopped',
        allocationId: null,
        unconfirmedProviderRef: 'i-1',
      }),
      stopping
    );
    expect(setLease).toHaveBeenCalledWith(null);
  });

  describe('finishWrapperHello reconnect admission', () => {
    function reconnectHarness(
      admission: WorkspaceAdmissionResult,
      options: { deadlineAt?: number; getBillingProjection?: ReturnType<typeof vi.fn> } = {}
    ) {
      const h = deniedHarness({
        admission,
        state: disconnected,
        ...(options.getBillingProjection === undefined
          ? {}
          : { getBillingProjection: options.getBillingProjection }),
      });
      const provider = h.owners.provider.adapter();
      const ws = { readyState: WebSocket.OPEN, close: vi.fn(), send: vi.fn() };
      const attachment = {
        credential: 'credential-1',
        ...(options.deadlineAt === undefined ? {} : { helloDeadlineAt: options.deadlineAt }),
      };
      const wrapper = {
        attachment: vi.fn(() => attachment),
        send: vi.fn(() => true),
        bind: vi.fn(),
        expireUnbound: vi.fn(),
      };
      const owners = {
        ...h.owners,
        allocation: { read: vi.fn(async () => disconnected) },
        provider: {
          adapter: () => provider,
          durable: () => true,
          kind: () => 'cloudflare-containers',
          pin: () => null,
        },
        wrapper,
      };
      const platform = {
        ...h.platform,
        enqueue: vi.fn(async (task: () => Promise<unknown> | unknown) => await task()),
      };
      const helloAdmission = {
        frame: { type: 'hello', allocationId: 'alloc-1', wrapperId: 'wrapper-1' },
        provider,
        providerRef: 'i-1',
        connectionId: 'conn-1',
        credential: 'credential-1',
        deadlineAt: options.deadlineAt,
      };
      return { h, ws, wrapper, owners, platform, helloAdmission };
    }

    it('rejects a non-retryable denial and starts the forced-stop fallback without binding', async () => {
      const t = reconnectHarness({ ok: false, reason: 'entitlement_denied' });
      await finishWrapperHello(
        t.platform as never,
        {} as never,
        {} as never,
        t.owners as never,
        t.ws as never,
        t.helloAdmission as never,
        { kind: 'bind' }
      );
      expect(t.ws.close).toHaveBeenCalledWith(1008, 'Workspace compute admission denied');
      expect(t.wrapper.send).toHaveBeenCalledWith(t.ws, {
        type: 'shutdown',
        reason: 'hello_rejected',
      });
      expect(t.wrapper.bind).not.toHaveBeenCalled();
      expect(t.h.setLease).toHaveBeenCalledWith({
        allocationId: 'alloc-1',
        forceAt: expect.any(Number),
      });
      expect(t.platform.reschedule).toHaveBeenCalled();
    });

    it('closes a retryable failure with 1013 without binding', async () => {
      const t = reconnectHarness({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
      await finishWrapperHello(
        t.platform as never,
        {} as never,
        {} as never,
        t.owners as never,
        t.ws as never,
        t.helloAdmission as never,
        { kind: 'bind' }
      );
      expect(t.ws.close).toHaveBeenCalledWith(
        1013,
        'Workspace compute admission is temporarily unavailable'
      );
      expect(t.wrapper.bind).not.toHaveBeenCalled();
      expect(t.h.setLease).not.toHaveBeenCalled();
    });

    it('does not bind when the socket closes during reconnect admission', async () => {
      const t = reconnectHarness({ ok: true });
      (t.h.owners.lease.admit as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        t.ws.readyState = WebSocket.CLOSED;
        return { ok: true };
      });
      await finishWrapperHello(
        t.platform as never,
        {} as never,
        {} as never,
        t.owners as never,
        t.ws as never,
        t.helloAdmission as never,
        { kind: 'bind' }
      );
      expect(t.wrapper.bind).not.toHaveBeenCalled();
    });

    it('expires an unbound socket whose hello deadline passes during reconnect admission', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
      try {
        const deadlineAt = AT + 1_000;
        const t = reconnectHarness({ ok: true }, { deadlineAt });
        (t.h.owners.lease.admit as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          nowSpy.mockReturnValue(AT + 2_000);
          return { ok: true };
        });
        await finishWrapperHello(
          t.platform as never,
          {} as never,
          {} as never,
          t.owners as never,
          t.ws as never,
          t.helloAdmission as never,
          { kind: 'bind' }
        );
        expect(t.wrapper.bind).not.toHaveBeenCalled();
        expect(t.wrapper.expireUnbound).toHaveBeenCalledWith(AT + 2_000);
        expect(t.platform.reschedule).toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('does not bind when the admission allocation read stalls past its bound', async () => {
      let resolveAllocation!: (state: AllocationState) => void;
      const stalled = new Promise<AllocationState>(resolve => {
        resolveAllocation = resolve;
      });
      const getBillingProjection = vi.fn(async () => ({
        sandboxClassName: 'SandboxContainersStandard3' as const,
        blocked: false,
        admittedGeneration: 'generation-1',
      }));
      const t = reconnectHarness(
        { ok: true, freshAdmission: { policy: 'charged', admitted: true } },
        { getBillingProjection }
      );
      t.owners.allocation.read
        .mockResolvedValueOnce(disconnected)
        .mockImplementationOnce(() => stalled);
      vi.useFakeTimers();
      try {
        vi.setSystemTime(AT);
        let settled = false;
        const hello = finishWrapperHello(
          t.platform as never,
          {} as never,
          {} as never,
          t.owners as never,
          t.ws as never,
          t.helloAdmission as never,
          { kind: 'bind' }
        ).then(() => {
          settled = true;
        });

        await vi.advanceTimersByTimeAsync(COMPUTE_ADMISSION_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
        await hello;
        expect(t.ws.close).toHaveBeenCalledWith(
          1013,
          'Workspace compute admission is temporarily unavailable'
        );
        expect(t.wrapper.bind).not.toHaveBeenCalled();
        expect(t.h.setLease).not.toHaveBeenCalled();
        expect(t.owners.lease.readBillingAdmission('alloc-1')).toBeUndefined();

        resolveAllocation(disconnected);
        await vi.advanceTimersByTimeAsync(0);
        expect(t.wrapper.bind).not.toHaveBeenCalled();
        expect(t.owners.lease.readBillingAdmission('alloc-1')).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects a hello whose allocation changes during reconnect admission', async () => {
      const t = reconnectHarness({ ok: true });
      t.owners.allocation.read
        .mockResolvedValueOnce(disconnected)
        .mockResolvedValueOnce({ ...disconnected, providerRef: 'i-2' });
      await finishWrapperHello(
        t.platform as never,
        {} as never,
        {} as never,
        t.owners as never,
        t.ws as never,
        t.helloAdmission as never,
        { kind: 'bind' }
      );
      expect(t.ws.close).toHaveBeenCalledWith(1008, 'Provider admission changed');
      expect(t.wrapper.bind).not.toHaveBeenCalled();
    });
  });

  describe('disconnected admission alarm scheduling', () => {
    function alarmHarness(lastFrameAt: number | null) {
      workspaceSpec.current = {
        contract: 'sandbox_v1',
        desiredState: 'ready',
        workspaceId: 'ws-1',
        spec: {
          owner: { userId: 'user-1', orgId: null },
          providerBinding: { kind: 'cloudflare-containers' },
          allocation: 'cloudflare-containers-standard-3',
        },
      };
      const entries = new Map<string, unknown>();
      const kv = {
        get: <T>(key: string) => entries.get(key) as T | undefined,
        put: (key: string, value: unknown) => entries.set(key, value),
        delete: (key: string) => entries.delete(key),
        list: () => [],
      };
      const emptyQuery = {
        from: () => emptyQuery,
        where: () => emptyQuery,
        get: () => undefined,
        all: () => [],
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
      };
      const db = { select: () => emptyQuery } as never;
      const state: AllocationState = { ...disconnected, lastFrameAt };
      const admit = vi.fn(async (): Promise<WorkspaceAdmissionResult> => ({
        ok: false as const,
        reason: 'entitlement_denied',
      }));
      const lease = createWorkspaceLeaseState(kv as never, admit);
      let leaseStop: { allocationId: string; forceAt: number | null } | undefined;
      const setLease = vi.fn((stop: { allocationId: string; forceAt: number | null } | null) => {
        leaseStop = stop ?? undefined;
      });
      const stop = {
        inFlight: vi.fn(() => leaseStop?.forceAt != null),
        lease: vi.fn(() => leaseStop),
        setLease,
        factory: vi.fn(() => undefined),
        setFactory: vi.fn(),
        reconnectRetry: vi.fn(() => undefined),
        join: vi.fn(() => Promise.resolve(false)),
      };
      const pending: Promise<unknown>[] = [];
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
      const owners = {
        lease,
        stop,
        allocation: { read: vi.fn(async () => state) },
        provider: {
          adapter: () => ({}),
          durable: () => true,
          leaseMs: () => 60_000,
          pin: () => null,
        },
        workspace: { idleTimeoutMs: () => 60_000 },
        status: { alarmAt: () => null },
        wrapper: {
          bound: () => null,
          earliestHelloDeadlineAt: () => null,
          expireUnbound: vi.fn(),
          capturesWorkspace: () => false,
        },
        sessions: { nextStopAt: () => null, redispatchStops: vi.fn() },
        snapshots: { capturing: () => false, abortCapture: vi.fn() },
        pending: { requests: () => 0 },
        launch: { busy: () => false },
        teardown: { retained: () => undefined, release: () => undefined },
        credentials: { nextRenewalAt: () => null, readyRetryAt: () => null },
        artifacts: { earliestOrphanAt: () => null },
        workspaceScm: { renewalAt: () => null },
        processes: {
          nextWorkspaceProcessSignalAt: () => null,
          settleProcesses: vi.fn(),
        },
        routes: { context: () => ({}) },
      };
      const platform = {
        sandboxId: 'sbx-test',
        env: () => ({}),
        timers: () => ({ reconnectMs: 3_600_000, providerStopAttemptMs: 5_000 }),
        waitUntil: vi.fn((work: Promise<unknown>) => {
          pending.push(Promise.resolve(work));
        }),
        enqueue: vi.fn(async (task: () => Promise<unknown> | unknown) => await task()),
        reschedule: vi.fn(async () => {}),
        armBy: vi.fn(async () => {}),
        dispatch: vi.fn(async (event: Parameters<typeof applyAllocationEvent>[4]) =>
          applyAllocationEvent(platform as never, storage as never, db, owners as never, event)
        ),
      };
      return { storage, db, owners, platform, admit, setLease, pending, state };
    }

    it.each([
      ['far in the future', AT - 1_000],
      ['null', null],
    ] as const)(
      'schedules and runs the lease check at its wakeup when reconnect is %s',
      async (_case, lastFrameAt) => {
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(AT);
        try {
          const h = alarmHarness(lastFrameAt);
          await armSandboxAlarm(
            h.platform as never,
            h.storage as never,
            h.db as never,
            h.owners as never,
            new Map(),
            h.state
          );
          expect(h.storage.setAlarm).toHaveBeenCalledWith(AT + INTERVAL_MS);
          await h.platform.dispatch({
            type: 'tick',
            at: AT + INTERVAL_MS,
            nextAllocationId: 'alloc-2',
            retryAllowed: false,
          });
          while (h.pending.length > 0) await Promise.all(h.pending.splice(0));
          expect(h.admit).toHaveBeenCalled();
          expect(h.setLease).toHaveBeenCalledWith({
            allocationId: 'alloc-1',
            forceAt: expect.any(Number),
          });
        } finally {
          nowSpy.mockRestore();
        }
      }
    );
  });

  describe('workspaceReconnectAdmission', () => {
    it('returns a non-retryable denial', async () => {
      const h = deniedHarness({ admission: { ok: false, reason: 'entitlement_denied' } });
      await expect(
        workspaceReconnectAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
      ).resolves.toEqual({ ok: false, reason: 'entitlement_denied' });
    });

    it('treats a failed admission lookup as retryable', async () => {
      const h = deniedHarness({ admission: { ok: true } });
      (h.owners.lease.admit as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('admission unavailable')
      );
      await expect(
        workspaceReconnectAdmission(h.platform as never, {} as never, h.owners as never, 'alloc-1')
      ).resolves.toEqual({
        ok: false,
        reason: 'entitlement_check_unavailable',
        retryable: true,
      });
    });
  });
});
