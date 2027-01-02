import { withTimeout } from '@kilocode/worker-utils';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import { SANDBOX_USAGE_SKUS } from '../../container-usage-context.js';
import {
  getWorktreeCredentialContainment,
  type CredentialContainmentRequirements,
} from '../../sandbox-control/credential-containment.js';
import { leaseAtLeastMs } from '../../sandbox-control/deadlines.js';
import {
  logControlDiagnostic,
  sanitizeDiagnosticToken,
} from '../../sandbox-control/diagnostics.js';
import type { ProviderAdapter, ProviderAllocationIntent } from '../../sandbox-control/provider.js';
import {
  RUNTIME_HARNESSES,
  type RuntimeHarness,
} from '../../shared/control-plane-runtime-contract.js';
import type { WorkspaceBillingProjection } from '../../shared/workspace-runtime-status.js';
import type { AgentSandboxProvider } from '../../types.js';
import type { AllocationState, SandboxTimers } from './allocation.js';
import { readAllocationState, writeProviderPin } from './allocation-store.js';
import { factoryProviderCallUnsettled } from './factory-allocation-evidence.js';
import type { Platform } from './platform.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { defaultPin, readProviderPin } from './provider-pin.js';
import {
  readWorkspaceSpec,
  readWorkspaceSpecState,
  requiresExactWorkspaceStop,
  WORKSPACE_HARNESS_KILO2,
} from './workspace-spec.js';
import type { WorkspaceStopState } from './workspace-stop.js';

const RUNTIME_HARNESS_KEY = 'runtime_harness';
export const BILLING_PROJECTION_TIMEOUT_MS = 3_000;
export const BILLING_PROJECTION_CACHE_TTL_MS = 2_000;

function absorbLateRejection<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => {});
  return promise;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => sameValue(value, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left).filter(key => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter(key => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    key => Object.prototype.hasOwnProperty.call(right, key) && sameValue(left[key], right[key])
  );
}

type ProviderRuntimeDatabase = ReturnType<typeof drizzle>;
type ProviderBillingResult = Awaited<
  ReturnType<NonNullable<ProviderAdapter['getBillingProjection']>>
>;

type BillingCacheEntry = {
  generation: number;
  expiresAt: number;
  value: WorkspaceBillingProjection;
};

type BillingInFlight = {
  generation: number;
  promise: Promise<ProviderBillingResult>;
};

/**
 * Which provider adapter serves this sandbox and the pin it was built from, held in memory and in
 * the allocation row's pin column. Until a pin is restored or bound, the sandbox is unpinned and
 * served by the default container adapter, built on first use so a factory replaced before then
 * builds it. Also owns the runtime harness every allocation of the sandbox runs.
 */
