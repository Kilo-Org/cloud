/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- the app entry runs in node via vm so the test can observe boot order without a device */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DesignGateProbe } from '@/components/design-gate-probe';
import { act, TestRenderer } from '@/test/renderer';

import { applyDevLogBoxFilters, SUPPRESSED_DEV_LOG_SUBSTRINGS } from './dev-logbox';

const logBox = vi.hoisted(() => ({ ignoreLogs: vi.fn<(patterns: readonly string[]) => void>() }));
const probe = vi.hoisted(() => ({ dispose: vi.fn() }));

vi.mock('react-native', () => ({
  LogBox: logBox,
  View: 'View',
}));
vi.mock('expo-router', () => ({
  usePathname: () => '/',
  useSegments: () => [],
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock('@/lib/design-gate/collect', () => ({ DESIGN_GATE_ANCHOR_ID: 'design-gate-anchor' }));
vi.mock('@/lib/design-gate/probe', () => ({
  createDesignGateApi: () => probe,
}));

/**
 * The exact message LogBox builds for the capture: `ExpoIapConsole.error`
 * prefixes `'[Expo-IAP]'` and LogBox joins the args, so the failed
 * available-purchases query reaches the banner as one string.
 */
const PLAY_STORE_UNAVAILABLE_LOG =
  '[Expo-IAP] Error fetching available purchases: Error: Play Store service is not connected';

const DESIGN_GATE_LAYOUT_WARNING =
  "Can't perform a React state update on a component that hasn't mounted yet.";

describe('applyDevLogBoxFilters', () => {
  it('passes the suppressed substrings to LogBox.ignoreLogs', () => {
    const ignoreLogs = vi.fn<(patterns: readonly string[]) => void>();
    applyDevLogBoxFilters({ ignoreLogs });

    expect(ignoreLogs).toHaveBeenCalledWith(SUPPRESSED_DEV_LOG_SUBSTRINGS);
  });

  it('matches the message LogBox builds for the Play Store failure', () => {
    expect(
      SUPPRESSED_DEV_LOG_SUBSTRINGS.some(pattern => PLAY_STORE_UNAVAILABLE_LOG.includes(pattern))
    ).toBe(true);
  });

  it('does not silence every expo-iap log', () => {
    expect(SUPPRESSED_DEV_LOG_SUBSTRINGS).not.toContain('[Expo-IAP]');
  });
});

describe('DesignGateProbe LogBox gating', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

  function mountProbe() {
    act(() => {
      renderer = TestRenderer.create(createElement(DesignGateProbe));
    });
  }

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    logBox.ignoreLogs.mockClear();
    globalThis.__kiloDesignProofSource = undefined;
  });

  it('keeps the layout-measure warning visible in an ordinary dev build', () => {
    globalThis.__kiloDesignProofSource = undefined;
    mountProbe();

    expect(logBox.ignoreLogs).not.toHaveBeenCalled();
  });

  it('suppresses only the layout-measure warning in a prepared design-gate bundle', () => {
    globalThis.__kiloDesignProofSource = 'prepared';
    mountProbe();

    expect(logBox.ignoreLogs).toHaveBeenCalledTimes(1);
    expect(logBox.ignoreLogs).toHaveBeenCalledWith([DESIGN_GATE_LAYOUT_WARNING]);
  });
});

describe('app entry', () => {
  const entrySource = readFileSync(join(__dirname, '..', '..', 'index.js'), 'utf8');

  it('applies the dev LogBox filters with react-native LogBox before loading the router entry', () => {
    const events: string[] = [];
    const reactNativeLogBox = {
      ignoreLogs: vi.fn((_patterns: readonly string[]) => {
        events.push('ignoreLogs');
      }),
    };
    const applyDevLogBoxFiltersSpy = vi.fn(applyDevLogBoxFilters);
    const requireStub = vi.fn((specifier: string) => {
      events.push(`require:${specifier}`);
      switch (specifier) {
        case 'react-native': {
          return {
            AppRegistry: { registerHeadlessTask: vi.fn() },
            LogBox: reactNativeLogBox,
            Platform: { OS: 'ios' },
          };
        }
        case './src/lib/view-tag-range': {
          return { claimViewTagRange: vi.fn() };
        }
        case './src/lib/protected-data-native': {
          return { installProtectedDataSource: vi.fn() };
        }
        case './src/lib/dev-logbox': {
          return { applyDevLogBoxFilters: applyDevLogBoxFiltersSpy };
        }
        case 'expo-router/entry': {
          return {};
        }
        case './src/lib/app-actions/app-action-dispatch': {
          return { registerAppActionDispatcher: vi.fn() };
        }
        case './src/lib/notification-background-task': {
          return { registerNotificationBackgroundTask: () => Promise.resolve() };
        }
        case './src/lib/glanceable-refresh-task': {
          return { registerGlanceableRefreshTask: () => Promise.resolve() };
        }
        default: {
          throw new Error(`Unexpected app entry require: ${specifier}`);
        }
      }
    });

    runInNewContext(entrySource, { require: requireStub });

    expect(applyDevLogBoxFiltersSpy).toHaveBeenCalledTimes(1);
    expect(applyDevLogBoxFiltersSpy).toHaveBeenCalledWith(reactNativeLogBox);
    expect(reactNativeLogBox.ignoreLogs).toHaveBeenCalledTimes(1);
    expect(reactNativeLogBox.ignoreLogs).toHaveBeenCalledWith(SUPPRESSED_DEV_LOG_SUBSTRINGS);
    const filterCall = events.indexOf('ignoreLogs');
    const routerEntry = events.indexOf('require:expo-router/entry');
    expect(filterCall).toBeGreaterThan(-1);
    expect(routerEntry).toBeGreaterThan(filterCall);
  });
});
