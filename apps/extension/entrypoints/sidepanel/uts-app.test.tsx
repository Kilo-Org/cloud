/* @vitest-environment jsdom */
/* eslint-disable jest/no-hooks, require-await, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title, vitest/prefer-expect-resolves, vitest/prefer-called-with, vitest/require-top-level-describe, max-lines -- The fixture mocks stand in for the panel's modules and each test drives one lifecycle transition. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isolateAccountStorage } from '@/src/shared/account-storage';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import { UtsApp } from './uts-app';

const SUBJECT = 'subject-1';
const GRANT_1 = '11111111-1111-4111-8111-111111111111';
const GRANT_2 = '22222222-2222-4222-8222-222222222222';
const signedIn = (grantId: string, email = 'synthetic@example.test', subject = SUBJECT) => ({
  email,
  grantId,
  kind: 'signedIn',
  recheckAt: Date.now() + 10_000,
  subject,
});
const jwtWith = (userId: string): string => {
  const payload = Buffer.from(JSON.stringify({ user_id: userId })).toString('base64url');
  return `header.${payload}.signature`;
};

const state = vi.hoisted(() => ({
  channel: undefined as EventTarget | undefined,
  clearAccountScopedState: vi.fn<() => Promise<void>>(),
  clearStoredAuth: vi.fn<() => Promise<void>>(),
  loadStoredAuth: vi.fn<() => Promise<unknown>>(),
  nextChecks: [] as unknown[],
  session: undefined as unknown,
  signOutUts: vi.fn<() => Promise<unknown>>(),
  storageValues: new Map<string, unknown>(),
}));

vi.mock('#imports', () => ({
  browser: { identity: {} },
  storage: {
    getItem: (key: string) => Promise.resolve(state.storageValues.get(key)),
    removeItem: (key: string) => {
      state.storageValues.delete(key);
      return Promise.resolve();
    },
    setItem: (key: string, value: unknown) => {
      state.storageValues.set(key, value);
      return Promise.resolve();
    },
  },
}));

vi.mock('@/src/shared/auth', () => ({
  clearStoredAuth: () => state.clearStoredAuth(),
  loadStoredAuth: () => state.loadStoredAuth(),
}));

vi.mock('@/src/shared/account-state', () => ({
  clearAccountScopedState: () => state.clearAccountScopedState(),
}));

vi.mock('@/src/shared/account-storage', () => ({
  isolateAccountStorage: vi.fn(async () => {}),
}));

vi.mock('@/src/shared/uts-session-store', () => ({
  sessionChanges: () => {
    state.channel ??= new EventTarget();
    return state.channel;
  },
}));

vi.mock('@/src/shared/uts-session', () => ({
  checkUtsSession: async () => state.nextChecks.shift() ?? state.session,
  signInUts: async () => state.session,
  signOutUts: () => state.signOutUts(),
}));

vi.mock('./auth-views', () => ({
  SignedInView: ({ auth, onSignOut }: { auth: { userEmail?: string }; onSignOut: () => void }) => (
    <div data-testid="panel">
      {`signed in as ${auth.userEmail ?? 'unknown'}`}
      <button onClick={onSignOut} type="button">
        Sign out
      </button>
    </div>
  ),
}));

vi.mock('./auth-shell', () => ({
  Shell: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  ShellHeader: () => null,
}));

const renderApp = (legacyDetected = false) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <UtsApp legacyDetected={legacyDetected} target={UTS_TARGETS.production} />
    </QueryClientProvider>
  );
};

beforeEach(() => {
  state.channel = undefined;
  state.clearAccountScopedState.mockReset();
  state.clearAccountScopedState.mockResolvedValue();
  state.clearStoredAuth.mockReset();
  state.clearStoredAuth.mockResolvedValue();
  state.loadStoredAuth.mockReset();
  state.loadStoredAuth.mockResolvedValue(null);
  state.nextChecks = [];
  state.session = signedIn(GRANT_1);
  state.signOutUts.mockReset();
  state.signOutUts.mockResolvedValue({ kind: 'signedOut' });
  state.storageValues.clear();
});

describe('UTS panel account lifecycle', () => {
  it('mounts the grant-keyed panel for a confirmed session and retires the legacy token', async () => {
    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    await waitFor(() => {
      expect(state.clearStoredAuth).toHaveBeenCalled();
    });
  });

  it('unmounts the old panel before cleanup and mounts the new grant only afterwards', async () => {
    const settled = Promise.withResolvers<void>();
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    expect({ owner: String(state.storageValues.get('local:kiloAccountOwner')) }).toStrictEqual({
      owner: 'unreachable marker probe',
    });
    state.clearAccountScopedState.mockImplementation(() => settled.promise);
    state.nextChecks = [signedIn(GRANT_2, 'other@example.test')];

    state.channel?.dispatchEvent(new Event('message'));

    expect(await screen.findByRole('heading', { name: 'Switching Kilo accounts' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    settled.resolve();
    expect(await screen.findByText('signed in as other@example.test')).toBeTruthy();
  });

  it('keeps the barrier when storage cleanup fails during sign-out and revokes only after Retry', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockRejectedValueOnce(new Error('storage unavailable'));

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('heading', { name: 'Signing out of Kilo' })).toBeTruthy();
    expect(state.signOutUts).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await new Promise(resolve => {
      setTimeout(resolve, 30);
    });
    expect({
      cleanupCalls: state.clearAccountScopedState.mock.calls.length,
      signOutCalls: state.signOutUts.mock.calls.length,
    }).toStrictEqual({ cleanupCalls: -1, signOutCalls: -1 });
  });

  it('keeps a same-account reconnect’s data and establishes ownership without the legacy bearer', async () => {
    state.loadStoredAuth.mockResolvedValue({ token: jwtWith(SUBJECT), userEmail: 'legacy@example.test' });
    renderApp(true);

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(state.clearStoredAuth).toHaveBeenCalled();
    });
  });

  it('isolates, never deletes, data whose legacy owner cannot be identified', async () => {
    state.loadStoredAuth.mockResolvedValue({ token: 'not-a-jwt', userEmail: 'legacy@example.test' });
    renderApp(true);

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
    expect(vi.mocked(isolateAccountStorage)).toHaveBeenCalled();
  });

  it('retries a pending legacy retirement after a same-grant check', async () => {
    state.clearStoredAuth.mockRejectedValueOnce(new Error('storage unavailable'));
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    expect(state.storageValues.get('local:kiloLegacyRetirement')).toBe(true);
    state.clearStoredAuth.mockClear();
    state.nextChecks = [signedIn(GRANT_1)];

    state.channel?.dispatchEvent(new Event('message'));

    await waitFor(() => {
      expect(state.clearStoredAuth).toHaveBeenCalled();
    });
  });

  it('keeps the working panel through a transient failure and schedules another check', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now());
      state.nextChecks = [signedIn(GRANT_1), { canSignOut: true, kind: 'unavailable' }, signedIn(GRANT_1)];
      renderApp();
      await vi.waitFor(() => {
        expect(screen.getByText('signed in as synthetic@example.test')).toBeTruthy();
      });

      state.channel?.dispatchEvent(new Event('message'));
      await vi.waitFor(() => {
        expect(state.nextChecks).toHaveLength(1);
      });
      await vi.advanceTimersByTimeAsync(31_000);
      await vi.waitFor(() => {
        expect(state.nextChecks).toHaveLength(0);
      });
      expect(screen.getByText('signed in as synthetic@example.test')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
