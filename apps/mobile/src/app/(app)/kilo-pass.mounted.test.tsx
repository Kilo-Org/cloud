import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import KiloPassRoute from './kilo-pass';

const STATE_KEY = ['kiloPass', 'getState'];
const SCHEDULED_CHANGE_KEY = ['kiloPass', 'getScheduledChange'];
const BILLING_HISTORY_KEY = ['kiloPass', 'getBillingHistory'];
const CREDIT_HISTORY_KEY = ['kiloPass', 'getCreditHistory'];
const KILO_PASS_PREFIX = ['kiloPass'];

const focusEffect = vi.hoisted(() => ({
  effect: undefined as (() => void) | undefined,
}));

const nav = vi.hoisted(() => {
  const state = { focused: true };
  const navigation = {
    isFocused: () => state.focused,
    getParent: () => undefined,
  };
  return { state, navigation };
});

const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit: (state: string) => {
      for (const listener of listeners) {
        listener(state);
      }
    },
    clear: () => {
      listeners.clear();
    },
  };
});

const mocks = vi.hoisted(() => ({
  reconcileFirstPage: vi.fn(() => Promise.resolve()),
}));

const trpc = vi.hoisted(() => ({
  kiloPass: {
    getState: { pathKey: () => ['kiloPass', 'getState'] as const },
    getScheduledChange: { pathKey: () => ['kiloPass', 'getScheduledChange'] as const },
    getBillingHistory: {
      pathFilter: () => ({ queryKey: ['kiloPass', 'getBillingHistory'] as const }),
    },
    getCreditHistory: {
      pathFilter: () => ({ queryKey: ['kiloPass', 'getCreditHistory'] as const }),
    },
  },
}));

vi.mock('expo-router', () => ({
  useNavigation: () => nav.navigation,
  useFocusEffect: (effect: () => void) => {
    focusEffect.effect = effect;
  },
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: appState.addEventListener },
}));

vi.mock('@/components/kilo-pass/kilo-pass-subscription-screen', () => ({
  KiloPassSubscriptionScreen: 'KiloPassSubscriptionScreen',
}));

vi.mock('@/lib/query/infinite-retention', () => ({
  reconcileFirstPage: mocks.reconcileFirstPage,
}));

vi.mock('@/lib/trpc', () => ({ useTRPC: () => trpc }));

type Rendered = Awaited<ReturnType<typeof renderWithProviders>>;

let rendered: Rendered | undefined = undefined;

async function mountRoute(): Promise<Rendered> {
  const result = await renderWithProviders(createElement(KiloPassRoute));
  rendered = result;
  return result;
}

function backgroundThenActive(): void {
  act(() => {
    appState.emit('background');
  });
  act(() => {
    appState.emit('active');
  });
}

function invalidatedKeys(invalidateSpy: { mock: { calls: unknown[][] } }): unknown[] {
  return invalidateSpy.mock.calls.map(
    call => (call[0] as { queryKey?: unknown } | undefined)?.queryKey
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  nav.state.focused = true;
  focusEffect.effect = undefined;
  mocks.reconcileFirstPage.mockClear();
});

afterEach(() => {
  const current = rendered;
  rendered = undefined;
  current?.unmount();
  appState.clear();
  focusEffect.effect = undefined;
  vi.restoreAllMocks();
});

describe('KiloPassRoute foreground refresh and recovery scope', () => {
  it('registers the Kilo Pass recovery scope', async () => {
    await mountRoute();

    expect(getRouteRecoveryScope(nav.navigation)).toEqual([[KILO_PASS_PREFIX]]);
  });

  it('reconciles page one of each ledger and refreshes the single-page reads on foreground', async () => {
    const result = await mountRoute();
    const invalidateSpy = vi.spyOn(result.queryClient, 'invalidateQueries');

    backgroundThenActive();

    await waitFor(() => mocks.reconcileFirstPage.mock.calls.length === 2);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(result.queryClient, BILLING_HISTORY_KEY);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(result.queryClient, CREDIT_HISTORY_KEY);
    expect(invalidatedKeys(invalidateSpy)).toEqual(
      expect.arrayContaining([STATE_KEY, SCHEDULED_CHANGE_KEY])
    );
    expect(invalidatedKeys(invalidateSpy)).toHaveLength(2);
    expect(invalidatedKeys(invalidateSpy)).not.toContainEqual(KILO_PASS_PREFIX);
    expect(invalidatedKeys(invalidateSpy)).not.toContainEqual(BILLING_HISTORY_KEY);
    expect(invalidatedKeys(invalidateSpy)).not.toContainEqual(CREDIT_HISTORY_KEY);
  });

  it('reconciles page one of each ledger on a focus regain after the initial focus', async () => {
    const result = await mountRoute();
    const invalidateSpy = vi.spyOn(result.queryClient, 'invalidateQueries');

    act(() => {
      focusEffect.effect?.();
    });
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalled();
    expect(invalidateSpy).not.toHaveBeenCalled();

    act(() => {
      focusEffect.effect?.();
    });

    await waitFor(() => mocks.reconcileFirstPage.mock.calls.length === 2);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(result.queryClient, BILLING_HISTORY_KEY);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(result.queryClient, CREDIT_HISTORY_KEY);
    expect(invalidatedKeys(invalidateSpy)).toEqual(
      expect.arrayContaining([STATE_KEY, SCHEDULED_CHANGE_KEY])
    );
    expect(invalidatedKeys(invalidateSpy)).not.toContainEqual(KILO_PASS_PREFIX);
  });
});
