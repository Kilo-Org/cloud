import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { type RootConsentGateInput, useRootConsentGate } from './use-root-consent-gate';

type ConsentChange = {
  readonly userId: string;
  readonly hasAccepted: boolean;
  readonly optional: boolean;
};

const mocks = vi.hoisted(() => {
  const listeners = new Set<(change: ConsentChange) => void>();
  return {
    checkConsentGate: vi.fn(),
    captureException: vi.fn(),
    isKeychainInteractionRefused: vi.fn((_error: unknown) => false),
    subscribeToConsentChanges: (listener: (change: ConsentChange) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emitConsentChange: (change: ConsentChange) => {
      for (const listener of listeners) {
        listener(change);
      }
    },
    clearListeners: () => {
      listeners.clear();
    },
  };
});

vi.mock('@/lib/consent-gate', () => ({
  checkConsentGate: (userId: string) => mocks.checkConsentGate(userId),
}));

vi.mock('@/lib/consent', () => ({
  subscribeToConsentChanges: (listener: (change: ConsentChange) => void) =>
    mocks.subscribeToConsentChanges(listener),
}));

vi.mock('@/lib/telemetry/secure-store-events', () => ({
  isKeychainInteractionRefused: (error: unknown) => mocks.isKeychainInteractionRefused(error),
}));

vi.mock('@sentry/react-native', () => ({
  captureException: (...args: unknown[]) => mocks.captureException(...args),
}));

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let settleResolve: ((value: T) => void) | null = null;
  const promise = new Promise<T>(resolve => {
    settleResolve = resolve;
  });
  return {
    promise,
    resolve: value => {
      settleResolve?.(value);
    },
  };
}

type HookValue = ReturnType<typeof useRootConsentGate>;

function Probe({
  props,
  holder,
}: {
  readonly props: RootConsentGateInput;
  readonly holder: { current: HookValue | null; readonly renders: HookValue[] };
}) {
  const value = useRootConsentGate(props);
  holder.current = value;
  holder.renders.push(value);
  return null;
}

async function mountHook(initial: RootConsentGateInput) {
  const holder: { current: HookValue | null; readonly renders: HookValue[] } = {
    current: null,
    renders: [],
  };
  const renderer = await act(() =>
    TestRenderer.create(createElement(Probe, { props: initial, holder }))
  );
  return {
    get value(): HookValue {
      if (!holder.current) {
        throw new Error('hook has not rendered');
      }
      return holder.current;
    },
    get renders(): readonly HookValue[] {
      return holder.renders;
    },
    rerender: async (next: RootConsentGateInput) => {
      await act(() => {
        renderer.update(createElement(Probe, { props: next, holder }));
      });
    },
    unmount: () => {
      renderer.unmount();
    },
  };
}

async function settle<T>(pending: Deferred<T>, value: NoInfer<T>): Promise<void> {
  await act(async () => {
    pending.resolve(value);
    await pending.promise;
    await Promise.resolve();
  });
}

beforeEach(() => {
  mocks.checkConsentGate.mockReset();
  mocks.captureException.mockReset();
  mocks.isKeychainInteractionRefused.mockReset();
  mocks.isKeychainInteractionRefused.mockReturnValue(false);
  mocks.clearListeners();
});

afterEach(() => {
  mocks.clearListeners();
});

