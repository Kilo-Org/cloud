/* eslint-disable max-lines -- the recovery coalescing matrix and focused-route scoping cases share one subscriber harness. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FULL_INVALIDATION_COALESCE_MS,
  invalidateAllSecurityLifecycleScopes,
  invalidateSecurityLifecycleScope,
  invalidateSecurityLifecycleScopeOnForeground,
  registerFocusedSecurityRoute,
  subscribeToSecurityLifecycleInvalidation,
} from './use-security-lifecycle-invalidation';
import type * as SecurityAgentCommandsModule from './use-security-agent-commands';

const mocks = vi.hoisted(() => ({
  addNotificationReceivedListener: vi.fn(),
  appStateAddEventListener: vi.fn(),
  onlineSubscribe: vi.fn(),
  parseNotificationData: vi.fn(),
  reconcileFirstPage: vi.fn(),
  scheduleCacheMaintenance: vi.fn((run: () => void) => {
    run();
  }),
  invalidateSecurityAgentCommandObserver: vi.fn(),
}));

const observerMock = mocks.invalidateSecurityAgentCommandObserver;

vi.mock('expo-notifications', () => ({
  addNotificationReceivedListener: mocks.addNotificationReceivedListener,
}));

vi.mock('@tanstack/react-query', () => ({
  onlineManager: { subscribe: mocks.onlineSubscribe },
  useQueryClient: vi.fn(),
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: mocks.appStateAddEventListener },
}));

vi.mock('expo-router', () => ({
  useFocusEffect: vi.fn(),
  useNavigation: () => ({ isFocused: () => true }),
}));

vi.mock('@/lib/trpc', () => ({ useTRPC: () => ({}) }));

vi.mock('@/lib/notifications', () => ({ parseNotificationData: mocks.parseNotificationData }));

vi.mock('@/lib/query/infinite-retention', () => ({
  reconcileFirstPage: mocks.reconcileFirstPage,
}));

vi.mock('@/lib/query/schedule-cache-maintenance', () => ({
  scheduleCacheMaintenance: mocks.scheduleCacheMaintenance,
}));

vi.mock('@/lib/hooks/use-security-agent-commands', async importOriginal => {
  const actual = await importOriginal<typeof SecurityAgentCommandsModule>();
  return {
    ...actual,
    invalidateSecurityAgentCommandObserver: mocks.invalidateSecurityAgentCommandObserver,
  };
});

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

function orgKey(name: string) {
  return (input?: { organizationId: string }) =>
    input
      ? ['organizations', 'securityAgent', name, input]
      : ['organizations', 'securityAgent', name];
}

function makeTrpcStub() {
  return {
    securityAgent: {
      listFindings: { queryKey: () => ['securityAgent', 'listFindings'] },
      getFinding: { queryKey: () => ['securityAgent', 'getFinding'] },
      getAnalysis: { queryKey: () => ['securityAgent', 'getAnalysis'] },
      getStats: { queryKey: () => ['securityAgent', 'getStats'] },
      getDashboardStats: { queryKey: () => ['securityAgent', 'getDashboardStats'] },
      getLastSyncTime: { queryKey: () => ['securityAgent', 'getLastSyncTime'] },
      getRepositories: { queryKey: () => ['securityAgent', 'getRepositories'] },
      getPermissionStatus: { queryKey: () => ['securityAgent', 'getPermissionStatus'] },
      getCommandStatuses: { queryKey: () => ['securityAgent', 'getCommandStatuses'] },
      listActiveCommands: { queryKey: () => ['securityAgent', 'listActiveCommands'] },
    },
    organizations: {
      securityAgent: {
        listFindings: { queryKey: orgKey('listFindings') },
        getFinding: { queryKey: orgKey('getFinding') },
        getAnalysis: { queryKey: orgKey('getAnalysis') },
        getStats: { queryKey: orgKey('getStats') },
        getDashboardStats: { queryKey: orgKey('getDashboardStats') },
        getLastSyncTime: { queryKey: orgKey('getLastSyncTime') },
        getRepositories: { queryKey: orgKey('getRepositories') },
        getPermissionStatus: { queryKey: orgKey('getPermissionStatus') },
        getCommandStatuses: { queryKey: orgKey('getCommandStatuses') },
        listActiveCommands: { queryKey: orgKey('listActiveCommands') },
      },
    },
  };
}

const makeQueryClient = () => ({ invalidateQueries: vi.fn() });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.addNotificationReceivedListener.mockReset();
  mocks.appStateAddEventListener.mockReset();
  mocks.onlineSubscribe.mockReset();
  mocks.parseNotificationData.mockReset();
});

describe('invalidateSecurityLifecycleScope', () => {
  it.each([
    {
      scope: 'personal',
      findingsKey: ['securityAgent', 'listFindings'],
      findingKey: ['securityAgent', 'getFinding'],
      analysisKey: ['securityAgent', 'getAnalysis'],
    },
    {
      scope: 'org_1',
      findingsKey: ['organizations', 'securityAgent', 'listFindings', { organizationId: 'org_1' }],
      findingKey: ['organizations', 'securityAgent', 'getFinding', { organizationId: 'org_1' }],
      analysisKey: ['organizations', 'securityAgent', 'getAnalysis', { organizationId: 'org_1' }],
    },
  ])(
    'invalidates the $scope findings, finding-details, analysis, and command-status queries',
    ({ scope, findingsKey, findingKey, analysisKey }) => {
      const queryClient = makeQueryClient();
      const deps = { trpc: makeTrpcStub(), queryClient };

      invalidateSecurityLifecycleScope(deps as never, scope);

      expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, findingsKey);
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: findingKey });
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: analysisKey });
      expect(observerMock).toHaveBeenCalledWith(queryClient, deps.trpc, scope);
    }
  );
});

describe('invalidateAllSecurityLifecycleScopes', () => {
  it('invalidates the personal and organization families with no scope', () => {
    const queryClient = makeQueryClient();
    const deps = { trpc: makeTrpcStub(), queryClient };

    invalidateAllSecurityLifecycleScopes(deps as never);

    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listFindings',
    ]);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'organizations',
      'securityAgent',
      'listFindings',
    ]);

    for (const queryKey of [
      ['securityAgent', 'getFinding'],
      ['securityAgent', 'getAnalysis'],
      ['securityAgent', 'getCommandStatuses'],
      ['securityAgent', 'listActiveCommands'],
      ['organizations', 'securityAgent', 'getFinding'],
      ['organizations', 'securityAgent', 'getAnalysis'],
      ['organizations', 'securityAgent', 'getCommandStatuses'],
      ['organizations', 'securityAgent', 'listActiveCommands'],
    ]) {
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey });
    }
  });
});

describe('subscribeToSecurityLifecycleInvalidation', () => {
  type ReceivedListener = (notification: { request: { content: { data: unknown } } }) => void;
  type AppStateListener = (state: string) => void;
  type OnlineListener = (online: boolean) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  function captureListeners() {
    let receivedListener: ReceivedListener | undefined = undefined;
    let appStateListener: AppStateListener | undefined = undefined;
    let onlineListener: OnlineListener | undefined = undefined;

    mocks.addNotificationReceivedListener.mockImplementation((listener: ReceivedListener) => {
      receivedListener = listener;
      return { remove: vi.fn() };
    });
    mocks.appStateAddEventListener.mockImplementation(
      (_event: string, listener: AppStateListener) => {
        appStateListener = listener;
        return { remove: vi.fn() };
      }
    );
    mocks.onlineSubscribe.mockImplementation((listener: OnlineListener) => {
      onlineListener = listener;
      return vi.fn();
    });

    return {
      received: (data: unknown) => {
        receivedListener?.({ request: { content: { data } } });
      },
      appState: (state: string) => {
        appStateListener?.(state);
      },
      online: (online: boolean) => {
        onlineListener?.(online);
      },
    };
  }

  function subscribeWithListeners() {
    const trpc = makeTrpcStub();
    const queryClient = makeQueryClient();
    const deps = { trpc, queryClient };
    const listeners = captureListeners();
    const cleanup = subscribeToSecurityLifecycleInvalidation(deps as never);
    return { trpc, queryClient, listeners, cleanup };
  }

  it('invalidates the affected scope on a foreground receipt without resetting recovery coalescing', () => {
    const { trpc, queryClient, listeners } = subscribeWithListeners();
    listeners.appState('active');
    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();

    mocks.parseNotificationData.mockReturnValue({
      type: 'security_lifecycle',
      event: 'analysis_completed',
      findingId: 'f-1',
      scope: 'org_9',
    });
    listeners.received({ type: 'security_lifecycle' });

    expect(observerMock).toHaveBeenCalledWith(queryClient, trpc, 'org_9');
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'organizations',
      'securityAgent',
      'listFindings',
      { organizationId: 'org_9' },
    ]);

    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();
    listeners.online(true);
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalled();
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('drops an unparseable or non-lifecycle payload without invalidating', () => {
    const { listeners } = subscribeWithListeners();

    // Unknown event value: Zod parse returns null.
    mocks.parseNotificationData.mockReturnValue(null);
    listeners.received({ type: 'security_lifecycle', event: 'sla_warning' });
    expect(observerMock).not.toHaveBeenCalled();

    // A visible finding push is not a lifecycle event.
    mocks.parseNotificationData.mockReturnValue({ type: 'security_finding' });
    listeners.received({ type: 'security_finding' });
    expect(observerMock).not.toHaveBeenCalled();
  });

  it('invalidates every family on AppState active and on reconnect', () => {
    const { queryClient, listeners } = subscribeWithListeners();

    listeners.appState('active');
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listFindings',
    ]);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getCommandStatuses'],
    });

    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();

    vi.advanceTimersByTime(FULL_INVALIDATION_COALESCE_MS);
    listeners.online(true);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listFindings',
    ]);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getCommandStatuses'],
    });

    // Offline is not a recovery source.
    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();
    listeners.online(false);
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalled();
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it.each(['active', 'online'] as const)(
    'coalesces overlapping triggers starting with %s within the window',
    first => {
      const { queryClient, listeners } = subscribeWithListeners();
      const triggers = {
        active: () => {
          listeners.appState('active');
        },
        online: () => {
          listeners.online(true);
        },
      };
      triggers[first]();
      vi.advanceTimersByTime(Math.floor(FULL_INVALIDATION_COALESCE_MS / 2));
      triggers[first === 'active' ? 'online' : 'active']();

      expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(2);
      expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(8);
    }
  );

  it('refires after the coalescing window and resets on offline', () => {
    const { queryClient, listeners } = subscribeWithListeners();

    listeners.appState('active');
    vi.advanceTimersByTime(FULL_INVALIDATION_COALESCE_MS - 1);
    listeners.online(true);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(2);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(8);

    vi.advanceTimersByTime(1);
    listeners.appState('active');
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(4);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(16);

    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();
    listeners.online(false);
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalled();
    listeners.online(true);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(2);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(8);
  });

  it('scopes recovery to the focused security route and coalesces route and app-wide triggers', () => {
    const { trpc, queryClient, listeners } = subscribeWithListeners();
    const deps = { trpc, queryClient };
    const unregister = registerFocusedSecurityRoute(queryClient as never, {
      scope: 'org_1',
      isFocused: () => true,
    });

    listeners.appState('active');

    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'organizations',
      'securityAgent',
      'listFindings',
      { organizationId: 'org_1' },
    ]);
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listFindings',
    ]);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getFinding', { organizationId: 'org_1' }],
    });
    expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getFinding'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(7);

    // A route-level foreground trigger inside the window joins the same pass.
    invalidateSecurityLifecycleScopeOnForeground(deps as never, 'org_1');
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(7);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(FULL_INVALIDATION_COALESCE_MS);
    listeners.online(true);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(14);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(2);

    // Offline resets the window so the next foreground pass runs.
    listeners.online(false);
    invalidateSecurityLifecycleScopeOnForeground(deps as never, 'org_1');
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(21);

    unregister();
  });

  it('removes all three subscriptions on cleanup', () => {
    const removeNotification = vi.fn();
    const removeAppState = vi.fn();
    const removeOnline = vi.fn();

    mocks.addNotificationReceivedListener.mockReturnValue({ remove: removeNotification });
    mocks.appStateAddEventListener.mockReturnValue({ remove: removeAppState });
    mocks.onlineSubscribe.mockReturnValue(removeOnline);

    const cleanup = subscribeToSecurityLifecycleInvalidation({
      trpc: makeTrpcStub() as never,
      queryClient: makeQueryClient() as never,
    });

    cleanup();

    expect(removeNotification).toHaveBeenCalled();
    expect(removeAppState).toHaveBeenCalled();
    expect(removeOnline).toHaveBeenCalled();
  });
});
