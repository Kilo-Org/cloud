import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { withTimeout } from '@kilocode/worker-utils';
import { DEADLINE_MS } from '../../sandbox-control/deadlines.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import { FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS } from '../../shared/control-plane-timers.js';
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
const COMPUTE_ADMISSION_TIMEOUT_MS = 3_000;
const BILLING_GENERATION_TIMEOUT_MS = 3_000;
const COMPUTE_ADMISSION_RETRY_MS = 5_000;
const COMPUTE_ADMISSION_RETRY_WINDOW_MS = 20_000;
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
  | { kind: 'unavailable' };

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

async function readCurrentBillingGeneration(
  owners: {
    provider: { adapter(): ProviderAdapter };
  },
  timeoutMs = COMPUTE_ADMISSION_TIMEOUT_MS
): Promise<BillingGenerationRead> {
  try {
    const pending = owners.provider.adapter().getBillingProjection?.();
    const projection = await withTimeout(
      Promise.resolve(pending),
      timeoutMs,
      'Billing generation read timed out'
    );
    const generation = projection?.admittedGeneration;
    return generation === undefined || generation.length === 0
      ? { kind: 'none' }
      : { kind: 'generation', generation };
  } catch {
    return { kind: 'unavailable' };
  }
}

function workspaceAdmissionTimeoutMs(db: LeaseDatabase, deadlineAt?: number): number {
  const factory = readWorkspaceSpec(db)?.spec.factoryGrantId !== undefined;
  const configured = factory ? FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS : COMPUTE_ADMISSION_TIMEOUT_MS;
  return deadlineAt === undefined
    ? configured
    : Math.max(1, Math.min(configured, deadlineAt - Date.now()));
}

function billingGenerationTimeoutMs(admissionTimeoutMs: number): number {
  // Finish the projection read just inside the outer admission bound so a stalled
  // billing read is classified as unavailable billing generation, not as an admission timeout.
  return Math.min(BILLING_GENERATION_TIMEOUT_MS, Math.max(1, admissionTimeoutMs - 1));
}

async function boundedWorkspaceAdmission(
  platform: Platform,
  allocationId: string | null | undefined,
  timeoutMs: number,
  run: (billingTimeoutMs: number) => Promise<WorkspaceAdmissionResult>
): Promise<WorkspaceAdmissionResult> {
  let timedOut = false;
  try {
    return await withTimeout(
      run(billingGenerationTimeoutMs(timeoutMs)),
      timeoutMs,
      'Compute admission timed out',
      () => {
        timedOut = true;
      }
    );
  } catch (error) {
    if (!timedOut) throw error;
    logControlDiagnostic(
      'sandbox_v1_compute_refused',
      {
        sandboxId: platform.sandboxId,
        ...(allocationId === null || allocationId === undefined ? {} : { allocationId }),
        reason: 'entitlement_check_unavailable',
      },
      'warn'
    );
    return { ok: false, reason: 'entitlement_check_unavailable', retryable: true };
  }
}

