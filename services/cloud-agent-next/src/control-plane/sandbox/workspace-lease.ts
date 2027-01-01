import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { withTimeout } from '@kilocode/worker-utils';
import { DEADLINE_MS } from '../../sandbox-control/deadlines.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import type { AccountAdmissionContext } from '../../container-account-admission.js';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import {
  COMPUTE_ADMISSION_TIMEOUT_MS,
  FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS,
} from '../../shared/control-plane-timers.js';
import {
  workspaceBillingAdmissionSchema,
  type WorkspaceBillingAdmissionRecord,
} from '../../shared/recorded-billing-admission.js';
import type { admitWorkspaceCompute } from '../../v1/admission.js';
import type { AllocationState } from './allocation.js';
import type { Platform } from './platform.js';
import {
  beginFactoryWorkspaceStop,
  beginWorkspaceLeaseStop,
  type StopOwners,
} from './workspace-stop.js';
import { isSandboxV1Workspace, readWorkspaceSpec, workspaceMutable } from './workspace-spec.js';

const COMPUTE_ADMISSION_CHECK_KEY = 'workspace_compute_admission_check';
const COMPUTE_ADMISSION_INTERVAL_MS = 60_000;
const COMPUTE_ADMISSION_RETRY_MS = 5_000;
const COMPUTE_ADMISSION_RETRY_WINDOW_MS = 20_000;
const ACTIVITY_LEASE_RENEWAL_MARGIN_MS = DEADLINE_MS.idleStopLeaseMargin / 2;
const WORKSPACE_PROVIDER_LEASE_KEY = 'workspace_provider_lease';
const WORKSPACE_BILLING_ADMISSION_KEY = 'workspace_billing_admission';

type WorkspaceProviderLease = {
  allocationId: string;
  expiresAt?: number;
  retryUntil?: number;
};

/** The fresh meter admission recorded for one workspace allocation's admitted interval. */
export type WorkspaceBillingAdmission = WorkspaceBillingAdmissionRecord;

type BillingGenerationRead =
  | { kind: 'generation'; generation: string }
  | { kind: 'none' }
  | { kind: 'unavailable' }
  | { kind: 'abandoned' };

/**
 * The v1 workspace lease: when compute admission is next checked, the provider lease last
 * confirmed for an allocation with its retry window, and the one check in flight.
 */
export function createWorkspaceLeaseState(
  kv: DurableObjectStorage['kv'],
  admit: (
    input: Parameters<typeof admitWorkspaceCompute>[0]
  ) => ReturnType<typeof admitWorkspaceCompute>
) {
  let flight: { allocationId: string; renew: boolean; promise: Promise<void> } | null = null;
  const scheduleCheck = (at: number): void => {
    kv.put(COMPUTE_ADMISSION_CHECK_KEY, at);
  };
  return {
    /** Asks billing whether the workspace's owner may run compute now. */
    admit,
    /** When compute admission is next checked; undefined until a check is scheduled. */
    nextCheckAt: (): number | undefined => kv.get<number>(COMPUTE_ADMISSION_CHECK_KEY),
    scheduleCheck,
    /**
     * Schedules the first check one interval after `from` and returns its time. A new allocation
     * schedules it when it starts, and a connected workspace found without one when it arms its
     * alarm or ticks, so its check comes an interval later instead of never.
     */
    scheduleFirstCheck(from: number): number {
      const at = from + COMPUTE_ADMISSION_INTERVAL_MS;
      scheduleCheck(at);
      return at;
    },
    /** The stored lease, if it is `allocationId`'s. */
    read(allocationId: string | null): WorkspaceProviderLease | undefined {
      const stored = kv.get<WorkspaceProviderLease>(WORKSPACE_PROVIDER_LEASE_KEY);
      return stored?.allocationId === allocationId ? stored : undefined;
    },
    write(lease: WorkspaceProviderLease): void {
      kv.put<WorkspaceProviderLease>(WORKSPACE_PROVIDER_LEASE_KEY, lease);
    },
    /** The admitted billing interval recorded for this allocation, if any. */
    readBillingAdmission(allocationId: string | null): WorkspaceBillingAdmission | undefined {
      if (allocationId === null) return undefined;
      const stored = kv.get(WORKSPACE_BILLING_ADMISSION_KEY);
      const parsed = workspaceBillingAdmissionSchema.safeParse(stored);
      if (!parsed.success || parsed.data.allocationId !== allocationId) return undefined;
      return parsed.data;
    },
    /** Records a fresh admission; a new allocation id replaces the previous record. */
    recordBillingAdmission(admission: WorkspaceBillingAdmission): void {
      kv.put<WorkspaceBillingAdmission>(WORKSPACE_BILLING_ADMISSION_KEY, admission);
    },
    /**
     * Returns the check in flight for `allocationId`, asking it to renew as well if `renew`, or
     * starts `run`, which reads `request.renew` only once it has the admission answer. A check for
     * another allocation keeps running but is no longer the one in flight.
     */
    join(
      allocationId: string,
      renew: boolean,
      run: (request: { readonly renew: boolean }) => Promise<void>
    ): Promise<void> {
      if (flight?.allocationId === allocationId) {
        flight.renew ||= renew;
        return flight.promise;
      }
      const started = { allocationId, renew, promise: Promise.resolve() };
      started.promise = Promise.resolve()
        .then(() => run(started))
        .finally(() => {
          if (flight === started) flight = null;
        });
      flight = started;
      return started.promise;
    },
  };
}

