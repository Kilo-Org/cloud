/* eslint-disable import/first -- mocks must be defined before the module under test is imported */
/* eslint-disable max-lines -- one suite covers the pre-prompt, the request path, its retry and its cancellation against the same native and SecureStore harness */
import { createElement, type FC } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { isPendingClearStorageKey, pendingClearStorageValue } from '@/test/pending-clear-storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getTrackingPermissionsAsync, requestTrackingPermissionsAsync } = vi.hoisted(() => ({
  getTrackingPermissionsAsync: vi.fn<() => Promise<{ status: string }>>(),
  requestTrackingPermissionsAsync: vi.fn<() => Promise<{ status: string }>>(),
}));
vi.mock('expo-tracking-transparency', () => ({
  getTrackingPermissionsAsync,
  requestTrackingPermissionsAsync,
  PermissionStatus: {
    UNDETERMINED: 'undetermined',
    DENIED: 'denied',
    GRANTED: 'granted',
  } as const,
}));

const { alertMock } = vi.hoisted(() => ({ alertMock: vi.fn() }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Alert: { alert: alertMock },
}));

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('@sentry/react-native', () => ({ captureException }));

// The dismissed preference loads through secure-store-preference, whose chain
// reaches expo-secure-store, sonner-native and the bundle-time config. Stub
// them the way secure-store-preference.test.ts does.
const { getItemAsync, setItemAsync, deleteItemAsync } = vi.hoisted(() => ({
  getItemAsync: vi.fn<(key: string, options?: unknown) => Promise<string | null>>(),
  setItemAsync: vi.fn<(key: string, options?: unknown) => Promise<void>>(),
  deleteItemAsync: vi.fn<(key: string, options?: unknown) => Promise<void>>(),
}));
vi.mock('expo-secure-store', () => ({ getItemAsync, setItemAsync, deleteItemAsync }));
const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: toastError } }));
const configStub = vi.hoisted(() => new Proxy({}, { get: () => undefined, has: () => true }));
vi.mock('@/lib/config', () => configStub);

import {
  isTrackingDecisionSettled,
  resetTrackingDecision,
  whenTrackingDecisionSettled,
} from '@/lib/telemetry/tracking-decision';
import {
  clearTrackingPromptDismissed,
  useTrackingPermissionPrompt,
} from './use-tracking-permission-prompt';

type AlertButton = { text: string; style?: string; onPress?: () => void };

// A thin React component that calls the hook for testing.
const TestHarness: FC<{ enabled: boolean }> = ({ enabled }) => {
  useTrackingPermissionPrompt(enabled);
  return null;
};

function mountHarness(enabled: boolean): TestRenderer.ReactTestRenderer {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  act(() => {
    renderer = TestRenderer.create(createElement(TestHarness, { enabled }));
  });
  // act() is synchronous; renderer is assigned inside the callback.
  return renderer as unknown as TestRenderer.ReactTestRenderer;
}

// Helper to produce a controllable promise without uninitialized variables.
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  return Promise.withResolvers<T>();
}

function getAlertButtons(): [AlertButton, AlertButton] {
  expect(alertMock).toHaveBeenCalledOnce();
  const call = alertMock.mock.calls[0] as unknown[];
  expect(call[0]).toBe('Allow install attribution?');
  expect(call[1]).toBe(
    "Kilo uses Apple's tracking permission only to learn which channel brought you here. Your prompts and conversations are never used."
  );
  const buttons = call[2] as AlertButton[];
  expect(buttons).toHaveLength(2);
  return buttons as [AlertButton, AlertButton];
}

// Reads the failure alert that follows a rejected system-prompt request.
function getFailureAlertButtons(): [AlertButton, AlertButton] {
  expect(alertMock).toHaveBeenCalledTimes(2);
  const call = alertMock.mock.calls[1] as unknown[];
  expect(call[0]).toBe("Couldn't show the tracking prompt");
  expect(call[1]).toBe("Kilo couldn't show the system prompt, so install attribution stays off.");
  const buttons = call[2] as AlertButton[];
  expect(buttons).toHaveLength(2);
  const [cancelButton, retryButton] = buttons as [AlertButton, AlertButton];
  expect(cancelButton.text).toBe('Cancel');
  expect(cancelButton.style).toBe('cancel');
  expect(retryButton.text).toBe('Retry');
  return [cancelButton, retryButton];
}

// eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
function flushMicrotasks(): Promise<undefined> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setImmediate(() => {
    resolve(undefined);
  });
  return promise;
}