async function evaluateWorkspaceComputeAdmission(
  platform: Platform,
  db: LeaseDatabase,
  owners: WorkspaceAdmissionReadOwners,
  allocationId?: string | null,
  billingTimeoutMs = COMPUTE_ADMISSION_TIMEOUT_MS
): Promise<{
  result: WorkspaceAdmissionResult;
  currentBillingGeneration?: BillingGenerationRead;
}> {
  const workspace = readWorkspaceSpec(db);
  if (workspace === null || !isSandboxV1Workspace(workspace)) return { result: { ok: true } };
  const recordedAdmission = owners.lease.readBillingAdmission(allocationId ?? null);
  const factoryWorkspace = workspace.spec.factoryGrantId === undefined ? undefined : workspace.spec;
  let currentBillingGeneration: BillingGenerationRead | undefined;
  const loadRecordedAdmission = async () => {
    if (recordedAdmission === undefined) return undefined;
    currentBillingGeneration = await readCurrentBillingGeneration(owners, billingTimeoutMs);
    if (currentBillingGeneration.kind === 'unavailable') {
      logControlDiagnostic(
        'sandbox_v1_billing_generation_unavailable',
        { sandboxId: platform.sandboxId, allocationId: allocationId ?? null, phase: 'renewal' },
        'warn'
      );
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
    return { result: { ok: false, reason: 'billing_generation_unavailable', retryable: true } };
  }
  const result = await owners.lease.admit({
    env: platform.env(),
    owner: { userId: workspace.spec.owner.userId, orgId: workspace.spec.owner.orgId },
    providerBinding: workspace.spec.providerBinding,
    allocation: workspace.spec.allocation,
    ...(recorded === undefined ? {} : { recordedAdmission: recorded }),
    ...(factoryWorkspace === undefined ? {} : { factoryWorkspace, loadRecordedAdmission }),
  });
  if (!result.ok) {
    logControlDiagnostic(
      'sandbox_v1_compute_refused',
      { sandboxId: platform.sandboxId, reason: result.reason },
      'warn'
    );
  }
  return {
    result,
    ...(currentBillingGeneration === undefined ? {} : { currentBillingGeneration }),
  };
}

/**
 * The authoritative compute-admission recheck inside the DO. It reads the persisted placement
 * and payer and re-proves the rollout, the live account and the entitlement immediately before
 * physical compute is created, resumed or its grants renewed, so a queued send, an alarm flush
 * or a paid-to-free downgrade cannot start compute the API would refuse.
 */
async function runWorkspaceComputeAdmission(
  platform: Platform,
  db: LeaseDatabase,
  owners: WorkspaceAdmissionOwners,
  allocationId: string | null | undefined,
  billingTimeoutMs: number
): Promise<WorkspaceAdmissionResult> {
  const evaluated = await evaluateWorkspaceComputeAdmission(
    platform,
    db,
    owners,
    allocationId,
    billingTimeoutMs
  );
  const { result } = evaluated;
  if (
    !result.ok ||
    result.freshAdmission === undefined ||
    allocationId === null ||
    allocationId === undefined
  ) {
    return result;
  }
  const currentBillingGeneration =
    evaluated.currentBillingGeneration ??
    (await readCurrentBillingGeneration(owners, billingTimeoutMs));
  if (currentBillingGeneration.kind === 'generation') {
    const current = await owners.allocation.read();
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

export async function workspaceComputeAdmission(
  platform: Platform,
  db: LeaseDatabase,
  owners: WorkspaceAdmissionOwners,
  allocationId?: string | null,
  options?: { deadlineAt?: number }
): Promise<WorkspaceAdmissionResult> {
  const timeoutMs = workspaceAdmissionTimeoutMs(db, options?.deadlineAt);
  return boundedWorkspaceAdmission(platform, allocationId, timeoutMs, billingTimeoutMs =>
    runWorkspaceComputeAdmission(platform, db, owners, allocationId, billingTimeoutMs)
  );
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
  return workspaceComputeAdmission(platform, db, owners, allocationId).catch(() => {
    logControlDiagnostic(
      'sandbox_v1_compute_refused',
      { sandboxId: platform.sandboxId, allocationId, reason: 'entitlement_check_unavailable' },
      'warn'
    );
    return { ok: false, reason: 'entitlement_check_unavailable', retryable: true } as const;
  });
}

/**
 * The passive preview check: evaluates the same placement admission but never records a fresh
 * billing admission, so a retryable read stays read-only.
 */
export async function previewWorkspaceComputeAdmission(
  platform: Platform,
  db: LeaseDatabase,
  owners: WorkspaceAdmissionReadOwners,
  allocationId?: string | null
): Promise<WorkspaceAdmissionResult> {
  const timeoutMs = workspaceAdmissionTimeoutMs(db);
  return boundedWorkspaceAdmission(platform, allocationId, timeoutMs, async billingTimeoutMs => {
    const evaluated = await evaluateWorkspaceComputeAdmission(
      platform,
      db,
      owners,
      allocationId,
      billingTimeoutMs
    );
    return evaluated.result;
  });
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
  if (
    owners.lease.read(state.allocationId)?.retryUntil !== undefined &&
    Date.now() < (owners.lease.nextCheckAt() ?? Infinity)
  )
    return;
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
  const admission = await workspaceComputeAdmission(platform, db, owners, allocationId).catch(
    () => {
      logControlDiagnostic(
        'sandbox_v1_compute_refused',
        { reason: 'entitlement_check_unavailable' },
        'warn'
      );
      return { ok: false, retryable: true, reason: 'entitlement_check_unavailable' } as const;
    }
  );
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
