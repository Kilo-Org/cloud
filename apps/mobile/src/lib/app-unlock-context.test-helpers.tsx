import { createElement, type ElementType } from 'react';
import { act } from '@/test/renderer';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { AppUnlockProvider, useAppUnlock } from '@/lib/app-unlock-context';
import { renderWithProviders } from '@/test/render-with-providers';

export type Unlock = ReturnType<typeof useAppUnlock>;
const native = vi.hoisted(() => ({
  hasHardwareAsync: vi.fn(),
  isEnrolledAsync: vi.fn(),
  getEnrolledLevelAsync: vi.fn(),
  authenticateAsync: vi.fn(),
  SecurityLevel: { NONE: 0, SECRET: 1, BIOMETRIC_WEAK: 2, BIOMETRIC_STRONG: 3 },
}));
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 1;
const storage = vi.hoisted(() => ({
  value: null as string | null,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));
const appState = vi.hoisted(() => ({
  currentState: 'active',
  listener: undefined as ((state: string) => void) | undefined,
  addEventListener: (_event: string, listener: (state: string) => void) => {
    appState.listener = listener;
    return {
      remove: () => {
        appState.listener = undefined;
      },
    };
  },
}));
export { appState, native, storage };
vi.mock('expo-local-authentication', () => native);
vi.mock('expo-secure-store', () => storage);
vi.mock('react-native', () => ({ AppState: appState }));
// The E2E fault hook stays closed: rejected reads come from the SecureStore
// mock, not the bundle-time fault window.
vi.mock('@/lib/config', () => ({ E2E_SECURE_STORE_FAULT_MS: 0 }));
export const SUCCESS = { success: true };
export const IOS_SUCCESSES = [
  { success: true, error: null, warning: null },
  {
    success: true,
    error: null,
    warning:
      'FaceID is available but has not been configured. To enable FaceID, provide `NSFaceIDUsageDescription`.',
  },
];
let view: Awaited<ReturnType<typeof renderWithProviders>> | undefined = undefined;
let now = 0;
let monotonicNow = 0;
function Probe() {
  return createElement('UnlockState', useAppUnlock());
}
export function state() {
  return view?.renderer.root.findAllByType('UnlockState' as ElementType)[0]?.props as Unlock;
}
export async function flush(update?: () => void) {
  await act(async () => {
    update?.();
    await vi.dynamicImportSettled();
  });
}
export async function mount(raw: string | null = 'disabled', rejectRead = false) {
  if (rejectRead) {
    // The environmental keychain failure: every preference read rejects, so
    // mount must not override the rejection with a resolved value. Fake
    // timers are installed before the first read so the read helper's
    // bounded backoff lands on the fake clock.
    storage.getItemAsync.mockRejectedValue(new Error('keychain unavailable'));
    vi.useFakeTimers();
  } else {
    storage.value = raw;
    storage.getItemAsync.mockResolvedValue(raw);
  }
  view = await renderWithProviders(
    <AppUnlockProvider promptMessage="Unlock Kilo">
      <Probe />
      <Probe />
    </AppUnlockProvider>
  );
  await flush();
  if (rejectRead) {
    await settleReadRetries();
    vi.useRealTimers();
  }
}

/**
 * Drives one full `readStoredValueWithRetry` backoff budget (250 + 500 +
 * 1000 ms) on the fake clock, so a rejected-read sequence settles
 * deterministically. Fake timers must be active before the rejection lands.
 */
export async function settleReadRetries() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
}
export function expectState(enabled: boolean, status: Unlock['status'], busy = false) {
  expect(state()).toMatchObject({ enabled, status, busy });
}
export async function action(enabled?: boolean) {
  await flush(() => {
    if (enabled === undefined) {
      state().retry();
    } else {
      state().setEnabled(enabled);
    }
  });
}
export async function transition(next: string, elapsed = 0, monotonicElapsed = elapsed) {
  now += elapsed;
  monotonicNow += monotonicElapsed;
  appState.currentState = next;
  await flush(() => {
    appState.listener?.(next);
  });
}
export async function finish<T>(pending: PromiseWithResolvers<T>, result: T | Error) {
  await flush(() => {
    if (result instanceof Error) {
      pending.reject(result);
    } else {
      pending.resolve(result);
    }
  });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  now = 10_000;
  monotonicNow = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow);
  appState.currentState = 'active';
  native.hasHardwareAsync.mockResolvedValue(true);
  native.isEnrolledAsync.mockResolvedValue(true);
  native.getEnrolledLevelAsync.mockResolvedValue(3);
  native.authenticateAsync.mockResolvedValue(SUCCESS);
  storage.setItemAsync.mockImplementation(async (_key: string, value: string) => {
    await Promise.resolve();
    storage.value = value;
  });
});
afterEach(() => {
  view?.unmount();
  view = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
