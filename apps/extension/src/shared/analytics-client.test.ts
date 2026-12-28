/* eslint-disable max-lines, vitest/max-expects -- lazy SDK loading, lifecycle races, and fallback behavior share the same module mocks, and the race tests assert the full client lifecycle together */
import { describe, expect, it, vi } from 'vitest';

interface MockClient {
  capture: ReturnType<typeof vi.fn>;
  identify: ReturnType<typeof vi.fn>;
  init: ReturnType<typeof vi.fn>;
  register: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
}

interface DeferredGate {
  promise: Promise<void>;
  settle: () => void;
}

const mocks = vi.hoisted(() => {
  const clients: MockClient[] = [];
  const gates: DeferredGate[] = [];
  let evaluationCount = 0;
  let evaluationWaiters: (() => void)[] = [];
  // eslint-disable-next-line unicorn/no-useless-undefined -- explicit unset sentinel
  let initError: Error | undefined = undefined;

  class MockPostHog {
    capture = vi.fn();
    identify = vi.fn();
    init = vi.fn(() => {
      if (initError !== undefined) {
        const error = initError;
        initError = undefined;
        throw error;
      }
    });
    register = vi.fn();
    reset = vi.fn();

    constructor() {
      clients.push(this);
    }
  }

  return {
    MockPostHog,
    clients,
    deferNextLoad() {
      const deferred = Promise.withResolvers<void>();
      gates.push({
        promise: deferred.promise,
        settle: () => {
          deferred.resolve();
        },
      });
    },
    evaluationCount: () => evaluationCount,
    failNextInit(message = 'PostHog initialization failed') {
      initError = new Error(message);
    },
    failNextLoad(message = 'Failed to fetch dynamically imported module') {
      const deferred = Promise.withResolvers<void>();
      const error = new Error(message);
      gates.push({
        promise: deferred.promise,
        settle: () => {
          deferred.reject(error);
        },
      });
    },
    markEvaluated() {
      evaluationCount += 1;
      for (const resolve of evaluationWaiters) {
        resolve();
      }
      evaluationWaiters = [];
    },
    releaseLoad() {
      for (const gate of gates.splice(0)) {
        gate.settle();
      }
    },
    reset() {
      clients.length = 0;
      gates.length = 0;
      evaluationCount = 0;
      evaluationWaiters = [];
      initError = undefined;
    },
    waitForEvaluation() {
      if (evaluationCount > 0) {
        return Promise.resolve();
      }
      const deferred = Promise.withResolvers<void>();
      evaluationWaiters.push(() => {
        deferred.resolve();
      });
      return deferred.promise;
    },
    async waitForLoadGate() {
      const gate = gates.at(-1);
      if (gate !== undefined) {
        await gate.promise;
      }
    },
  };
});

const API_KEY = 'phc_test_key';
const EMAIL = 'user@example.test';

const EXPECTED_INIT_OPTIONS = {
  advanced_disable_flags: true,
  api_host: 'https://us.i.posthog.com',
  autocapture: false,
  capture_pageleave: false,
  capture_pageview: false,
  disable_external_dependency_loading: true,
  disable_session_recording: true,
  persistence: 'localStorage',
} as const;

const createStorage = (initial?: unknown) => {
  const values = new Map<string, unknown>();
  if (initial !== undefined) {
    values.set('sync:analyticsOptOut', initial);
  }
  return {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, value: unknown) => {
      values.set(key, value);
    },
  };
};

const loadModules = async () => {
  vi.resetModules();
  mocks.reset();
  // Re-register the mock before every module reset so its factory is re-evaluated.
  // eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory -- Mock factory must run after each module reset.
  vi.doMock('posthog-js/dist/module.no-external', async () => {
    mocks.markEvaluated();
    await mocks.waitForLoadGate();
    return { PostHog: mocks.MockPostHog };
  });
  const [analytics, environment] = await Promise.all([
    import('./analytics'),
    import('./analytics-environment'),
  ]);
  environment.__setFirefoxPermissionsReaderForTests(() => ({
    data_collection: ['technicalAndInteraction'],
  }));
  environment.__setExtensionVersionReaderForTests(() => '1.0.3');
  return analytics;
};

const withEnv = async (
  env: {
    readonly DEV?: boolean;
    readonly FIREFOX?: 'true' | 'false';
    readonly VITE_POSTHOG_API_KEY?: string;
  },
  run: () => Promise<void>
): Promise<void> => {
  vi.unstubAllEnvs();
  if (env.DEV !== undefined) {
    vi.stubEnv('DEV', env.DEV);
  }
  if (env.FIREFOX !== undefined) {
    vi.stubEnv('FIREFOX', env.FIREFOX);
  }
  if (env.VITE_POSTHOG_API_KEY !== undefined) {
    vi.stubEnv('VITE_POSTHOG_API_KEY', env.VITE_POSTHOG_API_KEY);
  }
  try {
    await run();
  } finally {
    vi.unstubAllEnvs();
  }
};

