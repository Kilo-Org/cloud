/**
 * The active Live Activity's push-token observation, split out of
 * `delivery-registration.ts` so each module stays inside the line budget.
 *
 * One observed card per process: the Live Activity the sink registered. The
 * state holder lives in the caller, so this module owns no module-level state
 * and a test can inspect the exact card a call bound.
 */

import { type EventSubscription } from 'expo';

import { type GlanceableActivity } from './sink-registry';
import {
  GLANCEABLE_ACTIVITY_TOKEN_KIND,
  type Registration,
  type RegistrationOutcome,
} from './delivery-registration-types';

const RESOLVED = Promise.resolve();

/** First retry delay after a failed read or registration. */
export const ACTIVITY_RETRY_BASE_DELAY_MS = 1_000;
/** Upper bound on the exponential retry delay. */
export const ACTIVITY_RETRY_MAX_DELAY_MS = 30_000;

type RegisterActivityToken = (
  registration: Registration,
  token: string
) => Promise<RegistrationOutcome>;

/**
 * One observed Live Activity: its registration, the card it belongs to, and the
 * listener that feeds it. All three are created together or not at all, so a card
 * is either observed or unobserved — never recorded without its listener.
 */
type ActivityBinding = {
  readonly registration: Registration;
  readonly instance: GlanceableActivity;
  readonly subscription: EventSubscription;
  retryAttempt: number;
  retryAt: number;
  cleanupBlockedToken: string | null;
  readInFlight: Promise<void> | null;
  registrationInFlight: Promise<void> | null;
};

export type ActivityObservation = {
  /** The shared set every observed card's token is recorded in. */
  readonly tokens: Set<string>;
  /** Non-null only while the card, its registration and its listener are all live. */
  binding: ActivityBinding | null;
};

/** The empty state one process starts from, over the caller's token set. */
export function emptyActivityObservation(tokens: Set<string>): ActivityObservation {
  return { tokens, binding: null };
}

/** Drop the observed card without touching its tokens; the caller keeps those. */
export function detachActivity(observation: ActivityObservation): void {
  observation.binding?.subscription.remove();
  observation.binding = null;
}

function retryDelay(attempt: number): number {
  return Math.min(
    ACTIVITY_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1),
    ACTIVITY_RETRY_MAX_DELAY_MS
  );
}

function recordRetryFailure(binding: ActivityBinding): void {
  binding.retryAttempt += 1;
  binding.retryAt = Date.now() + retryDelay(binding.retryAttempt);
}

function resetRetry(binding: ActivityBinding): void {
  binding.retryAttempt = 0;
  binding.retryAt = 0;
  binding.cleanupBlockedToken = null;
}

async function drainRegistration(
  observation: ActivityObservation,
  binding: ActivityBinding,
  registerToken: RegisterActivityToken
): Promise<void> {
  if (observation.binding !== binding) {
    return;
  }
  const token = binding.registration.token;
  if (token === null) {
    return;
  }
  if (binding.registration.registeredToken === token) {
    resetRetry(binding);
    return;
  }
  if (Date.now() < binding.retryAt) {
    return;
  }
  let outcome: RegistrationOutcome = 'transient-failure';
  try {
    outcome = await registerToken(binding.registration, token);
  } catch {
    outcome = 'transient-failure';
  }
  if (observation.binding !== binding) {
    return;
  }
  // A token event during the attempt wins; drain the latest token next.
  if (binding.registration.token !== token) {
    await drainRegistration(observation, binding, registerToken);
    return;
  }
  if (outcome === 'success') {
    binding.registration.registeredToken = token;
    resetRetry(binding);
    return;
  }
  if (outcome === 'cleanup-blocked') {
    recordRetryFailure(binding);
    binding.cleanupBlockedToken = token;
    return;
  }
  if (outcome === 'transient-failure') {
    binding.cleanupBlockedToken = null;
    recordRetryFailure(binding);
  }
}

async function releaseRegistrationAttempt(
  binding: ActivityBinding,
  attempt: Promise<void>
): Promise<void> {
  try {
    await attempt;
  } finally {
    if (binding.registrationInFlight === attempt) {
      binding.registrationInFlight = null;
    }
  }
}

async function releaseReadAttempt(binding: ActivityBinding, attempt: Promise<void>): Promise<void> {
  try {
    await attempt;
  } finally {
    if (binding.readInFlight === attempt) {
      binding.readInFlight = null;
    }
  }
}

