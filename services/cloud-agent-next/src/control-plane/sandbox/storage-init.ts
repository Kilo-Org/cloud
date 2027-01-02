import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { parseSandboxBillingInput } from '../../container-usage-context.js';
import { isRecord } from '../../shared/kilo-event.js';
import {
  sandboxProviderConfigurationSchema,
  type ProviderAdapter,
  type SandboxProviderConfiguration,
} from '../../sandbox-control/provider.js';
import { agentSandboxProviderSchema, type AgentSandboxProvider } from '../../types.js';
import migrations from './drizzle/migrations';
import { initialAllocationState, reduceAllocation, type AllocationState } from './allocation.js';
import {
  readStoredRoutes,
  failStoredRoutesOnRestart,
  storedRouteRequiresRetirementWithoutGrants,
} from './routes.js';
import { readAllocationRow, rowToState, updateAllocationState } from './allocation-store.js';
import { cutoverPin, type LegacyCutover } from './provider-pin.js';
import type { Platform } from './platform.js';
import { retireScopeGrants, scopeGrantsRequireColdStartRetirement } from './scope-grants.js';
import { type SessionPeers } from './session-peers.js';
import { armSandboxAlarmOnColdStart, type SandboxAlarmOwners } from './sandbox-alarm.js';
import { type StoredProviderPin } from './provider-adapters.js';
import { hasIncompleteCredentialContainment } from '../../sandbox-control/credential-containment.js';
import { invalidateAcceptedHandlesCache } from './accepted-handles.js';
import { invalidateAwsEc2WorkspaceCache } from './aws-ec2-storage.js';
import {
  CONTROL_PLANE_STORAGE_GENERATION,
  CONTROL_PLANE_STORAGE_GENERATION_KEY,
  storageRequiresGenerationWipe,
} from '../storage-generation.js';

type StorageInitDatabase = ReturnType<typeof drizzle>;

/** The owners storage initialization restores. Each answer is read when it is used. */
export type StorageInitOwners = SandboxAlarmOwners & {
  allocation: { adopt(state: AllocationState): Promise<void> };
  provider: {
    /** Builds the adapter for `pin` without adopting it, so a failure leaves storage untouched. */
    build(pin: StoredProviderPin): ProviderAdapter;
    /** Stores `pin` and adopts it with its adapter, built from the pin when none is given. */
    bind(pin: StoredProviderPin, adapter?: ProviderAdapter): Promise<void>;
    /** Adopts the stored pin and returns it. */
    restore(): Promise<StoredProviderPin>;
  };
  sessions: Pick<SessionPeers, 'notify'>;
};

/**
 * Brings storage to the current generation before anything else reads it, and arms the alarm for
 * what the stored allocation owes. A store from an older generation is erased, keeping only its
 * billing records, and a provider ref it left running is handed to the alarm to stop.
 */