describe('useTrackingPermissionPrompt', () => {
  beforeEach(() => {
    resetTrackingDecision();
    getTrackingPermissionsAsync.mockReset();
    requestTrackingPermissionsAsync.mockReset();
    alertMock.mockReset();
    captureException.mockReset();
    getItemAsync.mockReset();
    setItemAsync.mockReset();
    deleteItemAsync.mockReset();
    // Default: nothing persisted, so the preference reads its default value.
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(pendingClearStorageValue(key, ['tracking-prompt-dismissed']))
    );
    setItemAsync.mockResolvedValue(undefined);
    deleteItemAsync.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does nothing when enabled is false', async () => {
    const renderer = mountHarness(false);
    // Flush any microtasks so async effects can settle.
    await act(async () => {
      await Promise.resolve();
    });
    expect(getTrackingPermissionsAsync).not.toHaveBeenCalled();
    expect(alertMock).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it.each([
    { label: 'denied', status: 'denied' },
    { label: 'granted', status: 'granted' },
  ])('shows no alert when status is already $label', async ({ status }) => {
    getTrackingPermissionsAsync.mockResolvedValue({ status });

    const renderer = mountHarness(true);
    await act(async () => {
      await Promise.resolve();
    });

    expect(getTrackingPermissionsAsync).toHaveBeenCalledOnce();
    expect(alertMock).not.toHaveBeenCalled();
    expect(requestTrackingPermissionsAsync).not.toHaveBeenCalled();
    expect(isTrackingDecisionSettled()).toBe(true);
    renderer.unmount();
  });

  it('shows the pre-prompt alert when status is undetermined and calls requestTrackingPermissionsAsync on Continue', async () => {
    getTrackingPermissionsAsync.mockResolvedValue({
      status: 'undetermined',
    });
    requestTrackingPermissionsAsync.mockResolvedValue({ status: 'granted' });

    const renderer = mountHarness(true);
    await act(async () => {
      await Promise.resolve();
    });

    expect(getTrackingPermissionsAsync).toHaveBeenCalledOnce();

    const [notNowButton, continueButton] = getAlertButtons();
    expect(notNowButton.text).toBe('Not now');
    expect(notNowButton.style).toBe('cancel');
    expect(continueButton.text).toBe('Continue');
    expect(requestTrackingPermissionsAsync).not.toHaveBeenCalled();

    await act(async () => {
      continueButton.onPress?.();
      await Promise.resolve();
    });

    expect(requestTrackingPermissionsAsync).toHaveBeenCalledOnce();
    expect(isTrackingDecisionSettled()).toBe(true);
    renderer.unmount();
  });

  it('does not request tracking permission when Not now is tapped', async () => {
    getTrackingPermissionsAsync.mockResolvedValue({
      status: 'undetermined',
    });

    const renderer = mountHarness(true);
    await act(async () => {
      await Promise.resolve();
    });

    const buttons = getAlertButtons();
    const notNowButton = buttons[0];
    expect(notNowButton.text).toBe('Not now');

    await act(async () => {
      notNowButton.onPress?.();
      await Promise.resolve();
    });

    expect(requestTrackingPermissionsAsync).not.toHaveBeenCalled();
    expect(isTrackingDecisionSettled()).toBe(true);
    renderer.unmount();

    // Not now persists the dismissal so later mounts never see the alert.
    await flushMicrotasks();
    expect(setItemAsync).toHaveBeenCalledWith('tracking-prompt-dismissed', 'true');

    // The store is module-level: reset it so later tests start undismissed.
    clearTrackingPromptDismissed();
    await flushMicrotasks();
  });

  // Remembered dismissal: a launch with the flag persisted shows no alert.
  // The preference store is module-level and caches after its first load, so
  // this test resets the module registry and imports the hook dynamically:
  // a static import would reuse a store that already resolved its disk read
  // in an earlier test and would never see the seeded value.
  it('does not show the pre-prompt again on a later launch after Not now was persisted', async () => {
    getItemAsync.mockImplementation(
      // eslint-disable-next-line typescript-eslint/promise-function-async -- the test double resolves immediately
      (key: string) =>
        Promise.resolve(
          isPendingClearStorageKey(key)
            ? pendingClearStorageValue(key, ['tracking-prompt-dismissed'])
            : 'true'
        )
    );
    getTrackingPermissionsAsync.mockResolvedValue({ status: 'undetermined' });

    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    let freshSettled = (): boolean => false;
    await act(async () => {
      vi.resetModules();
      const { useTrackingPermissionPrompt: freshHook } =
        await import('./use-tracking-permission-prompt');
      const freshDecision = await import('@/lib/telemetry/tracking-decision');
      freshSettled = freshDecision.isTrackingDecisionSettled;
      const FreshHarness: FC<{ enabled: boolean }> = ({ enabled }) => {
        freshHook(enabled);
        return null;
      };
      renderer = TestRenderer.create(createElement(FreshHarness, { enabled: true }));
      await flushMicrotasks();
    });

    expect(alertMock).not.toHaveBeenCalled();
    expect(requestTrackingPermissionsAsync).not.toHaveBeenCalled();
    // The hook skips the ATT read entirely once the dismissal is on disk.
    expect(getTrackingPermissionsAsync).not.toHaveBeenCalled();
    expect(freshSettled()).toBe(true);
    (renderer as unknown as TestRenderer.ReactTestRenderer).unmount();
  });

  // A fast ATT check must not win the race against the asynchronous flag read:
  // the hook awaits the flag load before consulting ATT, so the alert stays
  // hidden when the flag lands after the mount.
  it('still suppresses the alert when the flag read resolves after the mount', async () => {
    const { promise: diskPromise, resolve: resolveDisk } = Promise.withResolvers<string | null>();
    getItemAsync.mockImplementation(
      // eslint-disable-next-line typescript-eslint/promise-function-async -- the held read is released by the test
      (key: string) =>
        isPendingClearStorageKey(key)
          ? Promise.resolve(pendingClearStorageValue(key, ['tracking-prompt-dismissed']))
          : diskPromise
    );
    getTrackingPermissionsAsync.mockResolvedValue({ status: 'undetermined' });

    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    let freshSettled = (): boolean => false;
    await act(async () => {
      vi.resetModules();
      const { useTrackingPermissionPrompt: freshHook } =
        await import('./use-tracking-permission-prompt');
      const freshDecision = await import('@/lib/telemetry/tracking-decision');
      freshSettled = freshDecision.isTrackingDecisionSettled;
      const FreshHarness: FC<{ enabled: boolean }> = ({ enabled }) => {
        freshHook(enabled);
        return null;
      };
      renderer = TestRenderer.create(createElement(FreshHarness, { enabled: true }));
      await Promise.resolve();
    });
    expect(alertMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveDisk('true');
      await flushMicrotasks();
    });

    expect(alertMock).not.toHaveBeenCalled();
    expect(requestTrackingPermissionsAsync).not.toHaveBeenCalled();
    expect(freshSettled()).toBe(true);
    (renderer as unknown as TestRenderer.ReactTestRenderer).unmount();
  });

  it('reports errors to Sentry and does not rethrow when requestTrackingPermissionsAsync fails', async () => {
    getTrackingPermissionsAsync.mockResolvedValue({
      status: 'undetermined',
    });
    const requestError = new Error('ATT request failed');
    requestTrackingPermissionsAsync.mockRejectedValue(requestError);

    const renderer = mountHarness(true);
    await act(async () => {
      await Promise.resolve();
    });

    const buttons = getAlertButtons();
    const continueButton = buttons[1] as AlertButton | undefined;
    if (!continueButton?.onPress) {
      throw new Error('Expected Continue button with onPress handler');
    }

    // Must not throw.
    await act(async () => {
      continueButton.onPress?.();
      await Promise.resolve();
    });

    expect(captureException).toHaveBeenCalledWith(requestError, {
      tags: {
        'error.subsystem': 'tracking_permission',
        'error.operation': 'request_permission',
      },
    });
    getFailureAlertButtons();
    expect(isTrackingDecisionSettled()).toBe(false);
    renderer.unmount();
  });

  // Retry: the failure alert's Retry button runs the same request path again.
  it('requests tracking permission again when Retry is pressed on the failure alert', async () => {
    getTrackingPermissionsAsync.mockResolvedValue({
      status: 'undetermined',
    });
    requestTrackingPermissionsAsync
      .mockRejectedValueOnce(new Error('ATT request failed'))
      .mockResolvedValueOnce({ status: 'granted' });

    const renderer = mountHarness(true);
    await act(async () => {
      await Promise.resolve();
    });

    const [, continueButton] = getAlertButtons();
    await act(async () => {
      continueButton.onPress?.();
      await Promise.resolve();
    });
    expect(requestTrackingPermissionsAsync).toHaveBeenCalledOnce();
    expect(isTrackingDecisionSettled()).toBe(false);

    const [, retryButton] = getFailureAlertButtons();
    await act(async () => {
      retryButton.onPress?.();
      await Promise.resolve();
    });

    expect(requestTrackingPermissionsAsync).toHaveBeenCalledTimes(2);
    // A successful retry adds no alert of its own.
    expect(alertMock).toHaveBeenCalledTimes(2);
    expect(isTrackingDecisionSettled()).toBe(true);
    renderer.unmount();
  });

  // The failure and cancel path remembers nothing: only Not now dismisses.
  it('writes no dismissal preference when the request fails and Cancel is pressed', async () => {
    getTrackingPermissionsAsync.mockResolvedValue({
      status: 'undetermined',
    });
    requestTrackingPermissionsAsync.mockRejectedValue(new Error('ATT request failed'));

    const renderer = mountHarness(true);
    await act(async () => {
      await Promise.resolve();
    });

    const [, continueButton] = getAlertButtons();
    await act(async () => {
      continueButton.onPress?.();
      await Promise.resolve();
    });

    expect(isTrackingDecisionSettled()).toBe(false);
    const [cancelButton] = getFailureAlertButtons();
    await act(async () => {
      cancelButton.onPress?.();
      await flushMicrotasks();
    });

    expect(isTrackingDecisionSettled()).toBe(true);
    expect(setItemAsync).not.toHaveBeenCalledWith('tracking-prompt-dismissed', 'true');
    expect(setItemAsync).not.toHaveBeenCalledWith('tracking-prompt-dismissed', 'false');
    renderer.unmount();

    // A fresh mount still shows the pre-prompt.
    const remounted = mountHarness(true);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(alertMock).toHaveBeenCalledTimes(3);
    const freshCall = alertMock.mock.calls[2] as unknown[];
    expect(freshCall[0]).toBe('Allow install attribution?');
    remounted.unmount();
  });

  // Cancellation: a request that rejects after unmount shows no failure alert.
  it('shows no failure alert when the request rejects after the harness unmounts', async () => {
    getTrackingPermissionsAsync.mockResolvedValue({
      status: 'undetermined',
    });
    const { promise: requestPromise, reject } = Promise.withResolvers<{ status: string }>();
    requestTrackingPermissionsAsync.mockReturnValue(requestPromise);

    const renderer = mountHarness(true);
    await act(async () => {
      await Promise.resolve();
    });

    const [, continueButton] = getAlertButtons();
    act(() => {
      continueButton.onPress?.();
    });
    expect(requestTrackingPermissionsAsync).toHaveBeenCalledOnce();

    act(() => {
      renderer.unmount();
    });

    await act(async () => {
      reject(new Error('ATT request failed'));
      await flushMicrotasks();
    });

    expect(captureException).toHaveBeenCalledOnce();
    // Only the pre-prompt alert was shown.
    expect(alertMock).toHaveBeenCalledOnce();
  });

  it('reports errors to Sentry when getTrackingPermissionsAsync fails and shows no alert', async () => {
    const checkError = new Error('ATT check failed');
    getTrackingPermissionsAsync.mockRejectedValue(checkError);

    const renderer = mountHarness(true);
    await act(async () => {
      await Promise.resolve();
    });

    expect(getTrackingPermissionsAsync).toHaveBeenCalledOnce();
    expect(alertMock).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(checkError, {
      tags: { 'error.subsystem': 'tracking_permission', 'error.operation': 'get_permission' },
    });
    expect(isTrackingDecisionSettled()).toBe(true);
    renderer.unmount();
  });

  it('resets the shared tracking decision on clearTrackingPromptDismissed and releases pending waiters as aborted', async () => {
    let outcome: boolean | undefined = undefined;
    void (async () => {
      outcome = await whenTrackingDecisionSettled();
    })();
    await Promise.resolve();
    expect(outcome).toBeUndefined();

    clearTrackingPromptDismissed();
    await Promise.resolve();
    expect(outcome).toBe(false);
    expect(isTrackingDecisionSettled()).toBe(false);
  });

  it('does not show Alert when enabled becomes false before status resolves', async () => {
    const { promise: statusPromise, resolve: resolveStatus } = deferred<{ status: string }>();
    getTrackingPermissionsAsync.mockReturnValue(statusPromise);

    const renderer = mountHarness(true);

    // Let the effect start but the promise is pending.
    await act(async () => {
      await Promise.resolve();
    });
    expect(getTrackingPermissionsAsync).toHaveBeenCalledOnce();

    // Disable before the status resolves.
    act(() => {
      renderer.update(createElement(TestHarness, { enabled: false }));
    });

    // Now resolve the status — it arrives after disable.
    await act(async () => {
      resolveStatus({ status: 'undetermined' });
      await Promise.resolve();
    });

    expect(alertMock).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('does not show Alert when the component unmounts before status resolves', async () => {
    const { promise: statusPromise, resolve: resolveStatus } = deferred<{ status: string }>();
    getTrackingPermissionsAsync.mockReturnValue(statusPromise);

    const renderer = mountHarness(true);

    await act(async () => {
      await Promise.resolve();
    });
    expect(getTrackingPermissionsAsync).toHaveBeenCalledOnce();

    // Unmount before the status resolves.  act() must flush so the
    // effect cleanup runs before we resolve the pending promise.
    act(() => {
      renderer.unmount();
    });

    await act(async () => {
      resolveStatus({ status: 'undetermined' });
      await Promise.resolve();
    });

    expect(alertMock).not.toHaveBeenCalled();
  });
});