/**
 * What a tick does for a v1 workspace that is not deleted, before the allocation reducer sees it.
 * A durable allocation waiting for its wrapper is held from the reducer, and stopped once its
 * reconnect window has passed. A connected one rechecks compute admission when the check is due,
 * stops when idle, and leaves the reducer only the heartbeat liveness checks. A due check moves
 * out by the retry pause even while a stop runs, which only skips the recheck. Anything else goes
 * to the reducer as it is.
 */
export function workspaceTick(facts: {
  state: AllocationState;
  /** The instant the tick handles. */
  at: number;
  /** The clock, which a connected workspace with no check time counts its first check from. */
  now: number;
  /** The provider keeps the workspace disk across a stop. */
  durable: boolean;
  reconnectAt: number | null;
  checkAt: number | undefined;
  /** A workspace stop is in flight. */
  stopping: boolean;
  /** A forced-stop deadline is committed, so termination is already guaranteed. */
  forcedStop: boolean;
  idleDue: boolean;
}):
  | { kind: 'reduce' }
  | {
      kind: 'hold';
      reconnectStop: boolean;
      /** The next admission check time to store, if it changes. */
      scheduleCheckAt: number | undefined;
      recheckLease: boolean;
    }
  | {
      kind: 'connected';
      /** The next admission check time to store, if it changes. */
      scheduleCheckAt: number | undefined;
      recheckLease: boolean;
      idleStop: boolean;
    } {
  const { state, at } = facts;
  if (state.kind === 'disconnected' && facts.durable) {
    const checkAt = facts.checkAt ?? facts.now + COMPUTE_ADMISSION_INTERVAL_MS;
    const due = at >= checkAt;
    return {
      kind: 'hold',
      reconnectStop: facts.reconnectAt !== null && at >= facts.reconnectAt,
      scheduleCheckAt: due
        ? at + COMPUTE_ADMISSION_INTERVAL_MS
        : facts.checkAt === undefined
          ? checkAt
          : undefined,
      recheckLease: due && !facts.forcedStop,
    };
  }
  if (state.kind !== 'connected') return { kind: 'reduce' };
  const checkAt = facts.checkAt ?? facts.now + COMPUTE_ADMISSION_INTERVAL_MS;
  const due = at >= checkAt;
  return {
    kind: 'connected',
    scheduleCheckAt: due
      ? at + COMPUTE_ADMISSION_RETRY_MS
      : facts.checkAt === undefined
        ? checkAt
        : undefined,
    recheckLease: due && !facts.stopping,
    idleStop: facts.idleDue,
  };
}

