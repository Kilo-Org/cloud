import type { StoredProviderPin } from '../../../src/control-plane/sandbox/provider-adapters.js';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { ProviderAdapter } from '../../../src/sandbox-control/provider.js';

/*
 * The Sandbox DO's test seams. This file imports nothing from the test runtime, so the QA fixture
 * Worker, which runs under `wrangler dev`, can use it as well as the tests.
 */

/**
 * Makes the DO use `adapter` from now on. A pinned sandbox already serves its pin's adapter, so it
 * is replaced as well as the factory; an unpinned one builds its default adapter through `forPin`
 * when first asked. Pass `forPin` when each pin needs its own adapter.
 */
export function installFakeProvider(
  instance: SandboxControlV2,
  adapter: ProviderAdapter,
  forPin: (pin: StoredProviderPin) => ProviderAdapter = () => adapter
): void {
  instance.providerFor = forPin;
  const provider = instance['owners'].provider;
  const pin = provider.pin();
  if (pin !== null) provider.use(pin, adapter);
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
