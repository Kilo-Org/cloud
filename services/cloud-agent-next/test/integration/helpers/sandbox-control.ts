import { drizzle } from 'drizzle-orm/durable-sqlite';
import type { AllocationState } from '../../../src/control-plane/sandbox/allocation.js';
import { upsertAllocationState } from '../../../src/control-plane/sandbox/allocation-store.js';
import type { StoredProviderPin } from '../../../src/control-plane/sandbox/provider-adapters.js';
import { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { ProviderAdapter } from '../../../src/sandbox-control/provider.js';

/*
 * What a test knows about the inside of the Sandbox DO lives in this file, so moving code out of
 * the DO changes this file and no test body.
 */

/**
 * Makes the DO use `adapter` from now on. The constructor already built the default pin's adapter,
 * so it is replaced as well as the factory. Pass `forPin` when each pin needs its own adapter.
 */
export function installFakeProvider(
  instance: SandboxControlV2,
  adapter: ProviderAdapter,
  forPin: (pin: StoredProviderPin) => ProviderAdapter = () => adapter
): void {
  instance.providerFor = forPin;
  (instance as unknown as { provider: ProviderAdapter }).provider = adapter;
}

/** Shortens timers for this instance; later calls add to earlier ones. */
export function setTimers(
  instance: SandboxControlV2,
  overrides: NonNullable<SandboxControlV2['timerOverrides']>
): void {
  instance.timerOverrides = { ...instance.timerOverrides, ...overrides };
}

/** Answers the v1 compute admission check with `admit` instead of billing. */
export function setComputeAdmission(
  instance: SandboxControlV2,
  admit: () => ReturnType<SandboxControlV2['computeAdmissionFor']>
): void {
  instance.computeAdmissionFor = admit;
}

/** The DO's SQLite tables, which are a contract with stored objects, read the way the DO reads them. */
export function sandboxDb(state: DurableObjectState) {
  return drizzle(state.storage, { logger: false });
}

/** Writes the allocation row, to reach a state no RPC produces. */
export function seedAllocation(state: DurableObjectState, allocation: AllocationState): void {
  upsertAllocationState(sandboxDb(state), allocation);
}

/**
 * A second instance over the same storage, as after an eviction: its constructor runs the storage
 * start-up again. `reinstall` sets its seams before that start-up reaches the provider.
 */
export async function restart(
  instance: SandboxControlV2,
  state: DurableObjectState,
  reinstall: (fresh: SandboxControlV2) => void
): Promise<SandboxControlV2> {
  const fresh = new SandboxControlV2(state, instance['env']);
  reinstall(fresh);
  await fresh.getAllocationState();
  return fresh;
}