export function createProviderRuntime(
  db: ProviderRuntimeDatabase,
  storage: DurableObjectStorage,
  sandboxId: string,
  deps: {
    /** Builds the adapter for a pin. Read at each call: tests replace the factory. */
    build(pin: StoredProviderPin): ProviderAdapter;
    timers(): SandboxTimers;
    /** How long an unconnected sandbox may idle before it is released. */
    idleTimeoutMs(): number;
  }
) {
  // The pin and its adapter are one state: they change together or not at all.
  let state:
    | { kind: 'unpinned'; defaultAdapter?: ProviderAdapter }
    | { kind: 'pinned'; pin: StoredProviderPin; adapter: ProviderAdapter } = {
    kind: 'unpinned',
  };
  let billingGeneration = 0;
  let billingCache: BillingCacheEntry | null = null;
  let billingInFlight: BillingInFlight | null = null;
  let observedAllocationKey: string | null = null;

  const invalidateBilling = (): void => {
    billingGeneration += 1;
    billingCache = null;
    billingInFlight = null;
  };

  const observeAllocation = async (): Promise<void> => {
    let allocation: AllocationState;
    try {
      allocation = await readAllocationState(db);
    } catch {
      return;
    }
    const key = `${allocation.kind}:${allocation.allocationId ?? ''}`;
    if (observedAllocationKey === null) {
      observedAllocationKey = key;
      return;
    }
    if (observedAllocationKey !== key) {
      observedAllocationKey = key;
      invalidateBilling();
    }
  };

  const samePin = (a: StoredProviderPin, b: StoredProviderPin): boolean =>
    a === b || sameValue(a, b);

  const sameServedState = (before: typeof state, after: typeof state): boolean => {
    if (before.kind === 'unpinned' && after.kind === 'unpinned') {
      return before.defaultAdapter === after.defaultAdapter;
    }
    if (before.kind === 'pinned' && after.kind === 'pinned') {
      return before.adapter === after.adapter && samePin(before.pin, after.pin);
    }
    return false;
  };

  const served = (): ProviderAdapter => {
    if (state.kind === 'pinned') return state.adapter;
    state.defaultAdapter ??= deps.build(defaultPin(sandboxId, 'cloudflare-containers'));
    return state.defaultAdapter;
  };
  /** Serves the sandbox from `next` and its adapter, built from the pin when none is given. */
  const use = (next: StoredProviderPin, built?: ProviderAdapter): void => {
    const nextAdapter = built ?? deps.build(next);
    const nextState: typeof state = { kind: 'pinned', pin: next, adapter: nextAdapter };
    const changed = !sameServedState(state, nextState);
    state = nextState;
    if (changed) invalidateBilling();
  };
  const pin = () => (state.kind === 'pinned' ? state.pin : null);
  const allocationName = () => pin()?.allocationName ?? sandboxId;
  const cleanupStop = (ref: string | null, allocationId: string | null, deletion: boolean) => {
    const current = pin();
    const provider = served();
    const intent: ProviderAllocationIntent = {
      intentId: allocationId ?? '',
      createdAt: Date.now(),
      allocationName: current?.allocationName ?? sandboxId,
      ...(current?.containment == null ? {} : { containment: current.containment }),
    };
    if (current?.isolatedReadOnlyRepository !== undefined) {
      return provider.fenceAndStop?.(ref, intent) ?? Promise.resolve('retryable' as const);
    }
    return provider.stop(ref, deletion ? intent : null);
  };
  return {
    adapter: served,
    pin,
    kind: (): AgentSandboxProvider => pin()?.provider ?? 'cloudflare-containers',
    /**
     * The one resolved containment requirement for this sandbox: the Worker-selected
     * per-requirement value, else the environment default. Every consumer (grants and the provider
     * create intent) reads this, so the physical container class and the grant can never disagree.
     */
    containment: (): CredentialContainmentRequirements =>
      pin()?.containment ?? getWorktreeCredentialContainment(),
    /** The physical name of the sandbox's allocation. */
    allocationName,
    /** Whether the workspace disk outlives the compute that runs it. */
    durable: () =>
      served().workspaceSnapshots !== undefined || served().retainedWorkspace !== undefined,
    /** Builds the adapter for `next` without serving it, so a failure changes nothing. */
    build: (next: StoredProviderPin) => deps.build(next),
    use,
    /** Stores `next` and serves the sandbox from it, through `built` when given. */
    async bind(next: StoredProviderPin, built?: ProviderAdapter): Promise<void> {
      const nextAdapter = built ?? deps.build(next);
      await writeProviderPin(db, next);
      const nextState: typeof state = { kind: 'pinned', pin: next, adapter: nextAdapter };
      const changed = !sameServedState(state, nextState);
      state = nextState;
      if (changed) invalidateBilling();
    },
    /**
     * Serves the stored pin. A row without one is served as the retired cloudflare provider, which
     * refuses it, not as the unpinned containers default: init writes a pin with every row it
     * creates, so a missing pin is not a provider choice and is not guessed.
     */
    async restore(): Promise<StoredProviderPin> {
      const stored = (await readProviderPin(db, sandboxId)) ?? defaultPin(sandboxId, 'cloudflare');
      use(stored);
      return stored;
    },
    /**
     * The runtime harness the sandbox's workspace fixes, else the one its first allocation fixed.
     * The workspace spec wins because a sandbox_v1 workspace must never fall back to Kilo v1.
     */
    async harness(): Promise<RuntimeHarness | undefined> {
      if (readWorkspaceSpecState(db)?.harness === WORKSPACE_HARNESS_KILO2) {
        return WORKSPACE_HARNESS_KILO2;
      }
      return z
        .enum(RUNTIME_HARNESSES)
        .optional()
        .parse(await storage.get(RUNTIME_HARNESS_KEY));
    },
    /**
     * Fixes the runtime harness for every later allocation, as a storage entry, so it is written
     * in one put with other keys.
     */
    setHarness: (harness: RuntimeHarness) => ({ [RUNTIME_HARNESS_KEY]: harness }),
    /** The provider lease a workspace allocation holds: at least long enough to idle out. */
    leaseMs: () => Math.max(deps.timers().providerLeaseMs, leaseAtLeastMs(deps.idleTimeoutMs())),
    /** A bounded stop of a ref this sandbox no longer tracks, for cleanup; logs the outcome. */
    async stopRef(
      ref: string,
      allocationId: string | null
    ): Promise<{ confirmed: boolean; errorName: string; cause: string }> {
      let failure: { errorName: string; cause: string } | undefined;
      const result = await withTimeout(
        cleanupStop(ref, allocationId, false),
        deps.timers().providerStopAttemptMs,
        'Sandbox cleanup stop timed out'
      ).catch(error => {
        failure = {
          errorName: error instanceof Error ? sanitizeDiagnosticToken(error.name) : 'unknown',
          cause: error instanceof Error ? sanitizeDiagnosticToken(error.message) : 'unknown',
        };
        return 'retryable' as const;
      });
      logControlDiagnostic('stop_origin', {
        origin: 'cleanup',
        allocationName: allocationName(),
        allocationId,
        result,
        ...failure,
      });
      return {
        confirmed: result === 'terminal',
        errorName: failure?.errorName ?? 'none',
        cause: failure?.cause ?? (result === 'terminal' ? 'stop_confirmed' : 'stop_not_confirmed'),
      };
    },
    /**
     * The deletion stop: a bounded provider stop that reports whether the
     * provider confirmed a terminal stop. Runs outside the serial queue.
     */
    async stopConfirmed(providerRef: string | null, allocationId: string | null): Promise<boolean> {
      try {
        return (
          (await withTimeout(
            cleanupStop(providerRef, allocationId, true),
            deps.timers().providerStopAttemptMs,
            'Worktree deletion stop timed out'
          )) === 'terminal'
        );
      } catch {
        return false;
      }
    },
    /** Who pays for the workspace and whether billing blocks it, from the pin and the provider. */
    async billingProjection(): Promise<WorkspaceBillingProjection | null> {
      await observeAllocation();
      const current = pin();
      if (current === null) return null;
      const adapter = served();
      const snapshotGeneration = billingGeneration;
      const now = Date.now();
      if (
        billingCache !== null &&
        billingCache.generation === snapshotGeneration &&
        billingCache.expiresAt > now
      ) {
        return billingCache.value;
      }

      const project = (projection: ProviderBillingResult): WorkspaceBillingProjection => {
        const context = projection?.context;
        const subject = context?.subject ?? current.billing?.subject;
        const actor = context?.actor ?? current.billing?.actor;
        const onBehalfOf = context?.onBehalfOf ?? current.billing?.onBehalfOf;
        const enforcementRequested = current.billing !== null;
        return {
          payer: subject ? { type: subject.type, id: subject.id } : null,
          actor: actor ? { type: actor.type, id: actor.id } : null,
          onBehalfOf: onBehalfOf ? { type: onBehalfOf.type, id: onBehalfOf.id } : null,
          sku: projection === undefined ? null : SANDBOX_USAGE_SKUS[projection.sandboxClassName],
          blocked: projection?.blocked ?? (enforcementRequested ? null : false),
          enforcementRequested,
          intervalStartedAt: context?.startEpochMs ?? null,
          meterInstanceId: current.billing?.sandboxId ?? null,
        };
      };

      if (billingInFlight !== null && billingInFlight.generation === snapshotGeneration) {
        const projection = await billingInFlight.promise;
        if (billingGeneration !== snapshotGeneration) return null;
        return project(projection);
      }

      const startedAt = Date.now();
      let call: ReturnType<NonNullable<ProviderAdapter['getBillingProjection']>> | undefined;
      try {
        call = adapter.getBillingProjection?.();
      } catch {
        call = undefined;
      }
      if (call === undefined) {
        return project(undefined);
      }
      const callPromise = call;
      const expiresAt = startedAt + BILLING_PROJECTION_CACHE_TTL_MS;
      const entry: BillingInFlight = {
        generation: snapshotGeneration,
        promise: Promise.resolve(undefined),
      };
      billingInFlight = entry;
      entry.promise = (async (): Promise<ProviderBillingResult> => {
        let projection: ProviderBillingResult;
        try {
          projection = await withTimeout(
            absorbLateRejection(callPromise),
            BILLING_PROJECTION_TIMEOUT_MS,
            'Billing projection timed out'
          );
        } catch {
          projection = undefined;
        }
        await observeAllocation();
        if (billingInFlight === entry) {
          billingInFlight = null;
        }
        if (
          projection !== undefined &&
          billingGeneration === snapshotGeneration &&
          entry.generation === snapshotGeneration
        ) {
          billingCache = {
            generation: snapshotGeneration,
            expiresAt,
            value: project(projection),
          };
        }
        return projection;
      })();
      const projection = await entry.promise;
      if (billingGeneration !== snapshotGeneration) return null;
      return project(projection);
    },
  };
}

