/* @vitest-environment jsdom */
/* eslint-disable jest/no-hooks, require-await, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title, vitest/prefer-expect-resolves, vitest/prefer-called-with, vitest/require-top-level-describe -- The fixture mocks stand in for the panel's modules, and each test resets their state. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import { UtsApp } from './uts-app';

const signedIn = (grantId: string, email = 'synthetic@example.test') => ({
  email,
  grantId,
  kind: 'signedIn',
  recheckAt: Date.now() + 600_000,
  subject: 'subject-1',
});

const state = vi.hoisted(() => ({
  channel: undefined as EventTarget | undefined,
  clearAccountScopedState: vi.fn<() => Promise<void>>(),
  clearStoredAuth: vi.fn<() => Promise<void>>(),
  nextChecks: [] as unknown[],
  session: undefined as unknown,
}));

vi.mock('#imports', () => ({
  browser: { identity: {} },
  storage: {},
}));

vi.mock('@/src/shared/auth', () => ({
  clearStoredAuth: () => state.clearStoredAuth(),
}));

vi.mock('./account-state', () => ({
  clearAccountScopedState: () => state.clearAccountScopedState(),
}));

vi.mock('@/src/shared/uts-session-store', () => ({
  sessionChanges: () => {
    state.channel ??= new EventTarget();
    return state.channel;
  },
}));

vi.mock('@/src/shared/uts-session', () => ({
  checkUtsSession: async () => {
    const next = state.nextChecks.shift();
    return next ?? state.session;
  },
  signInUts: async () => state.session,
  signOutUts: async () => ({ kind: 'signedOut' }),
}));

vi.mock('./auth-views', () => ({
  SignedInView: ({ auth, onSignOut }: { auth: { userEmail?: string }; onSignOut: () => void }) => (
    <div>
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
  state.nextChecks = [];
  state.session = signedIn('grant-1');
});

describe('UTS panel account state', () => {
  it('retires the legacy credential for a session a check confirmed', async () => {
    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    await waitFor(() => {
      expect(state.clearStoredAuth).toHaveBeenCalled();
    });
  });

  it('clears account-scoped data when the session expires', async () => {
    state.session = { kind: 'signedOut', reason: 'expired' };
    renderApp();

    expect(await screen.findByText('Sign in to Kilo')).toBeTruthy();
    await waitFor(() => {
      expect(state.clearAccountScopedState).toHaveBeenCalled();
    });
  });

  it('clears account-scoped data on sign-out', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() => {
      expect(state.clearAccountScopedState).toHaveBeenCalled();
    });
  });

  it('keeps the signed-in panel through a transient failure and clears nothing', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockClear();
    state.nextChecks = [{ canSignOut: true, kind: 'unavailable' }];

    state.channel?.dispatchEvent(new Event('message'));

    const settled = Promise.withResolvers<void>();
    setTimeout(settled.resolve, 20);
    await settled.promise;
    expect(screen.getByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(screen.queryByText('Session check failed')).toBeNull();
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
  });

  it('replaces the panel and clears data when another account signs in', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockClear();
    state.nextChecks = [signedIn('grant-2', 'other@example.test')];

    state.channel?.dispatchEvent(new Event('message'));

    expect(await screen.findByText('signed in as other@example.test')).toBeTruthy();
    await waitFor(() => {
      expect(state.clearAccountScopedState).toHaveBeenCalled();
    });
  });

  it('offers a reconnect, never a legacy sign-in, when the session is gone', async () => {
    state.session = { kind: 'signedOut' };
    renderApp(true);

    expect(await screen.findByRole('heading', { name: 'Reconnect to Kilo' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect to Kilo' }));
    expect(state.clearStoredAuth).not.toHaveBeenCalled();
  });
});
