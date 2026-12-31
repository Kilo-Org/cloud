/* @vitest-environment jsdom */
/* eslint-disable jest/no-hooks, require-await, vitest/max-expects, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title, vitest/prefer-expect-resolves, vitest/prefer-called-with, vitest/require-top-level-describe, max-lines, promise/prefer-await-to-callbacks -- The fixture mocks stand in for the panel's modules and each test drives one lifecycle transition, including retired-credential retry cases that assert the guarded storage state before and after Retry together. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_MIGRATION_KEY } from '@/src/shared/account-lifecycle';
import { accountScope } from '@/src/shared/account-scope';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import {
  clearPerConversationAtoms,
  remoteMcpHydratedAtom,
  remoteMcpStoreAtom,
} from './agent-chat-atoms';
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

const state = vi.hoisted(() => ({
  channel: undefined as EventTarget | undefined,
  clearAccountScopedMemory: vi.fn<(queryClient?: unknown) => Promise<void>>(),
  clearAccountScopedState:
    vi.fn<(queryClient?: unknown, subject?: string | null) => Promise<void>>(),
  corrupt: false,
  failingGets: new Set<string>(),
  failingRemovals: new Set<string>(),
  failingSets: new Set<string>(),
  heldLocks: new Set<string>(),
  lockNames: [] as string[],
  migrate: vi.fn<() => Promise<void>>(),
  nextChecks: [] as unknown[],
  onLockReleased: undefined as ((name: string) => void) | undefined,
  ops: [] as string[],
  quarantine: vi.fn<() => Promise<void>>(),
  retireOrgSessions: vi.fn<() => Promise<void>>(),
  revokeOrgSessions: vi.fn<() => Promise<void>>(),
  session: undefined as unknown,
  signOutUts: vi.fn<(grant: string | null) => Promise<unknown>>(),
  snapshotCalls: 0,
  storageValues: new Map<string, unknown>(),
  stored: undefined as unknown,
  writeSession: vi.fn<() => Promise<void>>(),
}));

vi.mock('#imports', () => ({
  browser: { identity: {} },
  storage: {
    getItem: (key: string) => {
      if (state.failingGets.has(key)) {
        state.failingGets.delete(key);
        return Promise.reject(new Error('storage unavailable'));
      }
      return Promise.resolve(state.storageValues.get(key));
    },
    removeItem: (key: string) => {
      state.ops.push(`remove:${key}`);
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
      state.ops.push(`set:${key}`);
      if (state.failingSets.has(key)) {
        state.failingSets.delete(key);
        return Promise.reject(new Error('storage unavailable'));
      }
      state.storageValues.set(key, value);
      return Promise.resolve();
    },
    snapshot: () => {
      state.snapshotCalls += 1;
      return Promise.resolve(
        Object.fromEntries(
          [...state.storageValues].map(([key, value]) => [key.replace(/^local:/u, ''), value])
        )
      );
    },
  },
}));

vi.mock('./account-state', () => ({
  clearAccountScopedMemory: (queryClient: unknown) => state.clearAccountScopedMemory(queryClient),
  clearAccountScopedState: (queryClient: unknown, subject: string | null) =>
    state.clearAccountScopedState(queryClient, subject),
}));

vi.mock('@/src/shared/account-storage', () => ({
  LEGACY_ACCOUNT_FENCE_KEY: 'local:kiloLegacyAccountFence',
  RETIRED_AUTH_STORAGE_KEY: 'local:kiloAuth',
  migrateAccountStorage: () => state.migrate(),
  quarantineAccountStorage: () => state.quarantine(),
}));

vi.mock('@/src/shared/uts-org-session', () => ({
  retireUtsOrgSessions: () => state.retireOrgSessions(),
  revokeRetiredUtsOrgSessions: () => state.revokeOrgSessions(),
}));

vi.mock('@/src/shared/uts-session-store', () => ({
  isStoredSessionCorrupt: async () => state.corrupt,
  readSession: async () => state.stored,
  sessionChanges: () => {
    state.channel ??= new EventTarget();
    return state.channel;
  },
  utsSessionStore: (environment: string) => `kilo-uts-account-${environment}`,
  writeSession: () => state.writeSession(),
}));

vi.mock('@/src/shared/uts-session', () => ({
  checkUtsSession: async () => state.nextChecks.shift() ?? state.session,
  signInUts: async () => state.session,
  signOutUts: (_target: unknown, grant: string | null) => state.signOutUts(grant),
}));

vi.mock('./auth-views', () => ({
  SignedInView: ({ auth, onSignOut }: { auth: { email?: string }; onSignOut: () => void }) => (
    <div data-testid="panel">
      {`signed in as ${auth.email ?? 'unknown'}`}
      <button onClick={onSignOut} type="button">
        Sign out
      </button>
    </div>
  ),
}));

vi.mock('./auth-shell', () => ({
  Shell: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  ShellHeader: () => null,
  SignedOutHeaderActions: () => null,
}));

Object.defineProperty(navigator, 'locks', {
  configurable: true,
  value: {
    request: async (name: string, callback: () => Promise<unknown>) => {
      state.lockNames.push(name);
      state.heldLocks.add(name);
      try {
        return await callback();
      } finally {
        state.heldLocks.delete(name);
        state.onLockReleased?.(name);
      }
    },
  },
});

const activeRecord = (grantId: string) => ({
  account: { grantId, subject: SUBJECT },
  keys: {},
  kind: 'active',
  refreshToken: 'refresh-token',
});

const startCleanupOnStoresLockRelease = (): ((name: string) => void) => {
  let released = false;
  return name => {
    if (name !== 'kilo-account-stores' || released) {
      return;
    }
    released = true;
    state.storageValues.set(
      'local:kiloAccountCleanup',
      JSON.stringify({ grant: GRANT_1, reason: 'signout', subject: SUBJECT })
    );
  };
};

const renderApp = () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <UtsApp target={UTS_TARGETS.production} />
    </QueryClientProvider>
  );
};

beforeEach(() => {
  state.channel = undefined;
  state.corrupt = false;
  state.failingGets = new Set();
  state.failingRemovals = new Set();
  state.failingSets = new Set();
  state.heldLocks = new Set();
  state.lockNames = [];
  state.ops = [];
  state.clearAccountScopedMemory.mockReset();
  state.clearAccountScopedMemory.mockImplementation(async () => {
    clearPerConversationAtoms();
  });
  state.clearAccountScopedState.mockReset();
  state.clearAccountScopedState.mockResolvedValue();
  state.migrate.mockReset();
  state.migrate.mockResolvedValue();
  state.nextChecks = [];
  state.onLockReleased = undefined;
  state.quarantine.mockReset();
  state.quarantine.mockResolvedValue();
  state.retireOrgSessions.mockReset();
  state.retireOrgSessions.mockResolvedValue();
  state.revokeOrgSessions.mockReset();
  state.revokeOrgSessions.mockResolvedValue();
  state.session = signedIn(GRANT_1);
  state.signOutUts.mockReset();
  state.signOutUts.mockResolvedValue({ kind: 'signedOut' });
  state.snapshotCalls = 0;
  state.storageValues.clear();
  state.stored = activeRecord(GRANT_1);
  state.writeSession.mockReset();
  state.writeSession.mockResolvedValue();
});

describe('UTS panel account lifecycle', () => {
  it('does not stay stuck checking when another tab starts cleanup during resume', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    state.onLockReleased = startCleanupOnStoresLockRelease();
    renderApp();

    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
    expect(state.lockNames.length).toBeGreaterThanOrEqual(2);
  });

  it('writes nothing when no retired credential exists', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;

    renderApp();

    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
    expect(state.ops).toStrictEqual([]);
    expect(state.storageValues.has('local:kiloLegacyAccountFence')).toBe(false);
  });

  it('writes nothing when the retired credential is null', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    state.storageValues.set('local:kiloAuth', null);

    renderApp();

    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
    expect(state.ops).toStrictEqual([]);
    expect(state.storageValues.has('local:kiloLegacyAccountFence')).toBe(false);
    expect(state.storageValues.has('local:kiloAuth')).toBe(true);
  });

  it('fences an older device-code account before removing its credential', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    state.storageValues.set('local:kiloAuth', { token: 'token-1' });

    renderApp();

    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
    expect(state.ops).toStrictEqual(['set:local:kiloLegacyAccountFence', 'remove:local:kiloAuth']);
    expect(state.storageValues.get('local:kiloLegacyAccountFence')).toBe(true);
    expect(state.storageValues.has('local:kiloAuth')).toBe(false);
  });

  it('retries retired-credential cleanup when the credential cannot be read', async () => {
    state.storageValues.set('local:kiloAuth', { token: 'token-1' });
    state.failingGets.add('local:kiloAuth');

    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    expect(state.ops).toStrictEqual([]);
    expect(state.storageValues.has('local:kiloAuth')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.storageValues.has('local:kiloAuth')).toBe(false);
    expect(state.storageValues.has('local:kiloLegacyAccountFence')).toBe(false);
    expect(state.quarantine).toHaveBeenCalled();
  });

  it('keeps the retired credential when its ownership fence cannot be written', async () => {
    state.storageValues.set('local:kiloAuth', { token: 'token-1' });
    state.failingSets.add('local:kiloLegacyAccountFence');

    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    expect(state.ops).toStrictEqual(['set:local:kiloLegacyAccountFence']);
    expect(state.storageValues.has('local:kiloAuth')).toBe(true);
    expect(state.storageValues.has('local:kiloLegacyAccountFence')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.storageValues.has('local:kiloAuth')).toBe(false);
    expect(state.storageValues.has('local:kiloLegacyAccountFence')).toBe(false);
  });

  it('retries retired-credential cleanup when its removal fails', async () => {
    state.storageValues.set('local:kiloAuth', { token: 'token-1' });
    state.failingRemovals.add('local:kiloAuth');

    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    expect(state.ops).toStrictEqual(['set:local:kiloLegacyAccountFence', 'remove:local:kiloAuth']);
    expect(state.storageValues.has('local:kiloAuth')).toBe(true);
    expect(state.storageValues.get('local:kiloLegacyAccountFence')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.storageValues.has('local:kiloAuth')).toBe(false);
    expect(state.storageValues.has('local:kiloLegacyAccountFence')).toBe(false);
  });

  it('mounts the grant-keyed panel for a confirmed session', async () => {
    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
  });

  it('resets shared remote MCP state when switching grants without a cleanup barrier', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    const store = getDefaultStore();
    store.set(remoteMcpStoreAtom, {
      servers: [
        {
          allowInSafeMode: false,
          auth: { token: 'account-a-token', type: 'bearer' },
          cachedTools: [],
          displayName: 'Account A server',
          enabled: true,
          id: 'server-a',
          slug: 'server-a',
          status: 'connected',
          url: 'https://mcp.example.test',
        },
      ],
    });
    store.set(remoteMcpHydratedAtom, true);
    state.nextChecks = [signedIn(GRANT_2, 'other@example.test')];
    state.stored = activeRecord(GRANT_2);
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_2, subject: SUBJECT })
    );

    state.channel?.dispatchEvent(new Event('message'));

    expect(await screen.findByText('signed in as other@example.test')).toBeTruthy();
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
    expect(state.clearAccountScopedMemory).toHaveBeenCalled();
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
    expect(store.get(remoteMcpHydratedAtom)).toBe(false);
  });

  it('clears account-scoped memory when re-admitting after a signed-in panel left without cleanup', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    const store = getDefaultStore();
    store.set(remoteMcpStoreAtom, {
      servers: [
        {
          allowInSafeMode: false,
          auth: { token: 'account-a-token', type: 'bearer' },
          cachedTools: [],
          displayName: 'Account A server',
          enabled: true,
          id: 'server-a',
          slug: 'server-a',
          status: 'connected',
          url: 'https://mcp.example.test',
        },
      ],
    });
    store.set(remoteMcpHydratedAtom, true);
    state.nextChecks = [{ canSignOut: false, kind: 'unavailable', storage: 'unreadable' }];

    state.channel?.dispatchEvent(new Event('message'));

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    state.nextChecks = [signedIn(GRANT_1)];
    state.stored = activeRecord(GRANT_1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.clearAccountScopedMemory).toHaveBeenCalled();
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
    expect(store.get(remoteMcpHydratedAtom)).toBe(false);
  });

  it('unmounts the old panel and advances the account scope before resetting memory on a barrierless switch', async () => {
    const resetStarted = Promise.withResolvers<void>();
    const releaseReset = Promise.withResolvers<void>();
    let scopeDuringReset: string | null = null;
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedMemory.mockImplementation(async () => {
      scopeDuringReset = accountScope();
      resetStarted.resolve();
      await releaseReset.promise;
      clearPerConversationAtoms();
    });
    state.nextChecks = [signedIn(GRANT_2, 'other@example.test')];
    state.stored = activeRecord(GRANT_2);
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_2, subject: SUBJECT })
    );

    state.channel?.dispatchEvent(new Event('message'));
    await resetStarted.promise;

    expect(scopeDuringReset).toBeNull();
    await waitFor(() => {
      expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    });
    releaseReset.resolve();
    expect(await screen.findByText('signed in as other@example.test')).toBeTruthy();
  });

  it('unmounts the old panel before cleanup and mounts the new grant only afterwards', async () => {
    const settled = Promise.withResolvers<void>();
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockReturnValue(settled.promise);
    state.nextChecks = [signedIn(GRANT_2, 'other@example.test')];
    state.stored = activeRecord(GRANT_2);

    state.channel?.dispatchEvent(new Event('message'));

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('Switching Kilo accounts');
    expect(status.textContent).toContain("Removing the previous account's data before switching.");
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    settled.resolve();
    expect(await screen.findByText('signed in as other@example.test')).toBeTruthy();
  });

  it('keeps the barrier when storage cleanup fails during sign-out and revokes only after Retry', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockRejectedValueOnce(new Error('storage unavailable'));

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Signing out of Kilo');
    expect(state.signOutUts).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: 'Sign in with Kilo' });
    const revocations = state.signOutUts.mock.calls.length;
    expect(revocations).toBe(1);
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
    await screen.findByRole('button', { name: 'Retry' });

    expect(JSON.parse(String(state.storageValues.get('local:kiloAccountCleanup')))).toStrictEqual({
      grant: GRANT_1,
      reason: 'signout',
      subject: SUBJECT,
    });

    first.unmount();
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    renderApp();

    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(false);
    const revocations = state.signOutUts.mock.calls.length;
    expect(revocations).toBe(1);
  });

  it('skips migration when the account owner already matches the active grant', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_1, subject: SUBJECT })
    );
    state.storageValues.set('local:kiloAgentDrafts:subject-1', { draft: true });
    state.storageValues.set('local:kiloAgentConversationItem:subject-1::conversation-1', {
      events: [],
    });

    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.migrate).not.toHaveBeenCalled();
  });

  it('migrates legacy unkeyed conversation items even when the account owner already matches', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_1, subject: SUBJECT })
    );
    state.storageValues.set('local:kiloAgentConversationItem::conversation-1', { events: [] });

    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    // eslint-disable-next-line vitest/prefer-called-times -- conflicting rules require the explicit count form
    expect(state.migrate).toHaveBeenCalledOnce();
  });

  it('migrates legacy unkeyed workflow items even when the account owner already matches', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_1, subject: SUBJECT })
    );
    state.storageValues.set('local:kiloAgentWorkflowItem::workflow-1', { id: 'workflow-1' });

    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    // eslint-disable-next-line vitest/prefer-called-times -- conflicting rules require the explicit count form
    expect(state.migrate).toHaveBeenCalledOnce();
  });

  it('skips the local snapshot once migration is complete for the matching account', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_1, subject: SUBJECT })
    );

    const first = renderApp();
    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.snapshotCalls).toBe(1);
    expect(state.migrate).not.toHaveBeenCalled();
    expect(state.storageValues.has(ACCOUNT_MIGRATION_KEY)).toBe(true);
    first.unmount();

    state.snapshotCalls = 0;
    renderApp();
    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.snapshotCalls).toBe(0);
    expect(state.migrate).not.toHaveBeenCalled();
  });

  it('rescans and replaces an unreadable migration marker when the owner matches', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_1, subject: SUBJECT })
    );
    state.storageValues.set(ACCOUNT_MIGRATION_KEY, 'not-json');

    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.snapshotCalls).toBe(1);
    expect(state.migrate).not.toHaveBeenCalled();
    expect(state.storageValues.get(ACCOUNT_MIGRATION_KEY)).not.toBe('not-json');
  });

  it('retries admission when the migration marker cannot be read', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_1, subject: SUBJECT })
    );
    state.failingGets.add(ACCOUNT_MIGRATION_KEY);

    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
  });

  it('migrates legacy unkeyed stores even when the account owner already matches', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_1, subject: SUBJECT })
    );
    state.storageValues.set('local:kiloAgentDrafts', { draft: true });

    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    // eslint-disable-next-line vitest/prefer-called-times -- conflicting rules require the explicit count form
    expect(state.migrate).toHaveBeenCalledOnce();
  });

  it('migrates unowned stores on first admission without an owner marker', async () => {
    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    // eslint-disable-next-line vitest/prefer-called-times -- conflicting rules require the explicit count form
    expect(state.migrate).toHaveBeenCalledOnce();
  });

  it('migrates a matching fenced owner and removes the fence', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_1, subject: SUBJECT })
    );
    state.storageValues.set('local:kiloLegacyAccountFence', true);

    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    // eslint-disable-next-line vitest/prefer-called-times -- conflicting rules require the explicit count form
    expect(state.migrate).toHaveBeenCalledOnce();
    expect(state.quarantine).not.toHaveBeenCalled();
    expect(state.storageValues.has('local:kiloLegacyAccountFence')).toBe(false);
  });

  it('never mounts on an account owner marker it cannot read', async () => {
    state.storageValues.set('local:kiloAccountOwner', 'not-json');

    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
  });

  it('hides Retry during an in-progress cleanup and ignores concurrent session changes', async () => {
    const settled = Promise.withResolvers<void>();
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockRejectedValueOnce(new Error('storage unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });

    state.clearAccountScopedState.mockReturnValueOnce(settled.promise);
    fireEvent.click(retry);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });
    state.channel?.dispatchEvent(new Event('message'));

    settled.resolve();
    await screen.findByRole('button', { name: 'Sign in with Kilo' });
    const cleanups = state.clearAccountScopedState.mock.calls.length;
    const revocations = state.signOutUts.mock.calls.length;
    expect(cleanups).toBe(2);
    expect(revocations).toBe(1);
  });

  it('runs one revocation when Retry sign-out is pressed while one is in flight', async () => {
    const settled = Promise.withResolvers<unknown>();
    state.session = { grantId: GRANT_1, kind: 'revocationPending' };
    state.stored = { grantId: GRANT_1, kind: 'revoking', refreshToken: 'refresh-token' };
    state.signOutUts.mockReturnValue(settled.promise);
    renderApp();
    await screen.findByRole('heading', { name: 'Sign-out not confirmed' });

    fireEvent.click(screen.getByRole('button', { name: 'Retry sign-out' }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry sign-out' }));

    settled.resolve({ kind: 'signedOut' });
    await screen.findByRole('button', { name: 'Sign in with Kilo' });
    expect(state.signOutUts).toHaveBeenCalledExactlyOnceWith(GRANT_1);
  });

  it('cleans a previous owner’s stores before mounting the new grant', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_2, subject: 'subject-2' })
    );

    renderApp();

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    expect(state.clearAccountScopedState.mock.calls.at(-1)?.[1]).toBe('subject-2');
    expect(state.storageValues.has('local:kiloAccountOwner')).toBe(true);
  });

  it('keeps the switch barrier and mounts only once Retry finishes a failed removal', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_2, subject: 'subject-2' })
    );
    state.clearAccountScopedState.mockRejectedValueOnce(new Error('storage unavailable'));

    renderApp();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Switching Kilo accounts');
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
  });

  it('does not mount when the cleanup marker cannot be cleared', async () => {
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_2, subject: 'subject-2' })
    );
    state.failingRemovals.add('local:kiloAccountCleanup');
    renderApp();

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Switching Kilo accounts');
    expect(screen.queryByText('signed in as synthetic@example.test')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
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
    const lockHeldAtRetry: boolean[] = [];
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.signOutUts
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockImplementationOnce(() => {
        lockHeldAtRetry.push(state.heldLocks.has('kilo-account-stores'));
        return Promise.resolve({ kind: 'signedOut' });
      });

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('heading', { name: 'Sign-out not confirmed' })).toBeTruthy();
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Retry sign-out' }));
    await screen.findByRole('button', { name: 'Sign in with Kilo' });
    expect(lockHeldAtRetry).toStrictEqual([false]);
    expect(state.signOutUts.mock.calls).toStrictEqual([[GRANT_1], [GRANT_1]]);
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(false);
  });

  it('fences a replayed cleanup to the owner that started it', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_2, subject: SUBJECT })
    );
    state.storageValues.set(
      'local:kiloAccountCleanup',
      JSON.stringify({ grant: GRANT_1, reason: 'switch' })
    );
    renderApp();

    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(false);
  });

  it('serializes admission and cleanup on the shared stores lock', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('button', { name: 'Sign in with Kilo' });

    expect(state.lockNames).toContain('kilo-account-stores');
    expect(state.lockNames.length).toBeGreaterThanOrEqual(2);
  });

  it('shares one remote sign-out between panels that resume the same intent', async () => {
    const settled = Promise.withResolvers<unknown>();
    state.session = { kind: 'signedOut' };
    state.stored = { grantId: GRANT_1, kind: 'revoking', refreshToken: 'refresh-token' };
    state.storageValues.set(
      'local:kiloAccountCleanup',
      JSON.stringify({ grant: GRANT_1, reason: 'signout', subject: SUBJECT })
    );
    state.signOutUts.mockReturnValue(settled.promise);

    const first = renderApp();
    await waitFor(() => {
      expect(state.signOutUts).toHaveBeenCalledExactlyOnceWith(GRANT_1);
    });
    const second = renderApp();
    await waitFor(() => {
      expect(state.clearAccountScopedState).toHaveBeenCalledTimes(2);
    });
    expect(state.signOutUts).toHaveBeenCalledExactlyOnceWith(GRANT_1);

    settled.resolve({ kind: 'signedOut' });
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Sign in with Kilo' })).toHaveLength(2);
    });
    first.unmount();
    second.unmount();
  });

  it('releases the stores lock while explicit sign-out revocation is in flight', async () => {
    const settled = Promise.withResolvers<unknown>();
    const lockHeldAtCleanup: boolean[] = [];
    const lockHeldAtRevoke: boolean[] = [];
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.clearAccountScopedState.mockImplementation(() => {
      lockHeldAtCleanup.push(state.heldLocks.has('kilo-account-stores'));
      return Promise.resolve();
    });
    state.signOutUts.mockImplementation(() => {
      lockHeldAtRevoke.push(state.heldLocks.has('kilo-account-stores'));
      return settled.promise;
    });

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() => {
      expect(state.signOutUts).toHaveBeenCalledExactlyOnceWith(GRANT_1);
    });
    expect(lockHeldAtCleanup).toStrictEqual([true]);
    expect(lockHeldAtRevoke).toStrictEqual([false]);
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(true);
    settled.resolve({ kind: 'signedOut' });
    await screen.findByRole('button', { name: 'Sign in with Kilo' });
    expect(state.storageValues.has('local:kiloAccountCleanup')).toBe(false);
  });

  it('releases the stores lock while Retry sign-out revocation is in flight', async () => {
    const settled = Promise.withResolvers<unknown>();
    const lockHeldAtRevoke: boolean[] = [];
    state.session = { grantId: GRANT_1, kind: 'revocationPending' };
    state.stored = { grantId: GRANT_1, kind: 'revoking', refreshToken: 'refresh-token' };
    state.signOutUts.mockImplementation(() => {
      lockHeldAtRevoke.push(state.heldLocks.has('kilo-account-stores'));
      return settled.promise;
    });
    renderApp();
    await screen.findByRole('heading', { name: 'Sign-out not confirmed' });

    fireEvent.click(screen.getByRole('button', { name: 'Retry sign-out' }));

    await waitFor(() => {
      expect(state.signOutUts).toHaveBeenCalledExactlyOnceWith(GRANT_1);
    });
    expect(lockHeldAtRevoke).toStrictEqual([false]);
    settled.resolve({ kind: 'signedOut' });
    await screen.findByRole('button', { name: 'Sign in with Kilo' });
  });

  it('completes sign-out and releases the stores lock while org revocation is pending', async () => {
    const pending = Promise.withResolvers<void>();
    const lockHeldAtRevoke: boolean[] = [];
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.revokeOrgSessions.mockImplementation(() => {
      lockHeldAtRevoke.push(state.heldLocks.has('kilo-account-stores'));
      return pending.promise;
    });

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
    expect(state.revokeOrgSessions).toHaveBeenCalled();
    expect(lockHeldAtRevoke).toStrictEqual([false]);
    pending.resolve();
  });

  it('completes an account switch and releases the stores lock while org revocation is pending', async () => {
    const pending = Promise.withResolvers<void>();
    const lockHeldAtRevoke: boolean[] = [];
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.revokeOrgSessions.mockImplementation(() => {
      lockHeldAtRevoke.push(state.heldLocks.has('kilo-account-stores'));
      return pending.promise;
    });
    state.storageValues.set(
      'local:kiloAccountOwner',
      JSON.stringify({ grantId: GRANT_1, subject: SUBJECT })
    );
    state.nextChecks = [signedIn(GRANT_2, 'other@example.test')];
    state.stored = activeRecord(GRANT_2);

    state.channel?.dispatchEvent(new Event('message'));

    expect(await screen.findByText('signed in as other@example.test')).toBeTruthy();
    expect(state.revokeOrgSessions).toHaveBeenCalled();
    expect(lockHeldAtRevoke).toStrictEqual([false]);
    pending.resolve();
  });

  it('offers Retry and Reset on an unreadable credential store instead of a stuck check', async () => {
    state.nextChecks = [
      { canSignOut: false, kind: 'unavailable', storage: 'unreadable' },
      { kind: 'signedOut' },
    ];
    state.corrupt = true;
    state.stored = undefined;
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));

    await vi.waitFor(() => {
      expect(state.writeSession).toHaveBeenCalled();
    });
    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
  });

  it('does not clear a session Reset re-reads as intact', async () => {
    state.nextChecks = [
      { canSignOut: false, kind: 'unavailable', storage: 'unreadable' },
      { kind: 'signedOut' },
    ];
    state.stored = undefined;
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));

    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
    expect(state.writeSession).not.toHaveBeenCalled();
  });

  it('completes local sign-out when the organization revocation fails', async () => {
    renderApp();
    await screen.findByText('signed in as synthetic@example.test');
    state.revokeOrgSessions.mockRejectedValueOnce(new Error('issuer unavailable'));

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
    expect(state.signOutUts).toHaveBeenCalledExactlyOnceWith(GRANT_1);
    expect(state.revokeOrgSessions).toHaveBeenCalled();
  });

  it('offers sign-out on a failed check only for the grant it can name', async () => {
    state.nextChecks = [{ canSignOut: true, kind: 'unavailable' }];
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('button', { name: 'Sign in with Kilo' });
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
    await screen.findByRole('button', { name: 'Sign in with Kilo' });
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
  });

  it('retries a stored revoking record without a grant id', async () => {
    state.session = { grantId: null, kind: 'revocationPending' };
    state.stored = { grantId: null, kind: 'revoking', refreshToken: 'refresh-token' };
    renderApp();

    expect(await screen.findByRole('heading', { name: 'Sign-out not confirmed' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry sign-out' }));
    await screen.findByRole('button', { name: 'Sign in with Kilo' });
    expect(state.signOutUts.mock.calls).toStrictEqual([[null]]);
    expect(state.clearAccountScopedState).not.toHaveBeenCalled();
  });

  it('frames the resting signed-out flow in a raised card with one primary sign-in action', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    renderApp();

    const heading = await screen.findByRole('heading', { name: 'Sign in to Kilo' });
    const card = screen.getByRole('region', { name: 'Sign in to Kilo' });
    expect(heading).toBeTruthy();
    expect(heading.className).toContain('type-title');
    expect(card.className).toContain('bg-surface-raised');
    expect(card.className).toContain('border-border');
    expect(card.className).toContain('rounded-xl');
    expect(card.className).toContain('p-6');
    expect(card.className).toContain('max-w-[400px]');
    expect(card.className).not.toContain('max-w-[360px]');
    expect(card.className).not.toContain('max-w-sm');
    const scrollContainer = card.parentElement;
    expect(scrollContainer?.className).toContain('overflow-y-auto');
    expect(scrollContainer?.className).toContain('px-4');
    expect(scrollContainer?.className).toContain('pt-4');
    expect(scrollContainer?.className).toContain('pb-10');
    expect(scrollContainer?.className).toContain('sm:px-6');
    expect(scrollContainer?.className).toContain('sm:pt-6');
    expect(scrollContainer?.className).toContain('sm:pb-12');
    expect(card.className).toContain('m-auto');
    expect(screen.queryByText('Kilo browser extension')).toBeNull();
    expect(
      screen.getByText(
        'Inspect the active tab, run approval-gated workflows, and continue in Cloud Agent sessions.'
      )
    ).toBeTruthy();

    const signIn = screen.getByRole('button', { name: 'Sign in with Kilo' });
    expect(signIn.className).toContain('bg-brand-primary');
    expect(signIn.className).toContain('text-brand-primary-foreground');
    expect(signIn.className).toContain('hover:bg-brand-primary-hover');
    expect(signIn.className).toContain('min-h-11');
    expect(signIn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(signIn.querySelector('svg')?.getAttribute('class')).toContain('size-4');
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('Sign in to Kilo');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows onboarding capabilities and the browser sign-in expectation outside the live region', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    renderApp();

    await screen.findByRole('heading', { name: 'Sign in to Kilo' });
    const cues = screen.getByRole('list', { name: 'Kilo browser capabilities' });
    expect(cues.className).toContain('gap-3');
    const capabilityBand = cues.parentElement;
    expect(capabilityBand?.className).toContain('bg-surface-inset');
    expect(capabilityBand?.className).toContain('border-y');
    expect(capabilityBand?.className).toContain('border-border');
    expect(capabilityBand?.className).toContain('-mx-6');
    expect(capabilityBand?.className).toContain('px-6');
    expect(capabilityBand?.className).toContain('py-4');
    expect(capabilityBand?.className).not.toContain('rounded');
    expect(screen.getByText('What you can do').className).toContain('type-eyebrow');
    expect(cues.querySelectorAll('li')).toHaveLength(3);
    expect(cues.textContent).toContain('Inspect the active tab in safe read-only mode');
    expect(cues.textContent).toContain('Run reusable site workflows with approval');
    expect(cues.textContent).toContain('Switch between browser chat and Cloud Agent sessions');
    expect(
      Array.from(cues.querySelectorAll('svg'), icon => icon.getAttribute('aria-hidden'))
    ).toStrictEqual(['true', 'true', 'true']);
    expect(cues.querySelectorAll('li > svg')).toHaveLength(3);
    expect(
      Array.from(cues.querySelectorAll('li > svg'), icon =>
        icon.classList.contains('text-foreground')
      )
    ).toStrictEqual([true, true, true]);
    expect(cues.closest('[role="status"]')).toBeNull();
    expect(capabilityBand?.closest('[role="status"]')).toBeNull();

    const expectation = screen.getByText(
      'Sign-in opens a browser window and returns you to the side panel when complete.'
    );
    expect(expectation.closest('[role="status"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in with Kilo' }).textContent).toBe(
      'Sign in with Kilo'
    );
  });

  it('keeps one compact onboarding card, capability band, and primary action across resting, authorizing, and error phases', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    const pendingSignIn = Promise.withResolvers<unknown>();
    renderApp();

    const restingCard = await screen.findByRole('region', { name: 'Sign in to Kilo' });
    expect(restingCard.className).toContain('max-w-[400px]');
    expect(screen.getByRole('heading', { name: 'Sign in to Kilo' }).className).toContain(
      'type-title'
    );
    expect(screen.getByText('What you can do').className).toContain('type-eyebrow');
    const signIn = screen.getByRole('button', { name: 'Sign in with Kilo' });
    expect(signIn.className).toContain('min-h-11');
    expect(signIn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect([...restingCard.querySelectorAll('.bg-brand-primary')]).toStrictEqual([signIn]);

    state.session = pendingSignIn.promise;
    fireEvent.click(signIn);
    const authorizing = await screen.findByRole('status');
    expect(authorizing.textContent).toContain('Complete sign in');
    expect(screen.getByRole('region', { name: 'Complete sign in' })).toBe(restingCard);
    expect(screen.queryByRole('list', { name: 'Kilo browser capabilities' })).toBeNull();
    expect(restingCard.querySelectorAll('.bg-brand-primary')).toHaveLength(0);

    pendingSignIn.resolve({ kind: 'signedOut', reason: 'browser' });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Browser sign-in did not complete. Close the sign-in window and try again.'
    );
    expect(screen.getByRole('region', { name: 'Sign in to Kilo' })).toBe(restingCard);
    expect(screen.queryByRole('list', { name: 'Kilo browser capabilities' })).toBeNull();
    const retrySignIn = screen.getByRole('button', { name: 'Sign in with Kilo' });
    expect(retrySignIn.className).toContain('min-h-11');
    expect([...restingCard.querySelectorAll('.bg-brand-primary')]).toStrictEqual([retrySignIn]);
  });

  it('keeps one persistent live region from the resting card through authorizing', async () => {
    state.session = { kind: 'signedOut' };
    state.stored = undefined;
    renderApp();

    await screen.findByRole('heading', { name: 'Sign in to Kilo' });
    const status = screen.getByRole('status');
    const pendingSignIn = Promise.withResolvers<unknown>();
    state.session = pendingSignIn.promise;
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Kilo' }));

    const authorizing = await screen.findByRole('status');
    expect(authorizing).toBe(status);
    expect(authorizing.textContent).toContain('Complete sign in');
    expect(authorizing.textContent).toContain('Continue in the browser sign-in window.');
    pendingSignIn.resolve({ kind: 'signedOut' });
    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
  });

  it('announces checking and authorizing states as status with a reduced-motion-safe spinner', async () => {
    const pendingCheck = Promise.withResolvers<unknown>();
    const pendingSignIn = Promise.withResolvers<unknown>();
    state.nextChecks = [pendingCheck.promise];
    state.session = pendingSignIn.promise;
    state.stored = undefined;
    renderApp();

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('Checking session...');
    const spinner = status.querySelector('svg');
    expect(spinner?.getAttribute('aria-hidden')).toBe('true');
    expect(spinner?.getAttribute('class')).toContain('animate-spin');
    expect(spinner?.getAttribute('class')).toContain('motion-reduce:animate-none');

    pendingCheck.resolve({ kind: 'signedOut' });
    const signIn = await screen.findByRole('button', { name: 'Sign in with Kilo' });
    fireEvent.click(signIn);

    const authorizing = await screen.findByRole('status');
    expect(authorizing.textContent).toContain('Complete sign in');
    expect(authorizing.textContent).toContain('Continue in the browser sign-in window.');

    pendingSignIn.resolve({ kind: 'signedOut' });
    expect(await screen.findByRole('button', { name: 'Sign in with Kilo' })).toBeTruthy();
  });

  it('announces retryable errors as alerts with a non-color icon cue and secondary recovery controls', async () => {
    state.nextChecks = [{ canSignOut: false, kind: 'unavailable' }];
    renderApp();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Session check failed');
    expect(alert.textContent).toContain('Kilo could not confirm your session.');
    const icon = alert.querySelector('svg');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(icon?.getAttribute('class')).toContain('text-status-red-300');

    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry.className).toContain('bg-surface-overlay');
    expect(retry.className).toContain('min-h-11');
    expect(retry.className).not.toContain('bg-brand-primary');
  });

  it('announces a signed-out failure reason as an alert while keeping Sign in primary', async () => {
    state.session = { kind: 'signedOut', reason: 'expired' };
    state.stored = undefined;
    renderApp();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Sign in to Kilo');
    expect(alert.textContent).toContain('Your Kilo session ended. Sign in again.');
    expect(screen.queryByRole('list', { name: 'Kilo browser capabilities' })).toBeNull();
    expect(screen.queryByText(/Sign-in opens a browser window/)).toBeNull();
    expect(
      screen.queryByText(
        'Inspect the active tab, run approval-gated workflows, and continue in Cloud Agent sessions.'
      )
    ).toBeNull();
    const signIn = screen.getByRole('button', { name: 'Sign in with Kilo' });
    expect(signIn.className).toContain('bg-brand-primary');
    expect(signIn.className).toContain('min-h-11');
  });
});
