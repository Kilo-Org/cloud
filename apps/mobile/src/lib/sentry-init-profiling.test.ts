import { beforeEach, describe, expect, it, vi } from 'vitest';

import { initSentry } from '@/lib/sentry-init';

const platform = vi.hoisted(() => ({ OS: 'ios', Version: '18.0' }));
const hermesProfilingIntegration = vi.hoisted(() =>
  vi.fn((_options?: Record<string, unknown>) => ({ name: 'HermesProfiling' }))
);

vi.mock('react-native', () => ({ Platform: platform }));

vi.mock('expo', () => ({ isRunningInExpoGo: vi.fn(() => false) }));

vi.mock('@sentry/react-native', () => ({
  init: vi.fn(),
  getClient: vi.fn(),
  expoRouterIntegration: vi.fn(() => ({ name: 'ExpoRouter' })),
  extraErrorDataIntegration: vi.fn(() => ({ name: 'ExtraErrorData' })),
  deeplinkIntegration: vi.fn(() => ({ name: 'Deeplink' })),
  mobileReplayIntegration: vi.fn(() => ({ name: 'MobileReplay' })),
  hermesProfilingIntegration,
  dedupeIntegration: vi.fn(() => ({ name: 'Dedupe', processEvent: (event: unknown) => event })),
  setUser: vi.fn(),
  setTag: vi.fn(),
}));

vi.stubGlobal('__DEV__', false);

// Android's ART method-tracing profiler aborts in `stopProfiling` on some
// devices (KILO-APP-1Q); the option turns it off there and only there, while
// Hermes JS profiling stays enabled on both platforms.
describe.each([
  ['android', false],
  ['ios', true],
])('Sentry profiling integration on %s', (os, platformProfilers) => {
  beforeEach(() => {
    hermesProfilingIntegration.mockClear();
    platform.OS = os;
  });

  it(`passes platformProfilers: ${platformProfilers}`, () => {
    initSentry(true);

    expect(hermesProfilingIntegration).toHaveBeenCalledWith({ platformProfilers });
  });
});
