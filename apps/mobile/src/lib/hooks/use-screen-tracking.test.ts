/* eslint-disable import/first -- mocks must be defined before the module under test is imported */
import { createElement, type FC } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SCREEN_TRACKING_SETTLE_DEBOUNCE_MS } from '@/lib/hooks/screen-tracking-decision';
import type * as ScreenTrackingDecisionTypes from '@/lib/hooks/screen-tracking-decision';

const mocks = vi.hoisted(() => {
  const state = {
    segments: [] as string[],
    stale: true as boolean | undefined,
    postHogReady: false,
    generation: 1,
    clientGeneration: 1,
  };
  const readyListeners = new Set<() => void>();
  const navStateListeners = new Set<() => void>();
  const generationListeners = new Set<() => void>();
  const navigationRef = {
    current: {
      getRootState: () => (state.stale === undefined ? undefined : { stale: state.stale }),
    },
    addListener: (_event: string, listener: () => void): (() => void) => {
      navStateListeners.add(listener);
      return () => {
        navStateListeners.delete(listener);
      };
    },
  };
  return {
    state,
    navigationRef,
    captureScreen: vi.fn<(name: string) => void>(),
    // The real decision still runs; the spy only records each evaluation, so a
    // test can prove the generation subscription re-ran it.
    decide: vi.fn<(input: { accountGeneration: number }) => void>(),
    setPostHogReady(ready: boolean): void {
      state.postHogReady = ready;
      if (ready) {
        state.clientGeneration = state.generation;
      }
      for (const listener of readyListeners) {
        listener();
      }
    },
    subscribePostHogReady(listener: () => void): () => void {
      readyListeners.add(listener);
      return () => {
        readyListeners.delete(listener);
      };
    },
    emitNavStateChange(): void {
      for (const listener of navStateListeners) {
        listener();
      }
    },
    // The hook reads the telemetry generation through `useSyncExternalStore`
    // (the controller notifies its subscribers), so a test changes the
    // generation and hands the notification to the subscribed hook.
    subscribeGeneration(listener: () => void): () => void {
      generationListeners.add(listener);
      return () => {
        generationListeners.delete(listener);
      };
    },
    emitGenerationChange(): void {
      for (const listener of generationListeners) {
        listener();
      }
    },
    // Renderers are never unmounted by this harness, so their subscriptions
    // persist in the listener sets across tests and would fire the shared
    // mocks (and re-capture) when a later test flips readiness or navigation.
    clearListeners(): void {
      readyListeners.clear();
      navStateListeners.clear();
      generationListeners.clear();
    },
  };
});

vi.mock('expo-router', () => ({
  useSegments: () => mocks.state.segments,
  useNavigationContainerRef: () => mocks.navigationRef,
}));

vi.mock('@/lib/analytics/posthog', () => ({
  captureScreen: mocks.captureScreen,
  isPostHogReady: () => mocks.state.postHogReady,
  livePostHogClient: () =>
    mocks.state.postHogReady ? { generation: mocks.state.clientGeneration } : null,
  subscribeToPostHogReady: (listener: () => void) => mocks.subscribePostHogReady(listener),
}));

vi.mock('@/lib/telemetry/controller', () => ({
  allowsOptional: () => true,
  currentGeneration: () => mocks.state.generation,
  subscribeToTelemetryGeneration: (listener: () => void) => mocks.subscribeGeneration(listener),
}));

vi.mock('@/lib/hooks/screen-tracking-decision', async importOriginal => {
  const actual = await importOriginal<typeof ScreenTrackingDecisionTypes>();
  return {
    ...actual,
    decideScreenTracking: (input: Parameters<typeof actual.decideScreenTracking>[0]) => {
      mocks.decide(input);
      return actual.decideScreenTracking(input);
    },
  };
});

import { useScreenTracking } from './use-screen-tracking';

const HOME = '(app)/(tabs)/(0_home)';
const PROFILE = '(app)/(tabs)/(3_profile)';

const TestHarness: FC<{ bootstrapSettled: boolean }> = ({ bootstrapSettled }) => {
  useScreenTracking(bootstrapSettled);
  return null;
};

function mount(bootstrapSettled = true): TestRenderer.ReactTestRenderer {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  act(() => {
    renderer = TestRenderer.create(createElement(TestHarness, { bootstrapSettled }));
  });
  // act() is synchronous; renderer is assigned inside the callback.
  return renderer as unknown as TestRenderer.ReactTestRenderer;
}

