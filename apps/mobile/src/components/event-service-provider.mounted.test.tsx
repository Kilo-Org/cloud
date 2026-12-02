import { createElement, useEffect } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EventServiceProvider, usePresenceSubscription } from './event-service-provider';
import { MobileSessionShell } from './managed-session-shell';

const mocks = vi.hoisted(() => ({
  active: true,
  offline: false,
  mountNavigator: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  clearToken: vi.fn(),
  options: { current: undefined as { onUnauthorized: () => string } | undefined },
}));

vi.mock('@kilocode/event-service', () => ({
  presenceContextForPlatform: (platform: string) => `platform:${platform}`,
  EventServiceClient: class {
    acquire = mocks.acquire;
    release = mocks.release;
    subscribe = mocks.subscribe;
    unsubscribe = mocks.unsubscribe;
    constructor(options: { onUnauthorized: () => string }) {
      mocks.options.current = options;
    }
  },
}));
vi.mock('@/lib/config', () => ({ EVENT_SERVICE_URL: 'ws://localhost:8809' }));
vi.mock('@/lib/hooks/use-app-state-active', () => ({ useAppStateActive: () => mocks.active }));
vi.mock('@/lib/hooks/use-event-service-token', () => ({
  clearEventServiceTokenCache: mocks.clearToken,
  useEventServiceTokenGetter: () => vi.fn(),
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    utsUserId: 'managed-user',
    offlineUtsUserId: mocks.offline ? 'managed-user' : undefined,
    isSigningOut: false,
  }),
}));
vi.mock('@/components/app-screen-layout', () => ({ appScreenLayout: vi.fn() }));
vi.mock('@/components/hosted-feature-unavailable', () => ({
  HostedFeatureUnavailable: () => null,
}));
vi.mock('@/components/agents/user-web-connection-provider', () => ({
  UserWebConnectionProvider: () => null,
}));
vi.mock('expo-router', () => ({
  Stack: Object.assign(ManagedNavigator, { Screen: () => null }),
}));

function ManagedNavigator() {
  useEffect(() => {
    mocks.mountNavigator();
  }, []);
  return mocks.offline ? null : createElement(SessionPresence, { context: 'session:managed' });
}

function SessionPresence({ context }: { context: string | null }) {
  usePresenceSubscription(context, mocks.active);
  return null;
}

function tree(context: string | null = 'session:one') {
  return createElement(EventServiceProvider, null, createElement(SessionPresence, { context }));
}

describe('generic mobile presence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.active = true;
    mocks.offline = false;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  it('waits for an online managed session to connect app and screen event presence', () => {
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    mocks.offline = true;
    act(() => {
      mounted.renderer = TestRenderer.create(createElement(MobileSessionShell, null, null));
    });
    expect(mocks.mountNavigator).toHaveBeenCalledTimes(1);
    expect(mocks.acquire).not.toHaveBeenCalled();

    mocks.offline = false;
    act(() => {
      mounted.renderer?.update(createElement(MobileSessionShell, null, null));
    });

    expect(mocks.mountNavigator).toHaveBeenCalledTimes(1);
    expect(mocks.acquire).toHaveBeenCalledTimes(1);
    expect(mocks.subscribe).toHaveBeenCalledWith(['platform:app']);
    expect(mocks.subscribe).toHaveBeenCalledWith(['session:managed']);
    act(() => {
      mounted.renderer?.unmount();
    });
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('holds app and Cloud Agent session presence only while foregrounded', () => {
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(tree());
    });
    expect(mocks.acquire).toHaveBeenCalledTimes(1);
    expect(mocks.subscribe).toHaveBeenCalledWith(['platform:app']);
    expect(mocks.subscribe).toHaveBeenCalledWith(['session:one']);

    mocks.active = false;
    act(() => {
      mounted.renderer?.update(tree());
    });
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.unsubscribe).toHaveBeenCalledWith(['platform:app']);
    expect(mocks.unsubscribe).toHaveBeenCalledWith(['session:one']);

    mocks.active = true;
    act(() => {
      mounted.renderer?.update(tree(null));
    });
    expect(mocks.acquire).toHaveBeenCalledTimes(2);
    expect(mocks.subscribe).not.toHaveBeenCalledWith([null]);
    act(() => {
      mounted.renderer?.unmount();
    });
    expect(mocks.release).toHaveBeenCalledTimes(2);
  });

  it('refreshes rejected event tokens before reconnecting', () => {
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(tree(null));
    });
    expect(mocks.options.current?.onUnauthorized()).toBe('retry');
    expect(mocks.clearToken).toHaveBeenCalledTimes(1);
    act(() => {
      mounted.renderer?.unmount();
    });
  });
});