export type ProviderRuntime = ReturnType<typeof createProviderRuntime>;

/** The owners a provider stop asks. Each answer is read when it is used. */
export type ProviderRuntimeOwners = {
  allocation: { read(): Promise<AllocationState> };
  stop: Pick<WorkspaceStopState, 'read' | 'factory'>;
  provider: ProviderRuntime;
};

/** The owners a provider lease renewal asks. Each answer is read when it is used. */
export type ProviderLeaseOwners = {
  allocation: { read(): Promise<AllocationState> };
  provider: Pick<ProviderRuntime, 'adapter' | 'allocationName'>;
};

/**
 * One attempt of the stop ladder. When the workspace stop verified this allocation's retained disk,
 * the provider stops that disk, and the result is dropped if a newer workspace stop began meanwhile.
 */
export async function runProviderStop(
  platform: Platform,
  storage: DurableObjectStorage,
  db: ProviderRuntimeDatabase,
  owners: ProviderRuntimeOwners & { launch: { busy(): boolean } },
  allocationId: string | null,
  stopAttempt: number
): Promise<void> {
  const state = await owners.allocation.read();
  if (
    state.kind !== 'stopping' ||
    state.allocationId !== allocationId ||
    state.stopAttempt !== stopAttempt ||
    state.stopPending
  )
    return;
  const intent: ProviderAllocationIntent = {
    intentId: state.allocationId ?? '',
    createdAt: Date.now(),
    allocationName: owners.provider.allocationName(),
    containment: owners.provider.containment(),
  };
  let confirmed = false;
  let providerFenced = false;
  let verifiedStopEpoch: number | undefined;
  let failure: { errorName: string; cause: string } | undefined;
  try {
    const stop = await owners.stop.read();
    const factory = owners.stop.factory();
    const factoryStop = factory?.allocationId === allocationId ? factory : undefined;
    const retained = owners.provider.adapter().retainedWorkspace;
    const verifiedDisk = stop.retainedDisk;
    const verified =
      verifiedDisk !== undefined &&
      verifiedDisk.providerRef === state.providerRef &&
      verifiedDisk.allocationId === state.allocationId &&
      (factoryStop?.forceAt == null || Date.now() < factoryStop.forceAt);
    if (verified) verifiedStopEpoch = stop.epoch;
    const workspace = readWorkspaceSpec(db);
    const exactStop = requiresExactWorkspaceStop(workspace);
    const adapter = owners.provider.adapter();
    const fenceAndStop = exactStop ? adapter.fenceAndStop : undefined;
    if (workspace?.spec.repositoryPolicy === 'isolated-read-only' && fenceAndStop === undefined) {
      throw new Error('An isolated repository allocation requires a provider stop fence');
    }
    providerFenced = fenceAndStop !== undefined;
    const launching =
      (exactStop && owners.launch.busy()) ||
      (allocationId !== null && factoryProviderCallUnsettled(storage.kv, allocationId));
    const result = await withTimeout(
      fenceAndStop
        ? fenceAndStop(state.providerRef, intent)
        : verified
          ? (retained?.stopVerified?.(verifiedDisk.providerRef) ??
            Promise.resolve('retryable' as const))
          : adapter.stop(state.providerRef, intent),
      platform.timers().providerStopAttemptMs,
      'Sandbox stop timed out'
    );
    // A launch already in flight can reach the provider after a terminal stop reply.
    confirmed = result === 'terminal' && (providerFenced || !launching);
  } catch (error) {
    confirmed = false;
    failure = {
      errorName: error instanceof Error ? sanitizeDiagnosticToken(error.name) : 'unknown',
      cause: error instanceof Error ? sanitizeDiagnosticToken(error.message) : 'unknown',
    };
  }
  logControlDiagnostic('stop_origin', {
    origin: 'ladder',
    allocationName: owners.provider.allocationName(),
    allocationId: state.allocationId,
    stopAttempt,
    confirmed,
    ...failure,
  });
  await platform.enqueue(async () => {
    if (verifiedStopEpoch !== undefined && (await owners.stop.read()).epoch !== verifiedStopEpoch)
      return;
    await platform.dispatch({
      type: 'stop-result',
      at: Date.now(),
      allocationId: state.allocationId,
      stopAttempt,
      confirmed,
      ...(providerFenced && { providerFenced: true }),
    });
  });
}

