/* eslint-disable max-lines -- single extension analytics client; splitting would scatter the consent gate, identity lifecycle, and typed event contract */
import type { AnalyticsEventMap } from '@kilocode/app-shared/analytics';
import {
  CONVERSATION_CREATED_EVENT,
  EXTENSION_ACTIVE_EVENT,
  EXTENSION_SIGNED_IN_EVENT,
  EXTENSION_SIGNED_OUT_EVENT,
  MESSAGE_SENT_EVENT,
} from '@kilocode/app-shared/analytics';
import type { PostHog } from 'posthog-js/dist/module.no-external';
import { z } from 'zod';

import { initPostHogClient, loadPostHogClientFactory, readApiKey } from './analytics-client';
import { emailMarker, toLocalDay } from './analytics-day-marker';
import {
  getFirefoxUsageDataGranted,
  isDevBuild,
  isFirefoxBuild,
  readExtensionVersion,
} from './analytics-environment';

export {
  CONVERSATION_CREATED_EVENT,
  EXTENSION_ACTIVE_EVENT,
  EXTENSION_SIGNED_IN_EVENT,
  EXTENSION_SIGNED_OUT_EVENT,
  MESSAGE_SENT_EVENT,
};

export type ExtensionSignInSource = AnalyticsEventMap[typeof EXTENSION_SIGNED_IN_EVENT]['source'];
export type ExtensionSignOutReason = AnalyticsEventMap[typeof EXTENSION_SIGNED_OUT_EVENT]['reason'];

export const ANALYTICS_OPT_OUT_STORAGE_KEY = 'sync:analyticsOptOut';
export const ANALYTICS_LAST_ACTIVE_DAY_STORAGE_KEY = 'local:analyticsLastActiveDay';

/** Super property that separates extension traffic from web/CLI/mobile in PostHog. */
export const ANALYTICS_SURFACE = 'browser_extension';

/** Firefox gates usage data on a built-in permission; re-exported for the settings UI. */
export { getFirefoxUsageDataGranted };

type MaybePromise<Value> = Promise<Value> | Value;

export interface AnalyticsStorageArea {
  getItem(key: string): MaybePromise<unknown>;
  setItem(key: string, value: unknown): MaybePromise<void>;
}

interface AnalyticsGateInput {
  readonly firefoxUsageDataGranted: boolean;
  readonly hasApiKey: boolean;
  readonly hasEmail: boolean;
  readonly isDev: boolean;
  readonly optedOut: boolean;
}

interface CaptureEventOptions {
  readonly sendInstantly?: boolean;
}

interface ResetAnalyticsUserOptions {
  readonly reason: ExtensionSignOutReason;
}

interface ActiveAnalyticsIdentity {
  readonly client: PostHog;
  readonly email: string;
}

interface PendingAnalyticsInit {
  readonly epoch: number;
  readonly done: Promise<void>;
}

// eslint-disable-next-line unicorn/no-useless-undefined -- explicit unset sentinel
let activeIdentity: ActiveAnalyticsIdentity | undefined = undefined;
// eslint-disable-next-line unicorn/no-useless-undefined -- explicit unset sentinel
let pendingInit: PendingAnalyticsInit | undefined = undefined;
let lifecycleEpoch = 0;

interface AnalyticsSurfaceContext {
  readonly browser: 'chrome' | 'firefox';
  readonly extensionVersion: string | undefined;
}

const publishIdentity = (
  client: PostHog,
  email: string,
  context: AnalyticsSurfaceContext
): void => {
  const superProperties = {
    browser: context.browser,
    platform: 'extension',
    surface: ANALYTICS_SURFACE,
  };

  client.register(
    context.extensionVersion === undefined
      ? superProperties
      : { ...superProperties, extension_version: context.extensionVersion }
  );
  client.identify(email, { email });
  activeIdentity = { client, email };
};

type PostHogClientFactory = Awaited<ReturnType<typeof loadPostHogClientFactory>>;

