import { type ComponentProps, createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getLiveSessionManager } from '@/components/agents/live-session-manager-registry';
import { renderWithProviders } from '@/test/render-with-providers';
import { act } from '@/test/renderer';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  beginAuthenticatedOwner,
  confirmAuthenticatedOwner,
  getAuthenticatedOwner,
  markRestoredAuthenticatedOwner,
} from '@/lib/context-scope';

import { AgentSessionProvider } from './session-provider';

type ManagerFactoryOptions = {
  store: unknown;
  userId: string;
  organizationId?: string;
  initialSessionMetadata?: { sessionId: string; data: unknown; fetchedAt: number };
};

const mocks = vi.hoisted(() => {
  const manager = {
    label: 'manager',
    destroy: vi.fn(),
    respondToPermission: vi.fn(),
    switchSession: vi.fn(),
  };
  // The route params the provider reads; a holder so each case can swap them.
  const route: { params: Record<string, string | string[] | undefined> } = { params: {} };
  return {
    route,
    manager,
    connection: { label: 'connection' },
    createManager: vi.fn((_options: ManagerFactoryOptions) => manager),
  };
});

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => mocks.route.params,
}));

vi.mock('@/components/agents/mobile-session-manager', () => ({
  createMobileAgentSessionManager: mocks.createManager,
}));

vi.mock('@/components/agents/user-web-connection-provider', () => ({
  useUserWebConnection: () => mocks.connection,
}));

type RouteParams = Record<string, string | string[] | undefined>;

/** Each case names an id it must not find registered under. */
const noSingleSessionIdCases: readonly [RouteParams, string][] = [
  [{}, 'provider-session-none'],
  [
    { 'session-id': ['provider-session-multi-a', 'provider-session-multi-b'] },
    'provider-session-multi-a',
  ],
  [{ 'session-id': '' }, 'provider-session-empty'],
];

describe('AgentSessionProvider live manager registry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.route.params = {};
    setSignOutActive(false);
    confirmAuthenticatedOwner(beginAuthenticatedOwner(), 'user-1');
  });

  it('registers the open session manager under the route session id', async () => {
    mocks.route.params = { 'session-id': 'provider-session-a' };

    const { unmount } = await renderWithProviders(createElement(AgentSessionProvider, null, null));

    expect(mocks.createManager).toHaveBeenCalledTimes(1);
    const options = mocks.createManager.mock.calls[0]?.[0];
    const registered = getLiveSessionManager('provider-session-a');
    expect(registered?.manager).toBe(mocks.manager);
    // The store must travel with the manager: the orchestrator reads the
    // manager's atoms through the store it was created with.
    expect(registered?.store).toBe(options?.store);

    unmount();
  });

  it('unregisters the manager when the screen unmounts', async () => {
    mocks.route.params = { 'session-id': 'provider-session-b' };
    const { unmount } = await renderWithProviders(createElement(AgentSessionProvider, null, null));
    expect(getLiveSessionManager('provider-session-b')).not.toBeNull();

    unmount();

    expect(getLiveSessionManager('provider-session-b')).toBeNull();
  });

  it('keeps a restored manager alive through confirmation and retires it on revocation', async () => {
    beginAuthenticatedOwner();
    markRestoredAuthenticatedOwner();
    mocks.route.params = { 'session-id': 'restored-session' };
    const { unmount } = await renderWithProviders(
      <AgentSessionProvider restoredUserId="user-1">{null}</AgentSessionProvider>
    );

    expect(getAuthenticatedOwner().userId).toBeNull();
    expect(mocks.createManager.mock.calls[0]?.[0].userId).toBe('user-1');
    const registered = getLiveSessionManager('restored-session');
    expect(registered?.manager).toBe(mocks.manager);
    expect(mocks.manager.destroy).not.toHaveBeenCalled();
    act(() => {
      confirmAuthenticatedOwner(getAuthenticatedOwner(), 'user-1');
    });
    // Route-key remount coverage lives in [session-id].mounted.test.tsx.
    expect(getLiveSessionManager('restored-session')).toBe(registered);
    expect(mocks.manager.destroy).not.toHaveBeenCalled();

    act(() => {
      beginAuthenticatedOwner();
      // Retirement is synchronous, not deferred until React unmounts the route.
      expect(mocks.manager.destroy).toHaveBeenCalledTimes(1);
    });
    unmount();
    expect(getLiveSessionManager('restored-session')).toBeNull();
  });

  it('retires a manager immediately when neither live nor restored scope exists', async () => {
    beginAuthenticatedOwner();
    const { unmount } = await renderWithProviders(createElement(AgentSessionProvider, null, null));

    expect(mocks.createManager.mock.calls[0]?.[0].userId).toBe('');
    expect(mocks.manager.destroy).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('forwards route metadata into the manager factory', async () => {
    mocks.route.params = { 'session-id': 'provider-session-metadata' };
    const initialSessionMetadata = {
      sessionId: 'provider-session-metadata',
      data: { title: 'Route metadata' },
      fetchedAt: 123,
    };

    const props: ComponentProps<typeof AgentSessionProvider> = {
      initialSessionMetadata: initialSessionMetadata as never,
      children: null,
    };
    const { unmount } = await renderWithProviders(createElement(AgentSessionProvider, props));

    expect(mocks.createManager.mock.calls[0]?.[0].initialSessionMetadata).toBe(
      initialSessionMetadata
    );
    unmount();
  });

  it.each(noSingleSessionIdCases)(
    'registers nothing without a single route session id %j',
    async (params, id) => {
      mocks.route.params = params;

      const { unmount } = await renderWithProviders(
        createElement(AgentSessionProvider, null, null)
      );

      expect(getLiveSessionManager(id)).toBeNull();
      unmount();
    }
  );
});