function rerender(renderer: TestRenderer.ReactTestRenderer, bootstrapSettled = true): void {
  act(() => {
    renderer.update(createElement(TestHarness, { bootstrapSettled }));
  });
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function advanceSettleWindow(): void {
  advance(SCREEN_TRACKING_SETTLE_DEBOUNCE_MS);
}

function flipPostHogReady(ready: boolean): void {
  act(() => {
    mocks.setPostHogReady(ready);
  });
}

describe('useScreenTracking', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('__DEV__', false);
    mocks.state.segments = ['(app)', '(tabs)', '(0_home)'];
    mocks.state.stale = false;
    mocks.state.postHogReady = true;
    mocks.state.generation = 1;
    mocks.state.clientGeneration = 1;
    mocks.captureScreen.mockReset();
    mocks.decide.mockReset();
  });

  afterEach(() => {
    mocks.clearListeners();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('captures the settled home leaf once after the settle window', () => {
    mount();
    advanceSettleWindow();

    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);
    expect(mocks.captureScreen).toHaveBeenCalledWith(HOME);
  });

  it('does not capture before the settle window elapses', () => {
    mount();
    advance(SCREEN_TRACKING_SETTLE_DEBOUNCE_MS - 1);

    expect(mocks.captureScreen).not.toHaveBeenCalled();
  });

  it('never captures a transient route that changes within the settle window', () => {
    const renderer = mount();
    advance(300);
    mocks.state.segments = ['(app)', '(tabs)', '(3_profile)'];
    rerender(renderer);
    advanceSettleWindow();

    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);
    expect(mocks.captureScreen).toHaveBeenCalledWith(PROFILE);
  });

  it('gives a segment change a full quiet period after a route already settled', () => {
    const renderer = mount();
    advanceSettleWindow();
    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);

    mocks.state.segments = ['(app)', '(tabs)', '(3_profile)'];
    rerender(renderer);
    // The previous leaf's settled value must not carry over to the new route:
    // the new route needs its own full settle window before capture.
    advance(SCREEN_TRACKING_SETTLE_DEBOUNCE_MS - 1);
    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);

    advanceSettleWindow();
    expect(mocks.captureScreen).toHaveBeenCalledTimes(2);
    expect(mocks.captureScreen).toHaveBeenLastCalledWith(PROFILE);
  });

  it('re-evaluates when navigation becomes ready without a manual rerender', () => {
    mocks.state.stale = true;
    mount();
    advanceSettleWindow();
    expect(mocks.captureScreen).not.toHaveBeenCalled();

    // The container's `state` event is the reactive signal: flipping the stale
    // flag alone must re-evaluate, with no component rerender.
    mocks.state.stale = false;
    act(() => {
      mocks.emitNavStateChange();
    });

    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);
    expect(mocks.captureScreen).toHaveBeenCalledWith(HOME);
  });

  it('captures the first settled leaf when PostHog becomes ready late', () => {
    mocks.state.postHogReady = false;
    mount();
    advanceSettleWindow();
    expect(mocks.captureScreen).not.toHaveBeenCalled();

    flipPostHogReady(true);

    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);
    expect(mocks.captureScreen).toHaveBeenCalledWith(HOME);
  });

  it('does not re-capture a stable leaf when readiness re-evaluates', () => {
    mount();
    advanceSettleWindow();
    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);

    flipPostHogReady(false);
    flipPostHogReady(true);

    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);
  });

  it('does not consume the new generation dedupe slot while the ready client is stale', () => {
    mount();
    advanceSettleWindow();
    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);
    const evaluationsBefore = mocks.decide.mock.calls.length;

    // The account switch bumps the generation while the old client is still
    // ready. `captureScreen` would silently drop the event, so the hook must
    // neither capture nor mark HOME as captured for generation 2.
    mocks.state.generation = 2;
    act(() => {
      mocks.emitGenerationChange();
    });
    // The subscription itself, not a later rerender, must re-run the decision:
    // with a no-op subscription the flag below would carry the assertions on
    // the readiness flip alone.
    expect(mocks.decide.mock.calls.length).toBeGreaterThan(evaluationsBefore);
    expect(mocks.decide.mock.calls.at(-1)?.[0].accountGeneration).toBe(2);
    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);

    // The consent gate discards the stale client and re-inits it under
    // generation 2. The first valid new-generation capture must still occur.
    flipPostHogReady(false);
    flipPostHogReady(true);

    expect(mocks.captureScreen).toHaveBeenCalledTimes(2);
    expect(mocks.captureScreen).toHaveBeenLastCalledWith(HOME);
  });

  it('never captures while the consent bootstrap is unsettled', () => {
    const renderer = mount(false);
    advanceSettleWindow();
    expect(mocks.captureScreen).not.toHaveBeenCalled();

    rerender(renderer, true);
    expect(mocks.captureScreen).toHaveBeenCalledTimes(1);
    expect(mocks.captureScreen).toHaveBeenCalledWith(HOME);
  });

  it('logs each capture in dev builds', () => {
    vi.stubGlobal('__DEV__', true);
    const logSpy = vi.spyOn(console, 'log').mockReturnValue(undefined);

    mount();
    advanceSettleWindow();

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith('[screen-tracking]', HOME);
  });

  it('does not log when capture is skipped', () => {
    vi.stubGlobal('__DEV__', true);
    const logSpy = vi.spyOn(console, 'log').mockReturnValue(undefined);
    mocks.state.segments = ['(app)'];

    mount();
    advanceSettleWindow();

    expect(logSpy).not.toHaveBeenCalled();
  });
});