const loadPostHogClientFactorySafely = async (): Promise<PostHogClientFactory | undefined> => {
  try {
    return await loadPostHogClientFactory();
  } catch (error) {
    console.warn('PostHog analytics unavailable: failed to load client.', error);
    return undefined;
  }
};

const initPostHogClientSafely = (
  PostHogClient: PostHogClientFactory,
  apiKey: string
): PostHog | undefined => {
  try {
    return initPostHogClient(PostHogClient, apiKey);
  } catch (error) {
    console.warn('PostHog analytics unavailable: failed to initialize client.', error);
    return undefined;
  }
};

export const shouldStartAnalytics = ({
  firefoxUsageDataGranted,
  hasApiKey,
  hasEmail,
  isDev,
  optedOut,
}: AnalyticsGateInput): boolean =>
  !isDev && hasApiKey && hasEmail && !optedOut && firefoxUsageDataGranted;

export const loadAnalyticsOptOut = async (storageArea: AnalyticsStorageArea): Promise<boolean> => {
  const value = await storageArea.getItem(ANALYTICS_OPT_OUT_STORAGE_KEY);
  return value === true;
};

const runInitAnalytics = async (
  storageArea: AnalyticsStorageArea,
  email: string,
  epochAtStart: number
): Promise<boolean> => {
  if (activeIdentity !== undefined) {
    if (activeIdentity.email === email) {
      return true;
    }

    // Re-identify without constructing a second client.
    activeIdentity.client.identify(email, { email });
    activeIdentity = { client: activeIdentity.client, email };
    return true;
  }

  const apiKey = readApiKey();
  if (apiKey === undefined) {
    console.info('PostHog analytics disabled: VITE_POSTHOG_API_KEY is not set.');
    return false;
  }

  const hasEmail = email.trim().length > 0;
  const isDev = isDevBuild();
  if (!hasEmail || isDev) {
    return false;
  }

  const [optedOut, firefoxUsageDataGranted, extensionVersion] = await Promise.all([
    loadAnalyticsOptOut(storageArea),
    getFirefoxUsageDataGranted(),
    readExtensionVersion(),
  ]);

  if (lifecycleEpoch !== epochAtStart) {
    return false;
  }

  const canStart = shouldStartAnalytics({
    firefoxUsageDataGranted,
    hasApiKey: true,
    hasEmail,
    isDev,
    optedOut,
  });

  if (!canStart) {
    return false;
  }

  const PostHogClient = await loadPostHogClientFactorySafely();
  if (PostHogClient === undefined || lifecycleEpoch !== epochAtStart) {
    return false;
  }

  const client = initPostHogClientSafely(PostHogClient, apiKey);
  if (client === undefined) {
    return false;
  }

  publishIdentity(client, email, {
    browser: isFirefoxBuild() ? 'firefox' : 'chrome',
    extensionVersion,
  });
  return true;
};

export const initAnalytics = (
  storageArea: AnalyticsStorageArea,
  email: string
): Promise<boolean> => {
  const epochAtStart = ++lifecycleEpoch;
  const done = Promise.withResolvers<void>();
  const pending: PendingAnalyticsInit = { done: done.promise, epoch: epochAtStart };
  pendingInit = pending;

  return runInitAnalytics(storageArea, email, epochAtStart).finally(() => {
    if (pendingInit === pending) {
      pendingInit = undefined;
    }
    done.resolve();
  });
};

export const captureEvent = <EventName extends keyof AnalyticsEventMap>(
  name: EventName,
  properties?: AnalyticsEventMap[EventName],
  options?: CaptureEventOptions
): void => {
  if (activeIdentity === undefined) {
    return;
  }

  if (options?.sendInstantly === true) {
    activeIdentity.client.capture(name, properties, { send_instantly: true });
    return;
  }

  activeIdentity.client.capture(name, properties);
};

// eslint-disable-next-line unicorn/no-useless-undefined -- explicit unset sentinel
let activeCaptureInFlight: Promise<boolean> | undefined = undefined;

const storedDaySchema = z.string();

