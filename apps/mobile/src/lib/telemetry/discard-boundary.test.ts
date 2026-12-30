/* oxlint-disable @typescript-eslint/no-unsafe-call @typescript-eslint/no-unsafe-member-access */
// oxlint-disable max-lines — gate teardown proof adds one mounted-hook test alongside existing module-level tests
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AnalyticsConsentGateModule from '@/lib/hooks/use-analytics-consent-gate';

// The helper's vi.hoisted object merges into file scope (device and appsFlyer
// stay file-local). This suite has no controller mock: it needs the real
// controller, so no controller double is attached.
import {
  posthogMockConstructor,
  postHogPersistedProperty,
  posthogTestDouble,
} from '../analytics/posthog-test-double';

const device = { deviceType: null as number | null };

const appsFlyer = {
  init: vi.fn().mockResolvedValue(undefined),
  registerSessionReadyListener: vi.fn(),
  isSessionReady: vi.fn().mockResolvedValue(false),
  start: vi.fn().mockResolvedValue(undefined),
  logEvent: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  setConsentData: vi.fn().mockResolvedValue(undefined),
  create: vi.fn(),
  startObservingTransactions: vi.fn(),
  stopObservingTransactions: vi.fn(),
};

// File-local doubles join the shared double in one merge, so every
// `hoisted.<name>.*` reference keeps working and the shared double stays
// unmodified.
const hoisted = { ...posthogTestDouble, device, appsFlyer };

vi.mock('posthog-react-native', () => ({
  default: posthogMockConstructor,
  PostHogPersistedProperty: postHogPersistedProperty,
}));

vi.mock('expo-application', () => ({
  nativeApplicationVersion: '1.2.3',
  nativeBuildVersion: '45',
}));

vi.mock('expo-device', () => ({
  DeviceType: { UNKNOWN: 0, PHONE: 1, TABLET: 2, DESKTOP: 3, TV: 4 },
  get deviceType() {
    return hoisted.device.deviceType;
  },
}));

vi.mock('@/lib/config', () => ({
  APPSFLYER_DEV_KEY: 'dev-key',
  APPSFLYER_APP_ID: 'app-id',
  POSTHOG_API_KEY: 'test-key',
}));

vi.mock('@/lib/telemetry/posthog-storage', () => ({
  sealPostHogStorage: hoisted.storage.sealPostHogStorage,
  unsealPostHogStorage: hoisted.storage.unsealPostHogStorage,
  purgePostHogPersistence: hoisted.storage.purgePostHogPersistence,
  posthogCustomStorage: hoisted.storage.posthogCustomStorage,
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));

vi.mock('react-native-appsflyer', () => ({
  default: {
    init: hoisted.appsFlyer.init,
    registerSessionReadyListener: hoisted.appsFlyer.registerSessionReadyListener,
    isSessionReady: hoisted.appsFlyer.isSessionReady,
    start: hoisted.appsFlyer.start,
    logEvent: hoisted.appsFlyer.logEvent,
    stop: hoisted.appsFlyer.stop,
    setConsentData: hoisted.appsFlyer.setConsentData,
  },
  AppsFlyerPurchaseConnector: {
    create: hoisted.appsFlyer.create,
    startObservingTransactions: hoisted.appsFlyer.startObservingTransactions,
    stopObservingTransactions: hoisted.appsFlyer.stopObservingTransactions,
  },
  StoreKitVersion: { SK1: 'SK1', SK2: 'SK2' },
}));

vi.mock('expo-tracking-transparency', () => ({
  getTrackingPermissionsAsync: vi.fn().mockResolvedValue({ status: 'granted' }),
  PermissionStatus: { UNDETERMINED: 'undetermined' },
}));

vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));

vi.stubGlobal('__DEV__', false);

/** Gate inputs for a session, user id, and consent read that have all loaded. */
const SETTLED = { authLoading: false, userIdLoading: false, consentCheckFailed: false };

// oxlint-disable-next-line require-await -- async required by promise-function-async
async function loadPostHogModule() {
  vi.resetModules();
  return import('@/lib/analytics/posthog');
}

/** Load posthog, the gate hook, and the controller from a single
 *  module registry so the production hook and SDK modules share
 *  the same controller instance. */
// oxlint-disable-next-line require-await -- async required by promise-function-async
async function loadPostHogWithGate() {
  vi.resetModules();
  const posthog = await import('@/lib/analytics/posthog');
  const gate = await import('@/lib/hooks/use-analytics-consent-gate');
  const ctrl = await import('@/lib/telemetry/controller');
  return { ...posthog, ...gate, ctrl };
}