export type WorkspaceLeaseState = ReturnType<typeof createWorkspaceLeaseState>;

type LeaseDatabase = ReturnType<typeof drizzle>;

/** The owners a lease check asks, besides those the stop it may start asks. */
export type LeaseOwners = StopOwners & {
  lease: WorkspaceLeaseState;
  provider: { adapter(): ProviderAdapter; leaseMs(): number };
};

export type WorkspaceAdmissionResult = Awaited<ReturnType<typeof admitWorkspaceCompute>>;

type WorkspaceAdmissionReadOwners = Pick<LeaseOwners, 'lease'> & {
  provider: { adapter(): ProviderAdapter };
};

type WorkspaceAdmissionOwners = Pick<LeaseOwners, 'lease'> & {
  allocation: { read(): Promise<AllocationState> };
  provider: { adapter(): ProviderAdapter };
};

class AdmissionCallTimeoutError extends Error {}

function absorbLateRejection<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => {});
  return promise;
}

async function withAdmissionDeadline<T>(
  operation: Promise<T>,
  deadlineAt: number,
  message: string
): Promise<T> {
  const guarded = absorbLateRejection(operation);
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new AdmissionCallTimeoutError(message);
  let timedOut = false;
  try {
    return await withTimeout(guarded, remaining, message, () => {
      timedOut = true;
    });
  } catch (error) {
    if (timedOut) throw new AdmissionCallTimeoutError(message);
    throw error;
  }
}

export function computeAdmissionTimeoutMs(db: LeaseDatabase): number {
  return admissionTimeoutMsForFactoryGrant(readWorkspaceSpec(db)?.spec.factoryGrantId);
}

function admissionTimeoutMsForFactoryGrant(factoryGrantId: string | undefined): number {
  return factoryGrantId === undefined
    ? COMPUTE_ADMISSION_TIMEOUT_MS
    : FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS;
}

function admissionDeadlineForFactoryGrant(
  factoryGrantId: string | undefined,
  callerDeadlineAt?: number
): number {
  const deadline = Date.now() + admissionTimeoutMsForFactoryGrant(factoryGrantId);
  return callerDeadlineAt === undefined ? deadline : Math.min(deadline, callerDeadlineAt);
}

async function readCurrentBillingGeneration(
  owners: {
    provider: { adapter(): ProviderAdapter };
  },
  deadlineAt: number,
  abandoned?: Promise<void>
): Promise<BillingGenerationRead> {
  try {
    const call = owners.provider.adapter().getBillingProjection?.();
    if (call === undefined) return { kind: 'none' };
    if (abandoned !== undefined) {
      const outcome = await Promise.race([
        absorbLateRejection(call).then(
          projection => ({ kind: 'settled' as const, projection }),
          () => ({ kind: 'unavailable' as const })
        ),
        abandoned.then(() => ({ kind: 'abandoned' as const })),
      ]);
      if (outcome.kind !== 'settled') return outcome;
      const generation = outcome.projection?.admittedGeneration;
      return generation === undefined || generation.length === 0
        ? { kind: 'none' }
        : { kind: 'generation', generation };
    }
    const projection = await withAdmissionDeadline(
      call,
      deadlineAt,
      'Billing projection timed out'
    );
    const generation = projection?.admittedGeneration;
    return generation === undefined || generation.length === 0
      ? { kind: 'none' }
      : { kind: 'generation', generation };
  } catch {
    return { kind: 'unavailable' };
  }
}

type WorkspaceAdmissionEvaluation =
  | {
      result: WorkspaceAdmissionResult;
      deadlineAt: number;
      currentBillingGeneration?: BillingGenerationRead;
    }
  | {
      result: WorkspaceAdmissionResult;
      deadlineAt?: undefined;
      currentBillingGeneration?: BillingGenerationRead;
    };

