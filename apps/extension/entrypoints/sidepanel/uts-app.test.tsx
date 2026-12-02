/* @vitest-environment jsdom */
/* eslint-disable jest/no-hooks, require-await, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title, vitest/prefer-expect-resolves, vitest/prefer-called-with, vitest/require-top-level-describe, max-lines, promise/prefer-await-to-callbacks -- The fixture mocks stand in for the panel's modules and each test drives one lifecycle transition. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import { UtsApp } from './uts-app';

const SUBJECT = 'subject-1';
const GRANT_1 = '11111111-1111-4111-8111-111111111111';
const GRANT_2 = '22222222-2222-4222-8222-222222222222';
const signedIn = (grantId: string, email = 'synthetic@example.test', recheckInMs = 10_000) => ({
  email,
  grantId,
  kind: 'signedIn',
  recheckAt: Date.now() + recheckInMs,
  subject: SUBJECT,
});
const deviceCodeToken = (userId: string): string => {
  /* The shape `generateApiToken` signs for a device-code extension token. */
  const payload = Buffer.from(
    JSON.stringify({ apiTokenPepper: 'pepper', kiloUserId: userId, version: 1 })
  ).toString('base64url');
  return `header.${payload}.signature`;
};
const opaqueToken = (): string => {
  const payload = Buffer.from(JSON.stringify({ unrelated: true })).toString('base64url');
  return `header.${payload}.signature`;
};

const state = vi.hoisted(() => ({
  channel: undefined as EventTarget | undefined,
  clearAccountScopedState:
    vi.fn<(queryClient?: unknown, subject?: string | null) => Promise<void>>(),
  clearStoredAuth: vi.fn<() => Promise<void>>(),
  failingRemovals: new Set<string>(),
  isolate: vi.fn<() => Promise<void>>(),
  loadStoredAuth: vi.fn<() => Promise<unknown>>(),
  lockNames: [] as string[],
  migrate: vi.fn<() => Promise<void>>(),
  nextChecks: [] as unknown[],
  session: undefined as unknown,
  signOutUts: vi.fn<(grant: string | null) => Promise<unknown>>(),
  storageValues: new Map<string, unknown>(),
  stored: undefined as unknown,
}));

vi.mock('#imports', () => ({
  browser: { identity: {} },
  storage: {
    getItem: (key: string) => Promise.resolve(state.storageValues.get(key)),
    removeItem: (key: string) => {
      if (state.failingRemovals.has(key)) {
        state.failingRemovals.delete(key);
        return Promise.reject(new Error('storage unavailable'));
      }
      state.storageValues.delete(key);
      return Promise.resolve();
    },
    removeItems: (keys: string[]) => {
      for (const key of keys) {
        state.storageValues.delete(key);
      }
      return Promise.resolve();
    },
    setItem: (key: string, value: unknown) => {
      state.storageValues.set(key, value);
      return Promise.resolve();
    },
    snapshot: () =>
      Promise.resolve(
        Object.fromEntries(
          [...state.storageValues].map(([key, value]) => [key.replace(/^local:/u, ''), value])
        )
      ),
  },
}));

vi.mock('@/src/shared/auth', () => ({
  clearStoredAuth: () => state.clearStoredAuth(),
  loadStoredAuth: state.loadStoredAuth,
}));

vi.mock('./account-state', () => ({
  clearAccountScopedState: (queryClient: unknown, subject: string | null) =>
    state.clearAccountScopedState(queryClient, subject),
}));

vi.mock('@/src/shared/account-storage', () => ({
  isolateAccountStorage: () => state.isolate(),
  migrateAccountStorage: () => state.migrate(),
}));

vi.mock('@/src/shared/uts-session-store', () => ({
  readSession: async () => state.stored,
  sessionChanges: () => {
    state.channel ??= new EventTarget();
    return state.channel;
  },
}));

vi.mock('@/src/shared/uts-session', () => ({
  checkUtsSession: async () => state.nextChecks.shift() ?? state.session,
  signInUts: async () => state.session,
  signOutUts: (_target: unknown, grant: string | null) => state.signOutUts(grant),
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

if (navigator.locks === undefined) {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, callback: () => Promise<unknown>) => {
        state.lockNames.push(name);
        return callback();
      },
    },
  });
}