const productionEnv = {
  DEV: false,
  VITE_POSTHOG_API_KEY: API_KEY,
} as const;

interface GatedOffScenario {
  readonly email: string;
  readonly env: Parameters<typeof withEnv>[0];
  readonly firefoxDataCollection: string[];
  readonly label: string;
  readonly optedOut: boolean;
}

const gatedOffScenarios: GatedOffScenario[] = [
  {
    email: EMAIL,
    env: productionEnv,
    firefoxDataCollection: ['technicalAndInteraction'],
    label: 'opted out',
    optedOut: true,
  },
  {
    email: EMAIL,
    env: { DEV: false, VITE_POSTHOG_API_KEY: '' },
    firefoxDataCollection: ['technicalAndInteraction'],
    label: 'missing api key',
    optedOut: false,
  },
  {
    email: EMAIL,
    env: { DEV: false, VITE_POSTHOG_API_KEY: '   ' },
    firefoxDataCollection: ['technicalAndInteraction'],
    label: 'blank api key',
    optedOut: false,
  },
  {
    email: EMAIL,
    env: { DEV: true, VITE_POSTHOG_API_KEY: API_KEY },
    firefoxDataCollection: ['technicalAndInteraction'],
    label: 'dev build',
    optedOut: false,
  },
  {
    email: '   ',
    env: productionEnv,
    firefoxDataCollection: ['technicalAndInteraction'],
    label: 'blank email',
    optedOut: false,
  },
  {
    email: EMAIL,
    env: { DEV: false, FIREFOX: 'true', VITE_POSTHOG_API_KEY: API_KEY },
    firefoxDataCollection: [],
    label: 'firefox data permission denied',
    optedOut: false,
  },
];