describe('buffer isolation between accounts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.appsFlyer.create.mockResolvedValue(undefined);
    hoisted.holder.options = undefined;
    hoisted.device.deviceType = 1;
  });

  it('drops account A buffered events after switch to account B', async () => {
    vi.useFakeTimers();

    const mod = await loadPostHogWithGate();
    // Import appsflyer in the same registry so controller is shared.
    const appsflyerMod = await import('../appsflyer');

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    hoisted.appsFlyer.registerSessionReadyListener.mockResolvedValue(undefined);

    const rendererA = TestRenderer.create(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: false,
        email: 'account-a@test.com',
        accountId: 'account-a',
        optionalConsent: true,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });

    // startOptionalTelemetry calls resumePostHog (110 ms timer).
    await vi.advanceTimersByTimeAsync(110);

    appsflyerMod.trackEvent('login');
    expect(hoisted.appsFlyer.logEvent).not.toHaveBeenCalled();

    rendererA.unmount();

    hoisted.appsFlyer.registerSessionReadyListener.mockImplementation(
      // oxlint-disable-next-line require-await -- async required by promise-function-async
      async (onReady: () => void) => {
        onReady();
      }
    );

    // Mount hook for account B. The hook calls setTelemetryDecision, which
    // bumps generation because accountId changed from 'account-a' to
    // 'account-b'. startOptionalTelemetry → initAppsFlyer → session-ready →
    // start(); drainPendingEvents only sends events for the current
    // generation — account A's buffered event is dropped.
    const rendererB = TestRenderer.create(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: false,
        email: 'account-b@test.com',
        accountId: 'account-b',
        optionalConsent: true,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });

    await vi.advanceTimersByTimeAsync(110);

    expect(hoisted.appsFlyer.start).toHaveBeenCalledTimes(1);

    expect(hoisted.appsFlyer.logEvent).toHaveBeenCalledTimes(0);

    rendererB.unmount();
    vi.useRealTimers();
  });
});

describe('discard closes capture', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.holder.options = undefined;
    hoisted.client.optOut.mockResolvedValue(undefined);
    hoisted.device.deviceType = 1;
  });

  it('captureEvent is a no-op after discardPostHog clears the client', async () => {
    const { initPostHog, discardPostHog, captureEvent } = await loadPostHogModule();
    const ctrl = await import('@/lib/telemetry/controller');
    ctrl.setTelemetryDecision('test', true);
    initPostHog();
    await discardPostHog();

    captureEvent('test-event');
    expect(hoisted.client.capture).not.toHaveBeenCalled();
  });

  it('captureScreen and identifyUser are no-ops after discard', async () => {
    const { initPostHog, discardPostHog, captureScreen, identifyUser } = await loadPostHogModule();
    const ctrl = await import('@/lib/telemetry/controller');
    ctrl.setTelemetryDecision('test', true);
    initPostHog();
    await discardPostHog();

    captureScreen('test-screen');
    identifyUser('test@test.com');

    expect(hoisted.client.screen).not.toHaveBeenCalled();
    expect(hoisted.client.identify).not.toHaveBeenCalled();
  });

  it('captureEvent is a no-op when allowsOptional returns false', async () => {
    const { initPostHog, captureEvent } = await loadPostHogModule();
    const ctrl = await import('@/lib/telemetry/controller');
    ctrl.setTelemetryDecision('test', false);
    // The client exists for flag evaluation; capture is what stays closed.
    initPostHog();

    captureEvent('test-event');
    expect(hoisted.client.capture).not.toHaveBeenCalled();
  });
});

