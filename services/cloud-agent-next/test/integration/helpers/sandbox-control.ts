import type { StoredProviderPin } from '../../../src/control-plane/sandbox/provider-adapters.js';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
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
