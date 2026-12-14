import type { StoredProviderPin } from '../../../src/control-plane/sandbox/provider-adapters.js';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { ProviderAdapter } from '../../../src/sandbox-control/provider.js';

/*
 * The Sandbox DO's test seams. This file imports nothing from the test runtime, so the QA fixture
 * Worker, which runs under `wrangler dev`, can use it as well as the tests.
 */

/**
 * Makes the DO use a fake provider from now on: `forPin` builds the adapter of every pin it builds
 * later; pass it when each pin needs its own adapter. A pinned sandbox's adapter is replaced with
 * `adapter`. An unpinned sandbox serves a default adapter it builds once and keeps: it is built here
 * through `forPin` (so it is `adapter` only when `forPin` is not given) when nothing has asked for
 * it yet, as when the QA fixture installs before init. Throws, and installs nothing, when it was
 * already built, since it would keep serving the real one; install before the sandbox first serves.
 */
export function installFakeProvider(
  instance: SandboxControlV2,
  adapter: ProviderAdapter,
  forPin: (pin: StoredProviderPin) => ProviderAdapter = () => adapter
): void {
  const provider = instance['owners'].provider;
  const pin = provider.pin();
  if (pin !== null) {
    instance.providerFor = forPin;
    provider.use(pin, adapter);
    return;
  }
  const previous = instance.providerFor;
  let built = false;
  instance.providerFor = next => {
    // Counts only a build that returned: a throwing `forPin` installs nothing either.
    const fake = forPin(next);
    built = true;
    return fake;
  };
  try {
    provider.adapter();
  } finally {
    // A refused install leaves the real factory, so no later pin is built from the fake.
    instance.providerFor = built ? forPin : previous;
  }
  if (!built) {
    throw new Error('installFakeProvider: this unpinned sandbox already built its real adapter');
  }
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