const readStoredDay = async (storageArea: AnalyticsStorageArea): Promise<string | undefined> => {
  try {
    const stored = await storageArea.getItem(ANALYTICS_LAST_ACTIVE_DAY_STORAGE_KEY);
    const parsed = storedDaySchema.safeParse(stored);
    // An unreadable or foreign value just means "send".
    return parsed.success ? parsed.data : undefined;
  } catch {
    // Analytics must never break the panel; an unreadable day just means "send".
    return undefined;
  }
};

const writeStoredDay = async (storageArea: AnalyticsStorageArea, value: string): Promise<void> => {
  try {
    await storageArea.setItem(ANALYTICS_LAST_ACTIVE_DAY_STORAGE_KEY, value);
  } catch {
    // Quota or a detached storage context: the heartbeat still counts.
  }
};

/**
 * Captures `extension_active` at most once per signed-in user per local day.
 *
 * The day (with a per-user marker) is persisted BEFORE the capture so a crash
 * mid-flush cannot produce a second heartbeat for the same day; the trade-off (a
 * dropped heartbeat if the browser dies at that instant) is the correct one for
 * an at-most-once counter. Resolves `false` without writing when analytics is not
 * active, so a signed-out or opted-out open never burns the day.
 */
export const captureDailyActive = async (
  storageArea: AnalyticsStorageArea,
  now: Date = new Date()
): Promise<boolean> => {
  const identity = activeIdentity;

  if (identity === undefined) {
    return false;
  }

  if (activeCaptureInFlight !== undefined) {
    return activeCaptureInFlight;
  }

  const run = (async (): Promise<boolean> => {
    const expected = `${toLocalDay(now)}:${emailMarker(identity.email)}`;
    const previous = await readStoredDay(storageArea);

    if (previous === expected) {
      return false;
    }

    // A sign-out or opt-out can land while the read above is in flight.
    if (activeIdentity === undefined) {
      return false;
    }

    await writeStoredDay(storageArea, expected);
    captureEvent(EXTENSION_ACTIVE_EVENT, {}, { sendInstantly: true });
    return true;
  })();

  activeCaptureInFlight = run;

  try {
    return await run;
  } finally {
    activeCaptureInFlight = undefined;
  }
};

export const resetAnalyticsUser = async ({ reason }: ResetAnalyticsUserOptions): Promise<void> => {
  lifecycleEpoch += 1;
  const epochAtStart = lifecycleEpoch;
  const current = activeIdentity;
  activeIdentity = undefined;

  if (current !== undefined) {
    current.client.capture(EXTENSION_SIGNED_OUT_EVENT, { reason }, { send_instantly: true });
    current.client.reset();
    return;
  }

  const apiKey = readApiKey();
  if (apiKey === undefined) {
    return;
  }

  const PostHogClient = await loadPostHogClientFactorySafely();
  if (PostHogClient === undefined) {
    return;
  }

  // Only a newer sign-in that actually publishes an identity may suppress the scrub.
  // A newer lifecycle call that is gated off must still clear stale state.
  if (lifecycleEpoch !== epochAtStart) {
    const newer = pendingInit;
    if (newer !== undefined && newer.epoch > epochAtStart && newer.epoch === lifecycleEpoch) {
      await newer.done;
    }
  }

  if (activeIdentity !== undefined) {
    return;
  }

  // Scrub stale ph_<token>_* localStorage identity from a prior session.
  const ephemeral = initPostHogClientSafely(PostHogClient, apiKey);
  ephemeral?.reset();
};

export const setAnalyticsOptOut = async (
  storageArea: AnalyticsStorageArea,
  optedOut: boolean,
  identity?: { readonly email: string }
): Promise<void> => {
  lifecycleEpoch += 1;
  await storageArea.setItem(ANALYTICS_OPT_OUT_STORAGE_KEY, optedOut);

  if (optedOut) {
    const current = activeIdentity;
    activeIdentity = undefined;
    current?.client.reset();
    return;
  }

  if (identity !== undefined) {
    await initAnalytics(storageArea, identity.email);
  }
};