async function evaluateWorkspaceComputeAdmission(
  platform: Platform,
  db: LeaseDatabase,
  owners: WorkspaceAdmissionReadOwners,
  allocationId?: string | null,
  callerDeadlineAt?: number,
  accountAdmission?: AccountAdmissionContext
): Promise<WorkspaceAdmissionEvaluation> {
  const workspace = readWorkspaceSpec(db);
  if (workspace === null || !isSandboxV1Workspace(workspace)) return { result: { ok: true } };
  const deadlineAt = admissionDeadlineForFactoryGrant(
    workspace.spec.factoryGrantId,
    callerDeadlineAt
  );
  const recordedAdmission = owners.lease.readBillingAdmission(allocationId ?? null);
  const factoryWorkspace = workspace.spec.factoryGrantId === undefined ? undefined : workspace.spec;
  let currentBillingGeneration: BillingGenerationRead | undefined;
  let billingReadPending = false;
  let admissionTimedOut = false;
  const abandonBillingRead = Promise.withResolvers<void>();
  const loadRecordedAdmission = async () => {
    if (recordedAdmission === undefined) return undefined;
    if (admissionTimedOut) return 'unavailable' as const;
    billingReadPending = true;
    try {
      // The factory path loads the recorded admission inside `owners.lease.admit`,
      // which this call already bounds with the shared admission deadline. The
      // abandonment promise lets that same timer release the read without a
      // second timer racing it or logging after the refusal was returned.
      currentBillingGeneration = await readCurrentBillingGeneration(
        owners,
        deadlineAt,
        factoryWorkspace === undefined ? undefined : abandonBillingRead.promise
      );
    } finally {
      billingReadPending = false;
    }
    if (admissionTimedOut) return 'unavailable' as const;
    if (currentBillingGeneration.kind === 'abandoned') return 'unavailable' as const;
    if (currentBillingGeneration.kind === 'unavailable') {
      if (factoryWorkspace === undefined) {
        logControlDiagnostic(
          'sandbox_v1_billing_generation_unavailable',
          { sandboxId: platform.sandboxId, allocationId: allocationId ?? null, phase: 'renewal' },
          'warn'
        );
      }
      return 'unavailable' as const;
    }
    if (
      currentBillingGeneration.kind !== 'generation' ||
      currentBillingGeneration.generation !== recordedAdmission.billingGeneration
    ) {
      // A replacement billing generation is a fresh interval and needs fresh admission.
      return undefined;
    }
    return {
      admitted: recordedAdmission.admitted,
      ...(recordedAdmission.policy === undefined ? {} : { policy: recordedAdmission.policy }),
      billingGeneration: recordedAdmission.billingGeneration,
    };
  };
  const recorded = factoryWorkspace === undefined ? await loadRecordedAdmission() : undefined;
  if (recorded === 'unavailable') {
    return {
      result: { ok: false, reason: 'billing_generation_unavailable', retryable: true },
      deadlineAt,
    };
  }
  let result: WorkspaceAdmissionResult;
  try {
    result = await withAdmissionDeadline(
      owners.lease.admit({
        env: platform.env(),
        owner: { userId: workspace.spec.owner.userId, orgId: workspace.spec.owner.orgId },
        providerBinding: workspace.spec.providerBinding,
        allocation: workspace.spec.allocation,
        ...(recorded === undefined ? {} : { recordedAdmission: recorded }),
        ...(factoryWorkspace === undefined ? {} : { factoryWorkspace, loadRecordedAdmission }),
        ...(accountAdmission === undefined ? {} : { accountAdmission }),
      }),
      deadlineAt,
      'Compute admission timed out'
    );
  } catch (error) {
    if (!(error instanceof AdmissionCallTimeoutError)) throw error;
    admissionTimedOut = true;
    // Release any in-flight or late-started billing read before returning.
    abandonBillingRead.resolve();
    if (billingReadPending) {
      logControlDiagnostic(
        'sandbox_v1_billing_generation_unavailable',
        { sandboxId: platform.sandboxId, allocationId: allocationId ?? null, phase: 'renewal' },
        'warn'
      );
      return {
        result: { ok: false, reason: 'billing_generation_unavailable', retryable: true },
        deadlineAt,
        ...(currentBillingGeneration === undefined ? {} : { currentBillingGeneration }),
      };
    }
    logControlDiagnostic(
      'sandbox_v1_compute_refused',
      { sandboxId: platform.sandboxId, reason: 'entitlement_check_unavailable' },
      'warn'
    );
    return {
      result: { ok: false, reason: 'entitlement_check_unavailable', retryable: true },
      deadlineAt,
      ...(currentBillingGeneration === undefined ? {} : { currentBillingGeneration }),
    };
  }
  if (!result.ok) {
    if (factoryWorkspace !== undefined && result.reason === 'billing_generation_unavailable') {
      logControlDiagnostic(
        'sandbox_v1_billing_generation_unavailable',
        { sandboxId: platform.sandboxId, allocationId: allocationId ?? null, phase: 'renewal' },
        'warn'
      );
    } else {
      logControlDiagnostic(
        'sandbox_v1_compute_refused',
        { sandboxId: platform.sandboxId, reason: result.reason },
        'warn'
      );
    }
  }
  return {
    result,
    deadlineAt,
    ...(currentBillingGeneration === undefined ? {} : { currentBillingGeneration }),
  };
}