export async function initializeStorage(
  platform: Platform,
  storage: DurableObjectStorage,
  db: StorageInitDatabase,
  owners: StorageInitOwners
): Promise<void> {
  const generation = await storage.get<unknown>(CONTROL_PLANE_STORAGE_GENERATION_KEY);
  if (storageRequiresGenerationWipe(generation)) {
    const cutover = await readLegacyCutover(storage);
    const retainedBilling = new Map<string, unknown>();
    for (const prefix of ['container-usage:', 'vercel-billing:']) {
      for (const [key, value] of await storage.list({ prefix })) {
        retainedBilling.set(key, value);
      }
    }
    // Build the adapter before erasing anything. A construction failure must
    // leave the persisted IDs, provider ref and pin available for a retry.
    const pin = cutoverPin(platform.sandboxId, cutover);
    const provider = owners.provider.build(pin);
    await storage.deleteAll();
    invalidateAcceptedHandlesCache(storage);
    invalidateAwsEc2WorkspaceCache(storage);
    await storage.put(CONTROL_PLANE_STORAGE_GENERATION_KEY, CONTROL_PLANE_STORAGE_GENERATION);
    await migrate(db, migrations);
    for (const [key, value] of retainedBilling) await storage.put(key, value);
    const state: AllocationState = {
      ...initialAllocationState(),
      ...(cutover.providerRef === null
        ? {}
        : {
            kind: 'stopping' as const,
            providerRef: cutover.providerRef,
            // The backstop is the first ladder attempt: init must not run the
            // stop inline, so the alarm resumes it.
            stopAt: Date.now() + platform.timers().providerStopAttemptMs,
          }),
    };
    await owners.allocation.adopt(state);
    await owners.provider.bind(pin, provider);
    await armSandboxAlarmOnColdStart(platform, storage, db, owners, state);
    return;
  }
  await migrate(db, migrations);
  for (const key of ['session_disk_snapshot:v1', 'session_disk_allocation:v1']) {
    if (storage.kv.get(key) !== undefined) storage.kv.delete(key);
  }
  const row = await readAllocationRow(db);
  if (row === null) return;
  const pin = await owners.provider.restore();
  let state = rowToState(row);
  const routes = readStoredRoutes(db);
  const needsColdStartRetirement =
    hasIncompleteCredentialContainment(pin.containment) ||
    routes.some(storedRouteRequiresRetirementWithoutGrants) ||
    scopeGrantsRequireColdStartRetirement(db, routes);
  if (needsColdStartRetirement) {
    // Per-route snapshots do not identify which sibling's aliases the runtime installed.
    const now = Date.now();
    const stopped = reduceAllocation(
      state,
      { type: 'stop-requested', at: now, reason: 'agent_restarted' },
      platform.timers()
    ).state;
    state =
      state.kind !== 'stopping' && stopped.kind === 'stopping'
        ? { ...stopped, stopPending: true, stopAt: now }
        : stopped;
    db.transaction(tx => {
      retireScopeGrants(tx, storage.kv);
      failStoredRoutesOnRestart(tx, routes, now);
      updateAllocationState(tx, state);
    });
    for (const route of routes) {
      if (route.state === 'failed') continue;
      owners.sessions.notify(route.session_id, {
        kind: 'route',
        payload: {
          state: route.state === 'ready' ? 'lost' : 'failed',
          attemptId: route.attempt_id,
          reason: 'agent_restarted',
        },
      });
    }
  }
  await armSandboxAlarmOnColdStart(platform, storage, db, owners, state);
}

async function readLegacyCutover(storage: DurableObjectStorage): Promise<LegacyCutover> {
  const [kindRaw, configRaw, locatorRaw, allocationRaw, billingRaw] = await Promise.all([
    storage.get<unknown>('provider_kind'),
    storage.get<unknown>('provider_configuration'),
    storage.get<unknown>('provider_locator'),
    storage.get<unknown>('sandbox_allocation_state'),
    storage.get<unknown>('billing_input'),
  ]);
  // A fresh DO has no legacy state and starts on the current native runtime.
  // Any legacy storage keeps its historical default (cloudflare) so the
  // factory can refuse it instead of silently migrating the allocation.
  const hasLegacyStorage = [kindRaw, configRaw, locatorRaw, allocationRaw, billingRaw].some(
    value => value !== undefined
  );
  let provider: AgentSandboxProvider = hasLegacyStorage ? 'cloudflare' : 'cloudflare-containers';
  let configuration: SandboxProviderConfiguration | null = null;
  const parsedConfiguration = sandboxProviderConfigurationSchema.safeParse(configRaw);
  if (parsedConfiguration.success) {
    provider = parsedConfiguration.data.provider;
    configuration = parsedConfiguration.data;
  } else if (typeof kindRaw === 'string') {
    const kind = agentSandboxProviderSchema.safeParse(kindRaw);
    if (kind.success) provider = kind.data;
  }
  let providerRef: string | null = null;
  let allocationName: string | null = null;
  if (isRecord(allocationRaw)) {
    const state = allocationRaw.state;
    const target = isRecord(state) ? state.target : undefined;
    if (isRecord(target)) {
      if (typeof target.providerRef === 'string') providerRef = target.providerRef;
      if (typeof target.allocationName === 'string') allocationName = target.allocationName;
    }
  }
  return {
    provider,
    providerRef,
    allocationName,
    configuration,
    billing: (() => {
      if (billingRaw === undefined) return null;
      try {
        return parseSandboxBillingInput(billingRaw);
      } catch {
        return null;
      }
    })(),
  };
}