describe('optional telemetry lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.holder.options = undefined;
    hoisted.device.deviceType = 1;
  });

  it('skips purge when a newer decision lands during discard', async () => {
    const mod = await loadPostHogWithGate();
    mod.ctrl.setTelemetryDecision('test', true);
    mod.initPostHog();

    // Stall optOut so the discard chain doesn't complete.
    let optOutResolve: (() => void) | undefined = undefined;
    hoisted.client.optOut.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => {
        optOutResolve = resolve;
      });
    });

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const renderer = TestRenderer.create(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: false,
        email: 'test@test.com',
        accountId: 'test',
        optionalConsent: false,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });

    // Let the synchronous part of discardPostHog run (seal, clear queues,
    // client=null) so the stalled optOut is now the only pending work.
    await new Promise<void>(resolve => {
      void setTimeout(resolve, 0);
    });

    // Bump the epoch while the production helper has yielded after await.
    mod.ctrl.clearTelemetryDecision();

    // oxlint-disable-next-line @typescript-eslint/no-non-null-assertion -- resolver assigned synchronously
    optOutResolve!();
    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.storage.purgePostHogPersistence).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('purges when the epoch remains unchanged after discard', async () => {
    vi.useFakeTimers();
    const mod = await loadPostHogWithGate();
    mod.ctrl.setTelemetryDecision('test', true);
    mod.initPostHog();

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const renderer = TestRenderer.create(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: false,
        email: 'test@test.com',
        accountId: 'test',
        optionalConsent: false,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.storage.purgePostHogPersistence).toHaveBeenCalledTimes(1);

    // Finish the 110 ms resume this path now starts, so no continuation
    // outlives the test.
    await vi.advanceTimersByTimeAsync(120);

    renderer.unmount();
    vi.useRealTimers();
  });

  it('does not initialize SDKs when a discard-path resume is superseded', async () => {
    const mod = await loadPostHogWithGate();
    vi.useFakeTimers();

    // Build a live optional-consent client so mounting with consent off tears
    // it down first and enters the discard-path resume with its 110 ms wait.
    mod.ctrl.setTelemetryDecision('test', true);
    mod.initPostHog();
    hoisted.holder.options = undefined;

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const renderer = TestRenderer.create(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: false,
        email: 'test@example.com',
        accountId: 'test',
        optionalConsent: false,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(hoisted.storage.purgePostHogPersistence).toHaveBeenCalledTimes(1);
    expect(hoisted.storage.unsealPostHogStorage).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    // Bump the epoch while resumePostHog is waiting on its 110 ms timer.
    mod.ctrl.setTelemetryDecision('test', true);

    // Advance past the 110 ms debounce in resumePostHog.
    await vi.advanceTimersByTimeAsync(110);
    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.holder.options).toBeUndefined();
    expect(hoisted.appsFlyer.setConsentData).not.toHaveBeenCalled();
    expect(hoisted.appsFlyer.init).not.toHaveBeenCalled();

    renderer.unmount();
    vi.useRealTimers();
  });
});

describe('needsConsent gate teardown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.holder.options = undefined;
    hoisted.device.deviceType = 1;
    hoisted.appsFlyer.create.mockResolvedValue(undefined);
  });

  it('gate hook tears down AppsFlyer and capture when needsConsent becomes true', async () => {
    vi.useFakeTimers();
    const gate = await loadPostHogWithGate();

    // Arm telemetry first so the PostHog client exists when teardown runs.
    gate.ctrl.setTelemetryDecision('test-account', true);
    gate.initPostHog();

    type GateState = Parameters<typeof gate.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      gate.useAnalyticsConsentGate(props);
      return null;
    }

    const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    await act(async () => {
      rendererRef.current = TestRenderer.create(
        createElement(GateWrapper, {
          hasToken: true,
          ...SETTLED,
          consentChecked: true,
          needsConsent: true,
          email: 'test@test.com',
          accountId: 'test-account',
          optionalConsent: true,
        })
      );
      // Flush microtasks so effects scheduled inside act settle.
      await Promise.resolve();
    });

    // The gate writes the controller decision synchronously.
    expect(gate.ctrl.allowsOptional()).toBe(false);

    // resetAppsFlyerState must be called — proves the needsConsent branch.
    expect(hoisted.appsFlyer.stop).toHaveBeenCalledWith({ shouldStop: true });

    // discardPostHog runs sealPostHogStorage synchronously.
    expect(hoisted.storage.sealPostHogStorage).toHaveBeenCalledTimes(1);

    // Two flushes: one for optOut resolution, one for the chained
    // discardOptionalTelemetry to reach the epoch check + purge.
    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.client.optOut).toHaveBeenCalled();
    expect(hoisted.storage.purgePostHogPersistence).toHaveBeenCalledTimes(1);

    // No SDK start is scheduled: the user has not answered, so even the
    // flags-only client stays unbuilt until `needsConsent` clears.
    await vi.advanceTimersByTimeAsync(120);
    expect(gate.isPostHogReady()).toBe(false);

    rendererRef.current?.unmount();
    vi.useRealTimers();
  });

  it('awaits async purge before resuming telemetry', async () => {
    vi.useFakeTimers();
    const mod = await loadPostHogWithGate();
    mod.ctrl.setTelemetryDecision('test-account', true);
    mod.initPostHog();
    const purgeGate = Promise.withResolvers<undefined>();
    hoisted.storage.purgePostHogPersistence.mockImplementationOnce(() => purgeGate.promise);

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const renderer = TestRenderer.create(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: false,
        email: 'test@example.com',
        accountId: 'test-account',
        optionalConsent: false,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.storage.purgePostHogPersistence).toHaveBeenCalledTimes(1);

    // Even after the resume debounce window, resume cannot unseal while purge drains.
    await vi.advanceTimersByTimeAsync(120);
    expect(hoisted.storage.unsealPostHogStorage).not.toHaveBeenCalled();

    await act(async () => {
      purgeGate.resolve(undefined);
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.storage.unsealPostHogStorage).toHaveBeenCalledTimes(1);

    renderer.unmount();
    vi.useRealTimers();
  });

  it('starts the flags-only client once the user answers with analytics off', async () => {
    vi.useFakeTimers();
    const gate = await loadPostHogWithGate();

    type GateState = Parameters<typeof gate.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      gate.useAnalyticsConsentGate(props);
      return null;
    }

    const renderer = TestRenderer.create(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: true,
        email: 'test@test.com',
        accountId: 'test-account',
        optionalConsent: false,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(hoisted.holder.options).toBeUndefined();

    // The user accepts with optional analytics off.
    renderer.update(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: false,
        email: 'test@test.com',
        accountId: 'test-account',
        optionalConsent: false,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(120);

    expect(hoisted.holder.options).toMatchObject({ defaultOptIn: false });
    expect(hoisted.client.capture).not.toHaveBeenCalled();

    renderer.unmount();
    vi.useRealTimers();
  });
});