/**
 * The authoritative compute-admission recheck inside the DO. It reads the persisted placement
 * and payer and re-proves the rollout, the live account and the entitlement immediately before
 * physical compute is created, resumed or its grants renewed, so a queued send, an alarm flush
 * or a paid-to-free downgrade cannot start compute the API would refuse.
 */
export async function workspaceComputeAdmission(
  platform: Platform,
  db: LeaseDatabase,
  owners: WorkspaceAdmissionOwners,
  allocationId?: string | null,
  callerDeadlineAt?: number,
  accountAdmission?: AccountAdmissionContext
): Promise<WorkspaceAdmissionResult> {
  const evaluated = await evaluateWorkspaceComputeAdmission(
    platform,
    db,
    owners,
    allocationId,
    callerDeadlineAt,
    accountAdmission
  );
  const { result, deadlineAt } = evaluated;
  if (
    !result.ok ||
    result.freshAdmission === undefined ||
    allocationId === null ||
    allocationId === undefined ||
    deadlineAt === undefined
  ) {
    return result;
  }
  const currentBillingGeneration =
    evaluated.currentBillingGeneration ?? (await readCurrentBillingGeneration(owners, deadlineAt));
  if (currentBillingGeneration.kind === 'generation') {
    let current: AllocationState;
    try {
      current = await withAdmissionDeadline(
        owners.allocation.read(),
        deadlineAt,
        'Allocation read timed out'
      );
    } catch (error) {
      if (!(error instanceof AdmissionCallTimeoutError)) throw error;
      logControlDiagnostic(
        'sandbox_v1_compute_refused',
        { sandboxId: platform.sandboxId, reason: 'entitlement_check_unavailable' },
        'warn'
      );
      return { ok: false, reason: 'entitlement_check_unavailable', retryable: true };
    }
    if (current.allocationId === allocationId) {
      owners.lease.recordBillingAdmission({
        allocationId,
        admitted: true,
        policy: result.freshAdmission.policy,
        billingGeneration: currentBillingGeneration.generation,
      });
    }
  } else if (currentBillingGeneration.kind === 'unavailable') {
    logControlDiagnostic(
      'sandbox_v1_billing_generation_unavailable',
      { sandboxId: platform.sandboxId, allocationId, phase: 'record' },
      'warn'
    );
    return { ok: false, reason: 'billing_generation_unavailable', retryable: true };
  }
  return result;
}

/**
 * Evaluates compute admission before a durable wrapper reconnect binds its socket. A timeout is
 * retryable, so a revoked workspace cannot resume compute through a reconnect.
 */