describe('lazy PostHog SDK loading', () => {
  it('does not evaluate PostHog when the analytics modules are imported', async () => {
    await withEnv(productionEnv, async () => {
      await loadModules();

      expect(mocks.evaluationCount()).toBe(0);
      expect(mocks.clients).toHaveLength(0);
    });
  });

  it.each(gatedOffScenarios)('does not load PostHog when gated off by $label', async scenario => {
    await withEnv(scenario.env, async () => {
      const analytics = await loadModules();
      const environment = await import('./analytics-environment');
      environment.__setFirefoxPermissionsReaderForTests(() => ({
        data_collection: scenario.firefoxDataCollection,
      }));
      const storage = createStorage(scenario.optedOut);

      await expect(analytics.initAnalytics(storage, scenario.email)).resolves.toBe(false);
      expect(mocks.evaluationCount()).toBe(0);
      expect(mocks.clients).toHaveLength(0);
    });
  });

  it('loads PostHog once and initializes it with the expected options and identity', async () => {
    await withEnv(productionEnv, async () => {
      const analytics = await loadModules();
      const storage = createStorage(false);

      const first = await analytics.initAnalytics(storage, EMAIL);
      const second = await analytics.initAnalytics(storage, EMAIL);
      expect([first, second]).toStrictEqual([true, true]);

      expect({
        clientCount: mocks.clients.length,
        evaluationCount: mocks.evaluationCount(),
      }).toStrictEqual({ clientCount: 1, evaluationCount: 1 });
      const [client] = mocks.clients;
      expect(client?.init).toHaveBeenCalledWith(API_KEY, EXPECTED_INIT_OPTIONS);
      expect(client?.register).toHaveBeenCalledWith({
        browser: 'chrome',
        extension_version: '1.0.3',
        platform: 'extension',
        surface: 'browser_extension',
      });
      expect(client?.identify).toHaveBeenCalledWith(EMAIL, { email: EMAIL });
    });
  });

  it('does not construct a stale client when opt-out lands during the dynamic import', async () => {
    await withEnv(productionEnv, async () => {
      const analytics = await loadModules();
      const storage = createStorage(false);
      mocks.deferNextLoad();

      const initPromise = analytics.initAnalytics(storage, EMAIL);
      await mocks.waitForEvaluation();
      await analytics.setAnalyticsOptOut(storage, true);
      mocks.releaseLoad();

      await expect(initPromise).resolves.toBe(false);
      expect(mocks.clients).toHaveLength(0);
    });
  });

  it('does not scrub or construct over a newer sign-in during reset dynamic import', async () => {
    await withEnv(productionEnv, async () => {
      const analytics = await loadModules();
      const storage = createStorage(false);
      mocks.deferNextLoad();

      const resetPromise = analytics.resetAnalyticsUser({ reason: 'explicit' });
      await mocks.waitForEvaluation();
      const initPromise = analytics.initAnalytics(storage, EMAIL);
      mocks.releaseLoad();

      await expect(resetPromise).resolves.toBeUndefined();
      await expect(initPromise).resolves.toBe(true);
      expect(mocks.clients).toHaveLength(1);
      const [client] = mocks.clients;
      expect(client?.identify).toHaveBeenCalledWith(EMAIL, { email: EMAIL });
      expect(client?.reset).not.toHaveBeenCalled();
    });
  });

  it('still scrubs stale identity when a newer init is gated off during reset dynamic import', async () => {
    await withEnv(productionEnv, async () => {
      const analytics = await loadModules();
      const storage = createStorage(true);
      mocks.deferNextLoad();

      const resetPromise = analytics.resetAnalyticsUser({ reason: 'explicit' });
      await mocks.waitForEvaluation();
      await expect(analytics.initAnalytics(storage, EMAIL)).resolves.toBe(false);
      mocks.releaseLoad();

      await expect(resetPromise).resolves.toBeUndefined();
      expect(mocks.clients).toHaveLength(1);
      const [ephemeral] = mocks.clients;
      expect(ephemeral?.init).toHaveBeenCalledWith(API_KEY, EXPECTED_INIT_OPTIONS);
      expect(ephemeral?.identify).not.toHaveBeenCalled();
      expect(ephemeral?.capture).not.toHaveBeenCalled();
      // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
      expect(ephemeral?.reset).toHaveBeenCalledTimes(1);
    });
  });

  it('resolves init as false when the PostHog chunk fails to load', async () => {
    await withEnv(productionEnv, async () => {
      const analytics = await loadModules();
      const storage = createStorage(false);
      const warn = vi.spyOn(console, 'warn').mockReturnValue();
      try {
        mocks.failNextLoad();
        const initPromise = analytics.initAnalytics(storage, EMAIL);
        await mocks.waitForEvaluation();
        mocks.releaseLoad();

        await expect(initPromise).resolves.toBe(false);
        expect(mocks.clients).toHaveLength(0);
        // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('resolves init as false when PostHog initialization throws', async () => {
    await withEnv(productionEnv, async () => {
      const analytics = await loadModules();
      const storage = createStorage(false);
      const warn = vi.spyOn(console, 'warn').mockReturnValue();
      try {
        mocks.failNextInit();

        await expect(analytics.initAnalytics(storage, EMAIL)).resolves.toBe(false);
        expect(mocks.clients).toHaveLength(1);
        expect(mocks.clients[0]?.identify).not.toHaveBeenCalled();
        // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('resolves reset without rejecting when the PostHog chunk fails to load', async () => {
    await withEnv(productionEnv, async () => {
      const analytics = await loadModules();
      const warn = vi.spyOn(console, 'warn').mockReturnValue();
      try {
        mocks.failNextLoad();
        const resetPromise = analytics.resetAnalyticsUser({ reason: 'explicit' });
        await mocks.waitForEvaluation();
        mocks.releaseLoad();

        await expect(resetPromise).resolves.toBeUndefined();
        expect(mocks.clients).toHaveLength(0);
        // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('resolves reset without rejecting when ephemeral PostHog initialization throws', async () => {
    await withEnv(productionEnv, async () => {
      const analytics = await loadModules();
      const warn = vi.spyOn(console, 'warn').mockReturnValue();
      try {
        mocks.failNextInit();

        await expect(analytics.resetAnalyticsUser({ reason: 'explicit' })).resolves.toBeUndefined();
        expect(mocks.clients).toHaveLength(1);
        expect(mocks.clients[0]?.reset).not.toHaveBeenCalled();
        // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('keeps the persisted opt-out when the PostHog chunk fails to load', async () => {
    await withEnv(productionEnv, async () => {
      const analytics = await loadModules();
      const storage = createStorage(true);
      const warn = vi.spyOn(console, 'warn').mockReturnValue();
      try {
        mocks.failNextLoad();
        const optOutPromise = analytics.setAnalyticsOptOut(storage, false, { email: EMAIL });
        await mocks.waitForEvaluation();
        mocks.releaseLoad();

        await expect(optOutPromise).resolves.toBeUndefined();
        expect(storage.getItem(analytics.ANALYTICS_OPT_OUT_STORAGE_KEY)).toBe(false);
        expect(mocks.clients).toHaveLength(0);
        // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });
  });
});
