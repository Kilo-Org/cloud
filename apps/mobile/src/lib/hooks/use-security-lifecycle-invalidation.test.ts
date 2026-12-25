import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FULL_INVALIDATION_COALESCE_MS,
  invalidateAllSecurityLifecycleScopes,
  invalidateSecurityLifecycleScope,
  refreshSecurityRouteForeground,
  registerSecurityRouteRefreshScope,
  subscribeToSecurityLifecycleInvalidation,
} from './use-security-lifecycle-invalidation';
import type * as SecurityAgentCommandsModule from './use-security-agent-commands';
import {
  allLifecycleInvalidationKeys,
  captureListeners,
  lifecycleScopeCases,
  makeQueryClient,
  makeTrpcStub,
  subscribeWithListeners,
} from './use-security-lifecycle-invalidation.test-helpers';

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
  useNavigation: vi.fn(),
  useFocusEffect: vi.fn(),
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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.addNotificationReceivedListener.mockReset();
  mocks.appStateAddEventListener.mockReset();
  mocks.onlineSubscribe.mockReset();
  mocks.parseNotificationData.mockReset();
});

describe('invalidateSecurityLifecycleScope', () => {
  it.each(lifecycleScopeCases)(
    'invalidates every $scope query family the focused screens read',
    testCase => {
      const { scope, findingsKey } = testCase;
      const queryClient = makeQueryClient();
      const deps = { trpc: makeTrpcStub(), queryClient };

      invalidateSecurityLifecycleScope(deps as never, scope);

      expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, findingsKey);
      for (const queryKey of [
        testCase.findingKey,
        testCase.analysisKey,
        testCase.dashboardStatsKey,
        testCase.repositoriesKey,
        testCase.configKey,
      ]) {
        expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey });
      }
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

    for (const queryKey of allLifecycleInvalidationKeys) {
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey });
    }
  });
});

describe('subscribeToSecurityLifecycleInvalidation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it('invalidates the affected scope on a foreground receipt without resetting recovery coalescing', () => {
    const { trpc, queryClient, listeners } = subscribeWithListeners(mocks);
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
    const { listeners } = subscribeWithListeners(mocks);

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
    const { queryClient, listeners } = subscribeWithListeners(mocks);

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
      const { queryClient, listeners } = subscribeWithListeners(mocks);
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
    const { queryClient, listeners } = subscribeWithListeners(mocks);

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

  it('coalesces app-wide, route, and reconnect triggers into one scope-aware pass when a route is focused', () => {
    const trpc = makeTrpcStub();
    const queryClient = makeQueryClient();
    const deps = { trpc, queryClient };
    const listeners = captureListeners(mocks);
    const cleanup = subscribeToSecurityLifecycleInvalidation(deps as never);
    const unregister = registerSecurityRouteRefreshScope(queryClient as never, 'org_1');
    const orgListKey = [
      'organizations',
      'securityAgent',
      'listFindings',
      { organizationId: 'org_1' },
    ];
    const personalListKey = ['securityAgent', 'listFindings'];

    listeners.appState('active');

    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, orgListKey);
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalledWith(queryClient, personalListKey);
    expect(observerMock).toHaveBeenCalledWith(queryClient, trpc, 'org_1');
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getFinding', { organizationId: 'org_1' }],
    });
    for (const queryKey of [['organizations', 'securityAgent'], ['securityAgent']]) {
      expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({ queryKey });
    }

    vi.clearAllMocks();

    listeners.online(true);
    refreshSecurityRouteForeground(deps as never, 'org_1');
    listeners.appState('active');
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalled();
    expect(observerMock).not.toHaveBeenCalled();
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();

    vi.advanceTimersByTime(FULL_INVALIDATION_COALESCE_MS);
    refreshSecurityRouteForeground(deps as never, 'org_1');
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, orgListKey);

    unregister();
    mocks.reconcileFirstPage.mockClear();
    vi.advanceTimersByTime(FULL_INVALIDATION_COALESCE_MS);
    listeners.appState('active');
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, personalListKey);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'organizations',
      'securityAgent',
      'listFindings',
    ]);

    cleanup();
  });

  it('coalesces scoped refreshes per scope and lets a full pass cover every scope', () => {
    const deps = { trpc: makeTrpcStub(), queryClient: makeQueryClient() };

    refreshSecurityRouteForeground(deps as never, 'org_1');
    refreshSecurityRouteForeground(deps as never, 'org_1');
    refreshSecurityRouteForeground(deps as never, 'personal');
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(2);

    vi.clearAllMocks();
    const full = subscribeWithListeners(mocks);
    full.listeners.appState('active');
    mocks.reconcileFirstPage.mockClear();
    const fullDeps = { trpc: full.trpc, queryClient: full.queryClient };
    refreshSecurityRouteForeground(fullDeps as never, 'org_1');
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalled();
    full.cleanup();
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