export async function workspaceReconnectAdmission(
  platform: Platform,
  db: LeaseDatabase,
  owners: WorkspaceAdmissionOwners,
  allocationId: string
): Promise<WorkspaceAdmissionResult> {
  try {
    return await workspaceComputeAdmission(platform, db, owners, allocationId);
  } catch {
    logControlDiagnostic(
      'sandbox_v1_compute_refused',
      { sandboxId: platform.sandboxId, allocationId, reason: 'entitlement_check_unavailable' },
      'warn'
    );
    return { ok: false, reason: 'entitlement_check_unavailable', retryable: true };
  }
}

/**
 * The passive preview check: evaluates the same placement admission but never records a fresh
 * billing admission, so a retryable read stays read-only.
 */
export async function previewWorkspaceComputeAdmission(
  platform: Platform,
  db: LeaseDatabase,
  owners: WorkspaceAdmissionReadOwners,
  allocationId?: string | null,
  callerDeadlineAt?: number,
  accountAdmission?: AccountAdmissionContext
): Promise<WorkspaceAdmissionResult> {
  return (
    await evaluateWorkspaceComputeAdmission(
      platform,
      db,
      owners,
      allocationId,
      callerDeadlineAt,
      accountAdmission
    )
  ).result;
}

/**
 * Renews a connected allocation's provider lease when activity or the allocation's lease effect
 * asks. While a retry window is open, the scheduled check renews instead; the check stores the
 * window and its time together.
 */
export async function renewWorkspaceLease(
  platform: Platform,
  db: LeaseDatabase,
  owners: LeaseOwners,
  state: AllocationState
): Promise<void> {
  const lease = owners.lease.read(state.allocationId);
  const now = Date.now();
  const nextCheckAt = owners.lease.nextCheckAt();
  if (lease?.retryUntil !== undefined && now < (nextCheckAt ?? Infinity)) return;
  if (
    lease !== undefined &&
    lease.retryUntil === undefined &&
    nextCheckAt !== undefined &&
    nextCheckAt > now &&
    lease.expiresAt !== undefined &&
    nextCheckAt < lease.expiresAt - DEADLINE_MS.idleStopLeaseMargin
  ) {
    let leaseMs = 0;
    try {
      leaseMs = owners.provider.leaseMs();
    } catch {
      // Fall through to the bounded recheck so the failure takes the existing diagnostic path.
    }
    const margin = Math.min(ACTIVITY_LEASE_RENEWAL_MARGIN_MS, leaseMs / 2);
    if (leaseMs > 0 && lease.expiresAt > now && lease.expiresAt - now >= leaseMs - margin) return;
  }
  await recheckWorkspaceLease(platform, db, owners, state, true);
}

/**
 * Rechecks compute admission for the allocation and renews its provider lease when it is due, or
 * when `renew`. Joins the check in flight for the same allocation. A denied admission, or a retry
 * window that runs out, stops the workspace.
 */
export function recheckWorkspaceLease(
  platform: Platform,
  db: LeaseDatabase,
  owners: LeaseOwners,
  state: AllocationState,
  renew = false
): Promise<void> {
  if (state.allocationId === null || state.providerRef === null) return Promise.resolve();
  const { allocationId, providerRef } = state;
  return owners.lease.join(allocationId, renew, async request => {
    try {
      await checkWorkspaceLease(platform, db, owners, allocationId, request, providerRef);
    } catch (error) {
      logControlDiagnostic(
        'lease_renewal_failed',
        {
          allocationId,
          reason: 'admission_check_failed',
          errorName: error instanceof Error ? error.name : 'unknown',
        },
        'warn'
      );
    }
  });
}