function requestRegistration(
  observation: ActivityObservation,
  binding: ActivityBinding,
  registerToken: RegisterActivityToken
): Promise<void> {
  if (observation.binding !== binding || binding.registration.token === null) {
    return RESOLVED;
  }
  if (binding.registrationInFlight !== null) {
    return binding.registrationInFlight;
  }
  if (Date.now() < binding.retryAt) {
    return RESOLVED;
  }
  const running = drainRegistration(observation, binding, registerToken);
  binding.registrationInFlight = running;
  void releaseRegistrationAttempt(binding, running);
  return running;
}

async function readActivityToken(
  observation: ActivityObservation,
  binding: ActivityBinding,
  registerToken: RegisterActivityToken
): Promise<void> {
  try {
    const token = await binding.instance.getPushToken();
    if (observation.binding !== binding || binding.registration.token !== null) {
      return;
    }
    if (token === null) {
      recordRetryFailure(binding);
      return;
    }
    resetRetry(binding);
    binding.registration.token = token;
    await requestRegistration(observation, binding, registerToken);
  } catch {
    if (observation.binding === binding && binding.registration.token === null) {
      recordRetryFailure(binding);
    }
  }
}

/**
 * Register the card's token, reading it from the card when no token event arrived yet.
 * Overlapping reads and registration attempts coalesce, and failures back off.
 */
function syncActivityToken(
  observation: ActivityObservation,
  binding: ActivityBinding,
  registerToken: RegisterActivityToken
): Promise<void> {
  if (observation.binding !== binding) {
    return RESOLVED;
  }
  if (binding.registration.token !== null) {
    return requestRegistration(observation, binding, registerToken);
  }
  if (binding.readInFlight !== null) {
    return binding.readInFlight;
  }
  if (Date.now() < binding.retryAt) {
    return RESOLVED;
  }
  const readPromise = readActivityToken(observation, binding, registerToken);
  binding.readInFlight = readPromise;
  void releaseReadAttempt(binding, readPromise);
  return readPromise;
}

function handleTokenEvent(params: {
  observation: ActivityObservation;
  binding: ActivityBinding;
  pushToken: string;
  registerToken: RegisterActivityToken;
}): void {
  const { observation, binding, pushToken, registerToken } = params;
  if (observation.binding !== binding || !pushToken) {
    return;
  }
  const previous = binding.registration.token;
  binding.registration.token = pushToken;
  if (previous !== pushToken || binding.cleanupBlockedToken === pushToken) {
    resetRetry(binding);
  }
  void requestRegistration(observation, binding, registerToken);
}

/**
 * Observe one Live Activity's update token. A repeated call for the card
 * already observed only syncs its token; a different card supersedes the old
 * one, whose token the caller retires through `onSuperseded`.
 */
export function observeActivity(params: {
  observation: ActivityObservation;
  target: Registration;
  instance: GlanceableActivity;
  /** Retire the superseded card's token; the caller owns that cleanup. */
  onSuperseded: () => void;
  registerToken: RegisterActivityToken;
}): Promise<void> {
  const { observation, target, instance, onSuperseded, registerToken } = params;
  try {
    const existing = observation.binding;
    if (existing?.instance === instance) {
      return syncActivityToken(observation, existing, registerToken);
    }
    if (existing != null) {
      onSuperseded();
      detachActivity(observation);
    }
    const registration: Registration = {
      ...target,
      kind: GLANCEABLE_ACTIVITY_TOKEN_KIND,
      token: null,
      registeredToken: null,
      tokens: observation.tokens,
    };
    // The listener is created before the binding is recorded: a throw here leaves
    // the card unobserved, so the next refresh binds it instead of trusting a
    // registration that nothing feeds.
    let binding: ActivityBinding | null = null;
    const subscription = instance.addPushTokenListener(({ pushToken }) => {
      if (binding !== null) {
        handleTokenEvent({ observation, binding, pushToken, registerToken });
      }
    });
    binding = {
      registration,
      instance,
      subscription,
      retryAttempt: 0,
      retryAt: 0,
      cleanupBlockedToken: null,
      readInFlight: null,
      registrationInFlight: null,
    };
    observation.binding = binding;
    return syncActivityToken(observation, binding, registerToken);
  } catch {
    // Unsupported or transient native reads must not discard the scope subscription.
    return RESOLVED;
  }
}

/** Read a card's push token, or null when the native read fails. */
export async function collectActivityToken(
  instance: GlanceableActivity | null,
  activityToken?: Promise<string | null>
): Promise<string | null> {
  try {
    return (await (activityToken ?? instance?.getPushToken())) ?? null;
  } catch {
    // Recorded tokens still need deletion when a native read fails.
    return null;
  }
}