const activeRecord = (grantId: string) => ({
  account: { grantId, subject: SUBJECT },
  keys: {},
  kind: 'active',
  refreshToken: 'refresh-token',
});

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
  state.failingRemovals = new Set();
  state.lockNames = [];
  state.clearAccountScopedState.mockReset();
  state.clearAccountScopedState.mockResolvedValue();
  state.clearStoredAuth.mockReset();
  state.clearStoredAuth.mockResolvedValue();
  state.loadStoredAuth.mockReset();
  state.loadStoredAuth.mockResolvedValue(null);
  state.isolate.mockReset();
  state.isolate.mockResolvedValue();
  state.migrate.mockReset();
  state.migrate.mockResolvedValue();
  state.nextChecks = [];
  state.session = signedIn(GRANT_1);
  state.signOutUts.mockReset();
  state.signOutUts.mockResolvedValue({ kind: 'signedOut' });
  state.storageValues.clear();
  state.stored = activeRecord(GRANT_1);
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
    state.clearAccountScopedState.mockReturnValue(settled.promise);
    state.nextChecks = [signedIn(GRANT_2, 'other@example.test')];
    state.stored = activeRecord(GRANT_2);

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
    await screen.findByRole('button', { name: 'Sign in' });
    const revocations = state.signOutUts.mock.calls.length;
    expect(revocations).toBe(1);
  });

  it('keeps a same-account reconnect’s data and establishes ownership without the legacy bearer', async () => {
    state.loadStoredAuth.mockResolvedValue({
      token: deviceCodeToken(SUBJECT),
      userEmail: 'legacy@example.test',
    });
    renderApp(true);

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(state.clearStoredAuth).toHaveBeenCalled();
    });
  });

  it('isolates, never deletes, data whose legacy owner cannot be identified', async () => {
    state.loadStoredAuth.mockResolvedValue({
      token: opaqueToken(),
      userEmail: 'legacy@example.test',
    });
    renderApp(true);

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
    const isolations = state.isolate.mock.calls.length;
    expect(isolations).toBe(1);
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
      state.nextChecks = [
        signedIn(GRANT_1),
        { canSignOut: true, kind: 'unavailable' },
        signedIn(GRANT_1),
      ];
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

  it('persists the sign-out intent with its grant and resumes it after a restart', async () => {
    const first = renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockRejectedValueOnce(new Error('storage unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('heading', { name: 'Signing out of Kilo' });

    expect(JSON.parse(String(state.storageValues.get('local:kiloAccountCleanup')))).toStrictEqual({
      grant: GRANT_1,
      mode: 'clear',
      reason: 'signout',
      subject: SUBJECT,
    });

    first.unmount();
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    renderApp();

    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(false);
    const revocations = state.signOutUts.mock.calls.length;
    expect(revocations).toBe(1);
  });

  it('never mounts on an account owner marker it cannot read', async () => {
    state.storageValues.set('local:kiloAccountOwner', 'not-json');

    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
  });

  it('runs one cleanup and one revocation when Retry is pressed during a cleanup', async () => {
    const settled = Promise.withResolvers<void>();
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockReturnValue(settled.promise);

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('heading', { name: 'Signing out of Kilo' });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    settled.resolve();
    await screen.findByRole('button', { name: 'Sign in' });
    const cleanups = state.clearAccountScopedState.mock.calls.length;
    const revocations = state.signOutUts.mock.calls.length;
    expect(cleanups).toBe(1);
    expect(revocations).toBe(1);
  });

  it('resumes the isolation itself when Retry follows a failed move', async () => {
    state.loadStoredAuth.mockResolvedValue({
      token: opaqueToken(),
      userEmail: 'legacy@example.test',
    });
    state.isolate.mockRejectedValueOnce(new Error('storage unavailable'));
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Switching Kilo accounts' })).toBeTruthy();
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    const isolations = state.isolate.mock.calls.length;
    expect(isolations).toBe(2);
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(state.clearStoredAuth).toHaveBeenCalled();
    });
  });

  it('keeps rechecking when the failure comes from the expiry timer', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now());
      state.nextChecks = [
        signedIn(GRANT_1, 'synthetic@example.test', 1000),
        { canSignOut: true, kind: 'unavailable' },
        signedIn(GRANT_1),
      ];
      renderApp();
      await vi.waitFor(() => {
        expect(screen.getByText('signed in as synthetic@example.test')).toBeTruthy();
      });

      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => {
        expect(state.nextChecks).toHaveLength(1);
      });
      expect(screen.getByText('signed in as synthetic@example.test')).toBeTruthy();

      await vi.advanceTimersByTimeAsync(31_000);
      await vi.waitFor(() => {
        expect(state.nextChecks).toHaveLength(0);
      });
      expect(screen.getByText('signed in as synthetic@example.test')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks on a cleanup marker it cannot read and never deletes it', async () => {
    state.storageValues.set('local:kiloAccountCleanup', 'not-json');
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(true);
    expect(state.nextChecks).toHaveLength(0);
  });

  it('keeps a rejected sign-out intent and retries it against the same grant', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.signOutUts.mockRejectedValueOnce(new Error('storage unavailable'));

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('heading', { name: 'Sign-out not confirmed' })).toBeTruthy();
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Retry sign-out' }));
    await screen.findByRole('button', { name: 'Sign in' });
    expect(state.signOutUts.mock.calls).toStrictEqual([[GRANT_1], [GRANT_1]]);
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(false);
  });

  it('fences a replayed isolation to the owner that started it', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_2, subject: SUBJECT })
    );
    state.storageValues.set(
      'local:kiloAccountCleanup',
      JSON.stringify({ grant: GRANT_1, label: 'old-owner', mode: 'isolate', reason: 'switch' })
    );
    renderApp();

    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy();
    const isolations = state.isolate.mock.calls.length;
    expect(isolations).toBe(0);
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(false);
  });

  it('does not mount when the isolation marker cannot be cleared', async () => {
    state.loadStoredAuth.mockResolvedValue({
      token: opaqueToken(),
      userEmail: 'legacy@example.test',
    });
    state.failingRemovals.add('local:kiloAccountCleanup');
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Switching Kilo accounts' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
  });

  it('serializes admission and cleanup on the shared stores lock', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('button', { name: 'Sign in' });

    expect(state.lockNames).toContain('kilo-account-stores');
    expect(state.lockNames.length).toBeGreaterThanOrEqual(2);
  });

  it('offers sign-out on a failed check only for the grant it can name', async () => {
    state.nextChecks = [{ canSignOut: true, kind: 'unavailable' }];
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('button', { name: 'Sign in' });
    expect(state.signOutUts.mock.calls).toStrictEqual([[GRANT_1]]);
    const subjects = state.clearAccountScopedState.mock.calls.map(call => call[1]);
    expect(subjects).toContain(SUBJECT);
  });

  it('withholds sign-out on a failed check when no grant can be named', async () => {
    state.stored = undefined;
    state.nextChecks = [{ canSignOut: true, kind: 'unavailable' }];
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

  it('drops an ended result for a grant another window already replaced', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.stored = activeRecord(GRANT_2);
    state.nextChecks = [{ kind: 'signedOut' }];

    state.channel?.dispatchEvent(new Event('message'));

    await waitFor(() => {
      expect(state.nextChecks).toHaveLength(0);
    });
    expect(screen.getByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
  });

  it('retries a stored revoking record’s revocation without local cleanup', async () => {
    state.session = { grantId: GRANT_1, kind: 'revocationPending' };
    state.stored = { grantId: GRANT_1, kind: 'revoking', refreshToken: 'refresh-token' };
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Sign-out not confirmed' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry sign-out' }));
    await screen.findByRole('button', { name: 'Sign in' });
    expect(state.signOutUts.mock.calls).toStrictEqual([[GRANT_1]]);
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
  });
});