async function checkWorkspaceLease(
  platform: Platform,
  db: LeaseDatabase,
  owners: LeaseOwners,
  allocationId: string,
  request: { readonly renew: boolean },
  providerRef: string
): Promise<void> {
  const startedAt = Date.now();
  const lease = owners.lease.read(allocationId) ?? { allocationId };
  // Keep time for the normal disk capture and stop after the last confirmed lease.
  const stopBy =
    lease.expiresAt === undefined ? Infinity : lease.expiresAt - DEADLINE_MS.idleStopLeaseMargin;
  let admission: WorkspaceAdmissionResult;
  try {
    admission = await workspaceComputeAdmission(platform, db, owners, allocationId);
  } catch {
    logControlDiagnostic(
      'sandbox_v1_compute_refused',
      { reason: 'entitlement_check_unavailable' },
      'warn'
    );
    admission = { ok: false, retryable: true, reason: 'entitlement_check_unavailable' };
  }
  let expiresAt = lease.expiresAt;
  let unavailable = !admission.ok && admission.retryable === true;
  const denied = !admission.ok && admission.retryable !== true;
  const current = await owners.allocation.read();
  if (
    current.allocationId !== allocationId ||
    current.providerRef !== providerRef ||
    (current.kind !== 'connected' && current.kind !== 'disconnected')
  )
    return;
  if (
    current.kind === 'connected' &&
    admission.ok &&
    !owners.stop.inFlight() &&
    (request.renew ||
      expiresAt === undefined ||
      lease.retryUntil !== undefined ||
      stopBy <= startedAt + COMPUTE_ADMISSION_INTERVAL_MS)
  ) {
    const leaseMs = owners.provider.leaseMs();
    const renewalStartedAt = Date.now();
    const renewed = await withTimeout(
      owners.provider.adapter().ensureLeaseAtLeast(providerRef, leaseMs),
      COMPUTE_ADMISSION_TIMEOUT_MS,
      'Sandbox lease renewal timed out'
    ).then(
      () => true,
      () => false
    );
    if (renewed) {
      expiresAt = Math.max(expiresAt ?? 0, renewalStartedAt + leaseMs);
    } else {
      unavailable = true;
      logControlDiagnostic(
        'lease_renewal_failed',
        { allocationId, reason: 'provider_unavailable' },
        'warn'
      );
    }
  }
  await platform.enqueue(async () => {
    const latest = await owners.allocation.read();
    const connected = latest.kind === 'connected';
    if (
      latest.allocationId !== allocationId ||
      latest.providerRef !== providerRef ||
      !workspaceMutable(db)
    )
      return;
    const now = Date.now();
    const retryUntil = unavailable
      ? (lease.retryUntil ?? Math.min(startedAt + COMPUTE_ADMISSION_RETRY_WINDOW_MS, stopBy))
      : undefined;
    const stop = denied || (retryUntil !== undefined && now >= retryUntil);
    if (!connected && latest.kind !== 'disconnected' && !(stop && latest.kind === 'stopping'))
      return;
    owners.lease.write({ allocationId, expiresAt, retryUntil });
    const nextCheck = connected
      ? Math.min(
          now + COMPUTE_ADMISSION_INTERVAL_MS,
          (expiresAt ?? Infinity) - DEADLINE_MS.idleStopLeaseMargin
        )
      : now + COMPUTE_ADMISSION_INTERVAL_MS;
    const checkAt = stop
      ? now + COMPUTE_ADMISSION_RETRY_MS
      : retryUntil === undefined
        ? Math.max(now + COMPUTE_ADMISSION_RETRY_MS, nextCheck)
        : Math.min(now + COMPUTE_ADMISSION_RETRY_MS, retryUntil);
    owners.lease.scheduleCheck(checkAt);
    if (stop) {
      logControlDiagnostic('sandbox_v1_compute_stop_requested', {
        allocationId,
        reason: retryUntil === undefined ? 'entitlement_denied' : 'lease_retry_exhausted',
      });
      // Before the alarm is rearmed: the alarm time depends on the stop in flight.
      if (readWorkspaceSpec(db)?.spec.factoryGrantId !== undefined) {
        await beginFactoryWorkspaceStop(
          platform,
          db,
          owners,
          allocationId,
          denied && !admission.ok && admission.reason === 'workflow_not_authorized'
            ? true
            : undefined
        );
      } else {
        await beginWorkspaceLeaseStop(platform, db, owners, allocationId);
      }
    }
    await platform.reschedule();
  });
}