/**
 * Renews the provider lease of a connected allocation outside a v1 workspace, whose lease the
 * workspace lease renews. A failed renewal is logged; the next lease effect tries again.
 */
export async function renewProviderLease(
  platform: Platform,
  owners: ProviderLeaseOwners,
  allocationId: string | null,
  ref: string
): Promise<void> {
  const current = await owners.allocation.read();
  if (current.kind !== 'connected' || current.allocationId !== allocationId) return;
  const provider = owners.provider.adapter();
  const leaseMs = platform.timers().providerLeaseMs;
  // The connected wrapper proves the sandbox alive. A provider that cannot
  // apply the renewal on this object instance reports it instead of failing;
  // providers without that path renew strictly.
  const renewal = provider.renewConnectedLease
    ? provider.renewConnectedLease(ref, leaseMs)
    : provider.ensureLeaseAtLeast(ref, leaseMs);
  await withTimeout(
    renewal,
    platform.timers().providerStopAttemptMs,
    'Sandbox lease renewal timed out'
  ).catch(error => {
    logControlDiagnostic(
      'lease_renewal_failed',
      {
        allocationName: owners.provider.allocationName(),
        allocationId,
        errorName: error instanceof Error ? sanitizeDiagnosticToken(error.name) : 'unknown',
        cause: error instanceof Error ? sanitizeDiagnosticToken(error.message) : 'unknown',
      },
      'warn'
    );
  });
}