describe('client reuse across gate re-runs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.holder.options = undefined;
    hoisted.device.deviceType = 1;
    hoisted.appsFlyer.create.mockResolvedValue(undefined);
  });

  it('identifies the running client when the email arrives later instead of rebuilding it', async () => {
    vi.useFakeTimers();
    const gate = await loadPostHogWithGate();
    const PostHogModule = await import('posthog-react-native');

    type GateState = Parameters<typeof gate.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      gate.useAnalyticsConsentGate(props);
      return null;
    }

    const state: GateState = {
      hasToken: true,
      ...SETTLED,
      consentChecked: true,
      needsConsent: false,
      email: undefined,
      accountId: 'test-account',
      optionalConsent: false,
    };

    const renderer = TestRenderer.create(createElement(GateWrapper, state));
    await act(async () => {
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(120);

    expect(PostHogModule.default).toHaveBeenCalledTimes(1);
    expect(hoisted.client.identify).not.toHaveBeenCalled();
    expect(hoisted.storage.sealPostHogStorage).not.toHaveBeenCalled();

    // The same account and consent, only the email resolved a moment later.
    renderer.update(createElement(GateWrapper, { ...state, email: 'test@test.com' }));
    await act(async () => {
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(120);

    // The running client is identified: no teardown, no second client, and the
    // queue it already holds survives.
    expect(PostHogModule.default).toHaveBeenCalledTimes(1);
    expect(hoisted.storage.sealPostHogStorage).not.toHaveBeenCalled();
    expect(hoisted.client.optOut).not.toHaveBeenCalled();
    expect(hoisted.client.identify).toHaveBeenCalledTimes(1);
    expect(hoisted.client.identify).toHaveBeenCalledWith('test@test.com', undefined);

    renderer.unmount();
    vi.useRealTimers();
  });
});

describe('consent level reaches Appsflyer in a development build', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.holder.options = undefined;
    hoisted.device.deviceType = 1;
    hoisted.appsFlyer.create.mockResolvedValue(undefined);
    vi.useFakeTimers();
    // A dev build evaluates flags only against an explicit dev host and never
    // captures, so the capture flag cannot carry a consent change to Appsflyer.
    vi.stubGlobal('__DEV__', true);
    process.env.EXPO_PUBLIC_POSTHOG_DEV_HOST = 'http://127.0.0.1:8123';
  });

  afterEach(() => {
    delete process.env.EXPO_PUBLIC_POSTHOG_DEV_HOST;
    vi.stubGlobal('__DEV__', false);
    vi.useRealTimers();
  });

  it('starts Appsflyer when optional analytics is turned on for a dev flags client', async () => {
    const gate = await loadPostHogWithGate();

    type GateState = Parameters<typeof gate.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      gate.useAnalyticsConsentGate(props);
      return null;
    }

    const state: GateState = {
      hasToken: true,
      ...SETTLED,
      consentChecked: true,
      needsConsent: false,
      email: 'test@test.com',
      accountId: 'test-account',
      optionalConsent: false,
    };

    const renderer = TestRenderer.create(createElement(GateWrapper, state));
    await act(async () => {
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(120);

    expect(hoisted.holder.options).toMatchObject({ defaultOptIn: false });
    expect(hoisted.appsFlyer.create).not.toHaveBeenCalled();

    // The user turns optional analytics on for the same account.
    renderer.update(createElement(GateWrapper, { ...state, optionalConsent: true }));
    await act(async () => {
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(120);
    await act(async () => {
      await Promise.resolve();
    });

    expect(hoisted.appsFlyer.create).toHaveBeenCalledTimes(1);
    expect(hoisted.appsFlyer.setConsentData).toHaveBeenCalledWith(
      expect.objectContaining({ hasConsentForDataUsage: true })
    );

    renderer.unmount();
  });
});

describe('unsettled consent teardown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.holder.options = undefined;
    hoisted.device.deviceType = 1;
    hoisted.appsFlyer.create.mockResolvedValue(undefined);
  });

  it('tears down AppsFlyer and PostHog when the user has no token', async () => {
    const mod = await loadPostHogWithGate();

    // Arm telemetry so SDKs exist when teardown runs.
    mod.ctrl.setTelemetryDecision('test-account', true);
    mod.initPostHog();
    hoisted.storage.sealPostHogStorage.mockClear();

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    await act(async () => {
      rendererRef.current = TestRenderer.create(
        createElement(GateWrapper, {
          hasToken: false,
          ...SETTLED,
          consentChecked: true,
          needsConsent: false,
          email: 'test@test.com',
          accountId: 'test-account',
          optionalConsent: true,
        })
      );
      await Promise.resolve();
    });

    expect(mod.ctrl.allowsOptional()).toBe(false);

    expect(hoisted.appsFlyer.stop).toHaveBeenCalledWith({ shouldStop: true });

    // discardPostHog runs sealPostHogStorage synchronously.
    expect(hoisted.storage.sealPostHogStorage).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.client.optOut).toHaveBeenCalled();
    expect(hoisted.storage.purgePostHogPersistence).toHaveBeenCalledTimes(1);

    rendererRef.current?.unmount();
  });

  it('keeps the telemetry client and decision while sign-out owns the flush', async () => {
    const mod = await loadPostHogWithGate();
    const signOutState = await import('@/lib/auth/sign-out-state');
    mod.ctrl.setTelemetryDecision('test-account', true);
    mod.initPostHog();
    hoisted.storage.sealPostHogStorage.mockClear();
    hoisted.storage.purgePostHogPersistence.mockClear();
    hoisted.client.optOut.mockClear();
    signOutState.setSignOutActive(true);
    signOutState.setSignOutTeardownActive(true);

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    await act(async () => {
      rendererRef.current = TestRenderer.create(
        createElement(GateWrapper, {
          hasToken: false,
          ...SETTLED,
          consentChecked: true,
          needsConsent: false,
          email: undefined,
          accountId: undefined,
          optionalConsent: true,
        })
      );
      await Promise.resolve();
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(mod.ctrl.allowsOptional()).toBe(true);
    expect(hoisted.storage.sealPostHogStorage).not.toHaveBeenCalled();
    expect(hoisted.client.optOut).not.toHaveBeenCalled();
    expect(hoisted.storage.purgePostHogPersistence).not.toHaveBeenCalled();

    signOutState.setSignOutActive(false);
    rendererRef.current?.unmount();
  });

  it('tears down AppsFlyer and PostHog on a settled signed-out launch', async () => {
    const mod = await loadPostHogWithGate();
    const signOutState = await import('@/lib/auth/sign-out-state');
    mod.ctrl.setTelemetryDecision('test-account', true);
    mod.initPostHog();
    hoisted.storage.sealPostHogStorage.mockClear();
    hoisted.storage.purgePostHogPersistence.mockClear();
    hoisted.client.optOut.mockClear();
    signOutState.setSignOutActive(true);

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    await act(async () => {
      rendererRef.current = TestRenderer.create(
        createElement(GateWrapper, {
          hasToken: false,
          ...SETTLED,
          consentChecked: true,
          needsConsent: false,
          email: undefined,
          accountId: undefined,
          optionalConsent: true,
        })
      );
      await Promise.resolve();
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(mod.ctrl.allowsOptional()).toBe(false);
    expect(hoisted.storage.sealPostHogStorage).toHaveBeenCalledTimes(1);
    expect(hoisted.client.optOut).toHaveBeenCalled();
    expect(hoisted.storage.purgePostHogPersistence).toHaveBeenCalledTimes(1);

    signOutState.setSignOutActive(false);
    rendererRef.current?.unmount();
  });

  it('tears down AppsFlyer and PostHog when consent check is incomplete', async () => {
    const mod = await loadPostHogWithGate();
    mod.ctrl.setTelemetryDecision('test-account', true);
    mod.initPostHog();
    hoisted.storage.sealPostHogStorage.mockClear();

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    await act(async () => {
      rendererRef.current = TestRenderer.create(
        createElement(GateWrapper, {
          hasToken: true,
          ...SETTLED,
          consentChecked: false,
          needsConsent: false,
          email: 'test@test.com',
          accountId: 'test-account',
          optionalConsent: true,
        })
      );
      await Promise.resolve();
    });

    expect(mod.ctrl.allowsOptional()).toBe(false);
    expect(hoisted.appsFlyer.stop).toHaveBeenCalledWith({ shouldStop: true });
    expect(hoisted.storage.sealPostHogStorage).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.client.optOut).toHaveBeenCalled();
    expect(hoisted.storage.purgePostHogPersistence).toHaveBeenCalledTimes(1);

    rendererRef.current?.unmount();
  });

  it('tears down AppsFlyer and PostHog when account identity is missing', async () => {
    const mod = await loadPostHogWithGate();
    mod.ctrl.setTelemetryDecision('test-account', true);
    mod.initPostHog();
    hoisted.storage.sealPostHogStorage.mockClear();

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    await act(async () => {
      rendererRef.current = TestRenderer.create(
        createElement(GateWrapper, {
          hasToken: true,
          ...SETTLED,
          consentChecked: true,
          needsConsent: false,
          email: 'test@test.com',
          accountId: undefined,
          optionalConsent: true,
        })
      );
      await Promise.resolve();
    });

    expect(mod.ctrl.allowsOptional()).toBe(false);
    expect(hoisted.appsFlyer.stop).toHaveBeenCalledWith({ shouldStop: true });
    expect(hoisted.storage.sealPostHogStorage).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.client.optOut).toHaveBeenCalled();
    expect(hoisted.storage.purgePostHogPersistence).toHaveBeenCalledTimes(1);

    rendererRef.current?.unmount();
  });

  it('recovers to valid optional consent after unsettled teardown', async () => {
    vi.useFakeTimers();
    const mod = await loadPostHogWithGate();

    mod.ctrl.setTelemetryDecision('test-account', true);
    mod.initPostHog();
    expect(hoisted.client.capture).toHaveBeenCalledTimes(0);

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const renderer1Ref: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    await act(async () => {
      renderer1Ref.current = TestRenderer.create(
        createElement(GateWrapper, {
          hasToken: false,
          ...SETTLED,
          consentChecked: true,
          needsConsent: false,
          email: 'test@test.com',
          accountId: 'test-account',
          optionalConsent: true,
        })
      );
      await Promise.resolve();
    });

    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(mod.ctrl.allowsOptional()).toBe(false);

    renderer1Ref.current?.unmount();

    hoisted.client.capture.mockClear();
    hoisted.client.register.mockClear();
    hoisted.storage.sealPostHogStorage.mockClear();
    hoisted.storage.purgePostHogPersistence.mockClear();

    const renderer2Ref: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    await act(async () => {
      renderer2Ref.current = TestRenderer.create(
        createElement(GateWrapper, {
          hasToken: true,
          ...SETTLED,
          consentChecked: true,
          needsConsent: false,
          email: 'test@test.com',
          accountId: 'test-account',
          optionalConsent: true,
        })
      );
      await Promise.resolve();
    });

    // The gate writes the controller decision synchronously.
    expect(mod.ctrl.allowsOptional()).toBe(true);

    // Advance the 110 ms debounce in resumePostHog.
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.client.register).toHaveBeenCalledTimes(1);

    mod.captureEvent('recovery-test');
    expect(hoisted.client.capture).toHaveBeenCalledWith('recovery-test', undefined);

    renderer2Ref.current?.unmount();
    vi.useRealTimers();
  });

  it('recovered client is not opted out after rapid off-then-on', async () => {
    vi.useFakeTimers();
    const mod = await loadPostHogWithGate();

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    mod.ctrl.setTelemetryDecision('test-account', true);
    mod.initPostHog();
    expect(hoisted.client.optOut).toHaveBeenCalledTimes(0);

    const rendererOff = TestRenderer.create(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: false,
        email: 'test@test.com',
        accountId: 'test-account',
        optionalConsent: false,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });

    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(hoisted.client.optOut).toHaveBeenCalledTimes(1);

    rendererOff.unmount();

    hoisted.client.optOut.mockClear();

    const rendererOn = TestRenderer.create(
      createElement(GateWrapper, {
        hasToken: true,
        ...SETTLED,
        consentChecked: true,
        needsConsent: false,
        email: 'test@test.com',
        accountId: 'test-account',
        optionalConsent: true,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });

    // Advance past the 110 ms debounce in resumePostHog.
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    // The flags-only client is torn down on the way up, so the shared optOut
    // mock records that teardown. Recovery is proven by the NEW client: it
    // starts opted in and its captures reach the SDK.
    expect(hoisted.holder.options).toMatchObject({ defaultOptIn: true });

    hoisted.client.capture.mockClear();
    mod.captureEvent('after-recovery');
    expect(hoisted.client.capture).toHaveBeenCalledWith('after-recovery', undefined);

    rendererOn.unmount();
    vi.useRealTimers();
  });
});