describe('useRootConsentGate', () => {
  it('never exposes the previous account snapshot across an account switch', async () => {
    const readA = deferred<{ status: 'accepted'; optional: boolean }>();
    const readB = deferred<{ status: 'needs-consent' }>();
    mocks.checkConsentGate
      .mockImplementationOnce(() => readA.promise)
      .mockImplementationOnce(() => readB.promise);

    const mounted = await mountHook({ hasSession: true, accountUserId: 'user-a' });
    await settle(readA, { status: 'accepted', optional: true });

    expect(mounted.value.consentChecked).toBe(true);
    expect(mounted.value.needsConsent).toBe(false);
    expect(mounted.value.optionalConsent).toBe(true);

    const rendersBeforeSwitch = mounted.renders.length;
    await mounted.rerender({ hasSession: true, accountUserId: 'user-b' });

    // Every render for user B, including the render before the effect marks
    // the snapshot as checking, must hide user A's answer.
    const rendersAfterSwitch = mounted.renders.slice(rendersBeforeSwitch);
    expect(rendersAfterSwitch.length).toBeGreaterThan(0);
    for (const render of rendersAfterSwitch) {
      expect(render.consentChecked).toBe(false);
      expect(render.needsConsent).toBe(false);
      expect(render.optionalConsent).toBe(false);
      expect(render.consentCheckError).toBeNull();
    }
    expect(mounted.value.consentChecked).toBe(false);
    expect(mounted.value.needsConsent).toBe(false);
    expect(mounted.value.optionalConsent).toBe(false);
    expect(mounted.value.consentCheckError).toBeNull();

    await settle(readB, { status: 'needs-consent' });

    expect(mounted.value.consentChecked).toBe(true);
    expect(mounted.value.needsConsent).toBe(true);
    expect(mounted.value.optionalConsent).toBe(false);

    mounted.unmount();
  });

  it('ignores a stale read from the previous account after the switch', async () => {
    const readA = deferred<{ status: 'accepted'; optional: boolean }>();
    const readB = deferred<{ status: 'accepted'; optional: boolean }>();
    mocks.checkConsentGate
      .mockImplementationOnce(() => readA.promise)
      .mockImplementationOnce(() => readB.promise);

    const mounted = await mountHook({ hasSession: true, accountUserId: 'user-a' });
    await mounted.rerender({ hasSession: true, accountUserId: 'user-b' });

    await settle(readA, { status: 'accepted', optional: true });

    expect(mounted.value.consentChecked).toBe(false);
    expect(mounted.value.optionalConsent).toBe(false);

    await settle(readB, { status: 'accepted', optional: false });

    expect(mounted.value.consentChecked).toBe(true);
    expect(mounted.value.optionalConsent).toBe(false);

    mounted.unmount();
  });

  it('lets a live change for the active account win over an older read', async () => {
    const readA = deferred<{ status: 'needs-consent' }>();
    mocks.checkConsentGate.mockImplementationOnce(() => readA.promise);

    const mounted = await mountHook({ hasSession: true, accountUserId: 'user-a' });

    await act(() => {
      mocks.emitConsentChange({ userId: 'user-b', hasAccepted: true, optional: true });
    });

    expect(mounted.value.consentChecked).toBe(false);

    await act(() => {
      mocks.emitConsentChange({ userId: 'user-a', hasAccepted: true, optional: true });
    });

    expect(mounted.value.consentChecked).toBe(true);
    expect(mounted.value.needsConsent).toBe(false);
    expect(mounted.value.optionalConsent).toBe(true);

    await settle(readA, { status: 'needs-consent' });

    expect(mounted.value.consentChecked).toBe(true);
    expect(mounted.value.needsConsent).toBe(false);
    expect(mounted.value.optionalConsent).toBe(true);

    await act(() => {
      mocks.emitConsentChange({ userId: 'user-a', hasAccepted: false, optional: false });
    });

    expect(mounted.value.consentChecked).toBe(true);
    expect(mounted.value.needsConsent).toBe(true);
    expect(mounted.value.optionalConsent).toBe(false);

    mounted.unmount();
  });

  it('reports read errors and retry clears the error and re-runs the read', async () => {
    const error = new Error('keychain unavailable');
    const retryRead = deferred<{ status: 'accepted'; optional: boolean }>();
    mocks.checkConsentGate
      .mockResolvedValueOnce({ status: 'error', error })
      .mockImplementationOnce(() => retryRead.promise);

    const mounted = await mountHook({ hasSession: true, accountUserId: 'user-a' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.checkConsentGate).toHaveBeenCalledTimes(1);
    expect(mocks.checkConsentGate).toHaveBeenLastCalledWith('user-a');
    expect(mounted.value.consentChecked).toBe(false);
    expect(mounted.value.needsConsent).toBe(false);
    expect(mounted.value.optionalConsent).toBe(false);
    expect(mounted.value.consentCheckError).toBe(error);
    expect(mocks.captureException).toHaveBeenCalledWith(error, {
      tags: { 'error.subsystem': 'consent', 'error.operation': 'read_decision' },
    });

    await act(() => {
      mounted.value.retry();
    });

    expect(mocks.checkConsentGate).toHaveBeenCalledTimes(2);
    expect(mounted.value.consentCheckError).toBeNull();
    expect(mounted.value.consentChecked).toBe(false);

    await settle(retryRead, { status: 'accepted', optional: false });

    expect(mounted.value.consentCheckError).toBeNull();
    expect(mounted.value.consentChecked).toBe(true);
    expect(mounted.value.needsConsent).toBe(false);

    mounted.unmount();
  });

  it('does not report a refused keychain interaction', async () => {
    const error = new Error('refused');
    mocks.isKeychainInteractionRefused.mockReturnValue(true);
    mocks.checkConsentGate.mockResolvedValueOnce({ status: 'error', error });

    const mounted = await mountHook({ hasSession: true, accountUserId: 'user-a' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mounted.value.consentCheckError).toBe(error);
    expect(mocks.captureException).not.toHaveBeenCalled();

    mounted.unmount();
  });
});
