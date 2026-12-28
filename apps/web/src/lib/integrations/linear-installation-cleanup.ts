import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Lock, StateAdapter } from 'chat';

export type LinearCleanupContext = {
  signal: AbortSignal;
  deadlineMs: number;
};

const LINEAR_CLEANUP_LEASE_KEY_PREFIX = 'linear-installation-cleanup:';
const LINEAR_CLEANUP_LEASE_TTL_MS = 30_000;
const LINEAR_CLEANUP_LEASE_RENEW_INTERVAL_MS = 10_000;
const LINEAR_CLEANUP_PROBE_TTL_MS = 1_000;

type InMemoryCleanupMarker = {
  token: string;
  expiresAt: number;
};

const inMemoryCleanupMarkers = new Map<string, InMemoryCleanupMarker>();

function linearCleanupLeaseKey(organizationId: string): string {
  return `${LINEAR_CLEANUP_LEASE_KEY_PREFIX}${organizationId}`;
}

function activeInMemoryCleanupMarker(organizationId: string): InMemoryCleanupMarker | null {
  const marker = inMemoryCleanupMarkers.get(organizationId);
  if (!marker) return null;
  if (Date.now() >= marker.expiresAt) {
    inMemoryCleanupMarkers.delete(organizationId);
    return null;
  }
  return marker;
}

function rememberInMemoryCleanupMarker(
  organizationId: string,
  token: string
): InMemoryCleanupMarker {
  const marker = {
    token,
    expiresAt: Date.now() + LINEAR_CLEANUP_LEASE_TTL_MS,
  };
  inMemoryCleanupMarkers.set(organizationId, marker);
  return marker;
}

function forgetInMemoryCleanupMarker(organizationId: string, marker: InMemoryCleanupMarker): void {
  if (inMemoryCleanupMarkers.get(organizationId) === marker) {
    inMemoryCleanupMarkers.delete(organizationId);
  }
}

type CleanupLease = {
  stop(): Promise<void>;
};

async function beginLinearInstallationCleanup(
  state: StateAdapter | undefined,
  organizationId: string
): Promise<CleanupLease> {
  if (!state) {
    const marker = rememberInMemoryCleanupMarker(organizationId, randomUUID());
    const interval = setInterval(() => {
      if (inMemoryCleanupMarkers.get(organizationId) === marker) {
        marker.expiresAt = Date.now() + LINEAR_CLEANUP_LEASE_TTL_MS;
      }
    }, LINEAR_CLEANUP_LEASE_RENEW_INTERVAL_MS);
    interval.unref?.();
    return {
      stop: async () => {
        clearInterval(interval);
        forgetInMemoryCleanupMarker(organizationId, marker);
      },
    };
  }

  const leaseKey = linearCleanupLeaseKey(organizationId);
  const lock = await state.acquireLock(leaseKey, LINEAR_CLEANUP_LEASE_TTL_MS);
  if (!lock) {
    throw new Error('Linear workspace cleanup is already in progress');
  }

  const holder: { lock: Lock | null } = { lock };
  const marker = rememberInMemoryCleanupMarker(organizationId, lock.token);
  let stopped = false;
  let renewal: Promise<void> | null = null;

  const renewOnce = async () => {
    const current = holder.lock;
    if (stopped || !current) return;
    try {
      const extended = await state.extendLock(current, LINEAR_CLEANUP_LEASE_TTL_MS);
      if (stopped) return;
      if (extended) {
        marker.expiresAt = Date.now() + LINEAR_CLEANUP_LEASE_TTL_MS;
        return;
      }
      // The lease expired while the deletion was still in flight. Reacquire it so
      // a reconnect cannot start writing a replacement until this cleanup settles.
      const replacement = await state.acquireLock(leaseKey, LINEAR_CLEANUP_LEASE_TTL_MS);
      if (!replacement) return;
      if (stopped) {
        await state.releaseLock(replacement);
        return;
      }
      holder.lock = replacement;
      marker.token = replacement.token;
      marker.expiresAt = Date.now() + LINEAR_CLEANUP_LEASE_TTL_MS;
    } catch {
      // The store is unreachable. Keep retrying on the next interval; reconnect
      // checks also fail closed while the store cannot confirm the lease.
    }
  };

  const interval = setInterval(() => {
    if (stopped || renewal) return;
    renewal = renewOnce().finally(() => {
      renewal = null;
    });
  }, LINEAR_CLEANUP_LEASE_RENEW_INTERVAL_MS);
  interval.unref?.();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(interval);
      if (renewal) await renewal;
      forgetInMemoryCleanupMarker(organizationId, marker);
      const lease = holder.lock;
      holder.lock = null;
      if (lease) await state.releaseLock(lease);
    },
  };
}

export async function isLinearInstallationCleanupPending(
  state: StateAdapter | undefined,
  organizationId: string
): Promise<boolean> {
  if (activeInMemoryCleanupMarker(organizationId)) return true;
  if (!state) return false;

  // Probe the shared lease atomically: acquiring it means no cleanup holds the
  // workspace; a null result means an in-flight deletion still owns it. Store
  // failures propagate so reconnects fail closed rather than racing cleanup.
  const probe = await state.acquireLock(
    linearCleanupLeaseKey(organizationId),
    LINEAR_CLEANUP_PROBE_TTL_MS
  );
  if (!probe) return true;
  await state.releaseLock(probe);
  return false;
}

export type LinearInstallationCleanupAdapter = {
  deleteInstallation(organizationId: string): Promise<void>;
};

/**
 * Remove one workspace's Chat SDK installation while keeping workspace
 * reconnection ordered against an in-flight removal. A renewable shared lease
 * stays owned until the adapter deletion settles, including after a timeout
 * releases the database lock; a reconnect probes the lease before writing a
 * replacement installation.
 */
export async function deleteLinearAdapterInstallation(
  organizationId: string,
  adapter: LinearInstallationCleanupAdapter,
  options: { state?: StateAdapter; context?: LinearCleanupContext } = {}
): Promise<void> {
  if (options.context?.signal.aborted) return;
  const lease = await beginLinearInstallationCleanup(options.state, organizationId);
  if (options.context?.signal.aborted) {
    await lease.stop();
    return;
  }
  try {
    await adapter.deleteInstallation(organizationId);
  } finally {
    await lease.stop();
  }
}