describe('sign-in telemetry after an account switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.holder.options = undefined;
    hoisted.device.deviceType = 1;
    hoisted.appsFlyer.create.mockResolvedValue(undefined);
    hoisted.appsFlyer.init.mockResolvedValue(undefined);
    hoisted.appsFlyer.isSessionReady.mockResolvedValue(false);
    hoisted.appsFlyer.start.mockResolvedValue(undefined);
    hoisted.appsFlyer.stop.mockResolvedValue(undefined);
    hoisted.appsFlyer.setConsentData.mockResolvedValue(undefined);
    hoisted.appsFlyer.logEvent.mockResolvedValue(undefined);
    hoisted.appsFlyer.registerSessionReadyListener.mockImplementation(
      // oxlint-disable-next-line require-await -- async required by promise-function-async
      async (onReady: () => void) => {
        onReady();
      }
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // oxlint-disable-next-line require-await -- async required by promise-function-async
  async function loadSignInTelemetry() {
    vi.resetModules();
    const gate = await import('@/lib/hooks/use-analytics-consent-gate');
    const deferred = await import('@/lib/telemetry/deferred-event');
    const ctrl = await import('@/lib/telemetry/controller');
    return { gate, deferred, ctrl };
  }

  function gateProps(
    gate: typeof AnalyticsConsentGateModule,
    accountId: string,
    optionalConsent: boolean
  ): Parameters<typeof gate.useAnalyticsConsentGate>[0] {
    return {
      hasToken: true,
      ...SETTLED,
      consentChecked: true,
      needsConsent: false,
      email: `${accountId}@example.test`,
      accountId,
      optionalConsent,
    };
  }

  function createGate(gate: typeof AnalyticsConsentGateModule) {
    type GateState = Parameters<typeof gate.useAnalyticsConsentGate>[0];
    return function GateWrapper(props: GateState): null {
      gate.useAnalyticsConsentGate(props);
      return null;
    };
  }

  async function settleGate() {
    await act(async () => {
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(110);
    await act(async () => {
      await Promise.resolve();
    });
  }

  function renderGate(
    gate: typeof AnalyticsConsentGateModule,
    accountId: string,
    optionalConsent: boolean
  ) {
    const GateWrapper = createGate(gate);
    const renderer = TestRenderer.create(
      createElement(GateWrapper, gateProps(gate, accountId, optionalConsent))
    );
    return {
      renderer,
      update(updateAccountId: string, updateOptionalConsent: boolean) {
        renderer.update(
          createElement(GateWrapper, gateProps(gate, updateAccountId, updateOptionalConsent))
        );
      },
    };
  }

  it('emits the deferred login event once the incoming account allows optional telemetry', async () => {
    vi.useFakeTimers();
    const { gate, deferred, ctrl } = await loadSignInTelemetry();

    ctrl.setTelemetryDecision('account-a', true);
    ctrl.clearTelemetryDecision();
    deferred.deferEventUntilConsentDecision('login');
    expect(hoisted.appsFlyer.logEvent).not.toHaveBeenCalled();

    const { renderer } = renderGate(gate, 'account-b', true);
    await settleGate();

    expect(hoisted.appsFlyer.logEvent).toHaveBeenCalledTimes(1);
    expect(hoisted.appsFlyer.logEvent).toHaveBeenCalledWith({
      eventName: 'login',
      eventValues: {},
    });
    renderer.unmount();
  });

  it('drops the deferred login event when the incoming account does not allow optional telemetry', async () => {
    vi.useFakeTimers();
    const { gate, deferred, ctrl } = await loadSignInTelemetry();

    ctrl.setTelemetryDecision('account-a', true);
    ctrl.clearTelemetryDecision();
    deferred.deferEventUntilConsentDecision('login');

    const rendered = renderGate(gate, 'account-b', false);
    await settleGate();
    expect(hoisted.appsFlyer.logEvent).not.toHaveBeenCalled();

    // Opting in later must not emit the event denied for the incoming account.
    rendered.update('account-b', true);
    await settleGate();

    expect(hoisted.appsFlyer.logEvent).not.toHaveBeenCalled();
    rendered.renderer.unmount();
  });

  it('emits the deferred login event immediately when optional telemetry is already allowed', async () => {
    vi.useFakeTimers();
    const { gate, deferred } = await loadSignInTelemetry();

    const { renderer } = renderGate(gate, 'account-a', true);
    await settleGate();
    expect(hoisted.appsFlyer.start).toHaveBeenCalledTimes(1);

    deferred.deferEventUntilConsentDecision('login');
    await act(async () => {
      await Promise.resolve();
    });

    expect(hoisted.appsFlyer.logEvent).toHaveBeenCalledTimes(1);
    expect(hoisted.appsFlyer.logEvent).toHaveBeenCalledWith({
      eventName: 'login',
      eventValues: {},
    });
    renderer.unmount();
  });

  it('drops the deferred login event when the decision is cleared before the gate resolves', async () => {
    vi.useFakeTimers();
    const { gate, deferred, ctrl } = await loadSignInTelemetry();

    ctrl.setTelemetryDecision('account-a', true);
    ctrl.clearTelemetryDecision();
    deferred.deferEventUntilConsentDecision('login');
    ctrl.clearTelemetryDecision();

    const { renderer } = renderGate(gate, 'account-b', true);
    await settleGate();

    expect(hoisted.appsFlyer.logEvent).not.toHaveBeenCalled();
    renderer.unmount();
  });
});

describe('cold start keeps SDK storage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.holder.options = undefined;
    hoisted.device.deviceType = 1;
    hoisted.appsFlyer.create.mockResolvedValue(undefined);
  });

  it('does not seal or purge storage while auth, user id, and consent load', async () => {
    vi.useFakeTimers();
    const mod = await loadPostHogWithGate();

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const base: GateState = {
      ...SETTLED,
      hasToken: false,
      consentChecked: false,
      needsConsent: false,
      email: undefined,
      accountId: undefined,
      optionalConsent: false,
    };
    const signedIn = { ...base, hasToken: true, email: 'test@test.com', accountId: 'test-account' };

    // The order the root layout passes through on every cold start.
    const renderer = TestRenderer.create(
      createElement(GateWrapper, { ...base, authLoading: true })
    );
    async function show(step: GateState): Promise<void> {
      await act(async () => {
        renderer.update(createElement(GateWrapper, step));
        await Promise.resolve();
      });
    }
    await show({ ...base, hasToken: true, userIdLoading: true });
    await show(signedIn);
    await show({ ...signedIn, consentChecked: true, optionalConsent: true });
    await vi.advanceTimersByTimeAsync(120);

    // A seal is what lets the purge delete the files the SDK reads at init.
    expect(hoisted.storage.sealPostHogStorage).not.toHaveBeenCalled();
    expect(hoisted.storage.purgePostHogPersistence).not.toHaveBeenCalled();
    expect(hoisted.storage.unsealPostHogStorage).not.toHaveBeenCalled();
    expect(hoisted.holder.options?.customStorage).toBe(hoisted.storage.posthogCustomStorage);
    expect(mod.ctrl.allowsOptional()).toBe(true);

    renderer.unmount();
    vi.useRealTimers();
  });

  it('still discards when the restored session has no token', async () => {
    const mod = await loadPostHogWithGate();

    type GateState = Parameters<typeof mod.useAnalyticsConsentGate>[0];
    function GateWrapper(props: GateState): null {
      mod.useAnalyticsConsentGate(props);
      return null;
    }

    const renderer = TestRenderer.create(
      createElement(GateWrapper, {
        ...SETTLED,
        hasToken: false,
        consentChecked: false,
        needsConsent: false,
        email: undefined,
        accountId: undefined,
        optionalConsent: false,
      })
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(hoisted.storage.sealPostHogStorage).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });
});
