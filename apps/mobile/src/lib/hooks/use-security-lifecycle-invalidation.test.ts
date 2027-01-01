/* eslint-disable max-lines -- lifecycle triggers and the shared scope-aware coalescing pass share one mock harness and subscription fixture. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  refreshAllSecurityScopes,
  refreshRegisteredSecurityScope,
  refreshSecurityScope,
  resetSecurityRefreshCoalescing,
} from './security-refresh-coalescing';
import {
  FULL_INVALIDATION_COALESCE_MS,
  invalidateAllSecurityLifecycleScopes,
  invalidateSecurityLifecycleScope,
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
      getAnalysisCapacity: { queryKey: () => ['securityAgent', 'getAnalysisCapacity'] },
      getStats: { queryKey: () => ['securityAgent', 'getStats'] },
      getDashboardStats: { queryKey: () => ['securityAgent', 'getDashboardStats'] },
      getLastSyncTime: { queryKey: () => ['securityAgent', 'getLastSyncTime'] },
      getRepositories: { queryKey: () => ['securityAgent', 'getRepositories'] },
      getRepositoryCount: { queryKey: () => ['securityAgent', 'getRepositoryCount'] },
      getPermissionStatus: { queryKey: () => ['securityAgent', 'getPermissionStatus'] },
      getConfig: { queryKey: () => ['securityAgent', 'getConfig'] },
      getCommandStatuses: { queryKey: () => ['securityAgent', 'getCommandStatuses'] },
      getCommandStatus: { queryKey: () => ['securityAgent', 'getCommandStatus'] },
      listActiveCommands: { queryKey: () => ['securityAgent', 'listActiveCommands'] },
      getOrphanedRepositories: { queryKey: () => ['securityAgent', 'getOrphanedRepositories'] },
      getAuditReport: { queryKey: () => ['securityAgent', 'getAuditReport'] },
      getAuditReportSummary: { queryKey: () => ['securityAgent', 'getAuditReportSummary'] },
      listAuditReportFindingEvents: {
        queryKey: () => ['securityAgent', 'listAuditReportFindingEvents'],
        pathKey: () => ['securityAgent', 'listAuditReportFindingEvents'],
      },
    },
    organizations: {
      securityAgent: {
        listFindings: { queryKey: orgKey('listFindings') },
        getFinding: { queryKey: orgKey('getFinding') },
        getAnalysis: { queryKey: orgKey('getAnalysis') },
        getAnalysisCapacity: { queryKey: orgKey('getAnalysisCapacity') },
        getStats: { queryKey: orgKey('getStats') },
        getDashboardStats: { queryKey: orgKey('getDashboardStats') },
        getLastSyncTime: { queryKey: orgKey('getLastSyncTime') },
        getRepositories: { queryKey: orgKey('getRepositories') },
        getRepositoryCount: { queryKey: orgKey('getRepositoryCount') },
        getPermissionStatus: { queryKey: orgKey('getPermissionStatus') },
        getConfig: { queryKey: orgKey('getConfig') },
        getCommandStatuses: { queryKey: orgKey('getCommandStatuses') },
        getCommandStatus: { queryKey: orgKey('getCommandStatus') },
        listActiveCommands: { queryKey: orgKey('listActiveCommands') },
        getOrphanedRepositories: { queryKey: orgKey('getOrphanedRepositories') },
        getAuditReport: { queryKey: orgKey('getAuditReport') },
        getAuditReportSummary: { queryKey: orgKey('getAuditReportSummary') },
        listAuditReportFindingEvents: {
          queryKey: orgKey('listAuditReportFindingEvents'),
          pathKey: () => ['organizations', 'securityAgent', 'listAuditReportFindingEvents'],
          infiniteQueryKey: (input?: { organizationId: string }) =>
            input
              ? [
                  'organizations',
                  'securityAgent',
                  'listAuditReportFindingEvents',
                  input,
                  { type: 'infinite' },
                ]
              : [
                  'organizations',
                  'securityAgent',
                  'listAuditReportFindingEvents',
                  { type: 'infinite' },
                ],
        },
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
      const isPersonal = scope === 'personal';
      const queryClient = makeQueryClient();
      const deps = { trpc: makeTrpcStub(), queryClient };

      invalidateSecurityLifecycleScope(deps as never, scope);

      expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, findingsKey);
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: findingKey });
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: analysisKey });
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
        queryKey: isPersonal
          ? ['securityAgent', 'getAnalysisCapacity']
          : ['organizations', 'securityAgent', 'getAnalysisCapacity', { organizationId: scope }],
      });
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
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listAuditReportFindingEvents',
    ]);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'organizations',
      'securityAgent',
      'listAuditReportFindingEvents',
    ]);

    for (const queryKey of [
      ['securityAgent', 'getFinding'],
      ['securityAgent', 'getAnalysis'],
      ['securityAgent', 'getAnalysisCapacity'],
      ['securityAgent', 'getStats'],
      ['securityAgent', 'getDashboardStats'],
      ['securityAgent', 'getLastSyncTime'],
      ['securityAgent', 'getRepositories'],
      ['securityAgent', 'getRepositoryCount'],
      ['securityAgent', 'getPermissionStatus'],
      ['securityAgent', 'getConfig'],
      ['securityAgent', 'getCommandStatuses'],
      ['securityAgent', 'getCommandStatus'],
      ['securityAgent', 'listActiveCommands'],
      ['securityAgent', 'getOrphanedRepositories'],
      ['securityAgent', 'getAuditReport'],
      ['securityAgent', 'getAuditReportSummary'],
      ['organizations', 'securityAgent', 'getFinding'],
      ['organizations', 'securityAgent', 'getAnalysis'],
      ['organizations', 'securityAgent', 'getAnalysisCapacity'],
      ['organizations', 'securityAgent', 'getStats'],
      ['organizations', 'securityAgent', 'getDashboardStats'],
      ['organizations', 'securityAgent', 'getLastSyncTime'],
      ['organizations', 'securityAgent', 'getRepositories'],
      ['organizations', 'securityAgent', 'getRepositoryCount'],
      ['organizations', 'securityAgent', 'getPermissionStatus'],
      ['organizations', 'securityAgent', 'getConfig'],
      ['organizations', 'securityAgent', 'getCommandStatuses'],
      ['organizations', 'securityAgent', 'getCommandStatus'],
      ['organizations', 'securityAgent', 'listActiveCommands'],
      ['organizations', 'securityAgent', 'getOrphanedRepositories'],
      ['organizations', 'securityAgent', 'getAuditReport'],
      ['organizations', 'securityAgent', 'getAuditReportSummary'],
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

  it('invalidates only volatile families on AppState active and on reconnect', () => {
    const { queryClient, listeners } = subscribeWithListeners();
    const lowChurnKeys = [
      ['securityAgent', 'getStats'],
      ['securityAgent', 'getDashboardStats'],
      ['securityAgent', 'getLastSyncTime'],
      ['securityAgent', 'getRepositories'],
      ['securityAgent', 'getRepositoryCount'],
      ['securityAgent', 'getPermissionStatus'],
      ['securityAgent', 'getConfig'],
      ['securityAgent', 'getOrphanedRepositories'],
      ['securityAgent', 'getAuditReport'],
      ['securityAgent', 'getAuditReportSummary'],
      ['organizations', 'securityAgent', 'getStats'],
      ['organizations', 'securityAgent', 'getDashboardStats'],
      ['organizations', 'securityAgent', 'getLastSyncTime'],
      ['organizations', 'securityAgent', 'getRepositories'],
      ['organizations', 'securityAgent', 'getRepositoryCount'],
      ['organizations', 'securityAgent', 'getPermissionStatus'],
      ['organizations', 'securityAgent', 'getConfig'],
      ['organizations', 'securityAgent', 'getOrphanedRepositories'],
      ['organizations', 'securityAgent', 'getAuditReport'],
      ['organizations', 'securityAgent', 'getAuditReportSummary'],
    ];

    listeners.appState('active');
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listFindings',
    ]);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'organizations',
      'securityAgent',
      'listFindings',
    ]);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listAuditReportFindingEvents',
    ]);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'organizations',
      'securityAgent',
      'listAuditReportFindingEvents',
    ]);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(12);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getFinding'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getAnalysis'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getAnalysisCapacity'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getCommandStatuses'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getCommandStatus'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'listActiveCommands'],
    });
    expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'listAuditReportFindingEvents'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getFinding'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getAnalysis'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getAnalysisCapacity'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getCommandStatuses'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getCommandStatus'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'listActiveCommands'],
    });
    expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'listAuditReportFindingEvents'],
    });
    for (const queryKey of lowChurnKeys) {
      expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({ queryKey });
    }

    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();

    vi.advanceTimersByTime(FULL_INVALIDATION_COALESCE_MS);
    listeners.online(true);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listFindings',
    ]);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(12);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getCommandStatuses'],
    });
    for (const queryKey of lowChurnKeys) {
      expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({ queryKey });
    }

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

      expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(4);
      expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(12);
    }
  );

  it('refires after the coalescing window and resets on offline', () => {
    const { queryClient, listeners } = subscribeWithListeners();

    listeners.appState('active');
    vi.advanceTimersByTime(FULL_INVALIDATION_COALESCE_MS - 1);
    listeners.online(true);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(4);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(12);

    vi.advanceTimersByTime(1);
    listeners.appState('active');
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(8);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(24);

    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();
    listeners.online(false);
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalled();
    listeners.online(true);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledTimes(4);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(12);
  });

  it('clears the registered deps and coalescing window on cleanup', () => {
    const { queryClient, cleanup } = subscribeWithListeners();

    expect(refreshRegisteredSecurityScope(queryClient as never, 'org_a')).toBe(true);
    expect(refreshRegisteredSecurityScope(queryClient as never, 'org_a')).toBe(false);

    cleanup();
    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();

    expect(refreshRegisteredSecurityScope(queryClient as never, 'org_a')).toBe(true);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'securityAgent']],
    });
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

type InvalidateCall = {
  queryKey?: readonly unknown[];
  predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
};

describe('scope-aware refresh coalescing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it('coalesces the same scope without blocking a different organization scope', () => {
    const queryClient = makeQueryClient();
    const deps = { trpc: makeTrpcStub(), queryClient };

    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(true);
    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();

    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(false);
    expect(mocks.reconcileFirstPage).not.toHaveBeenCalled();
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();

    expect(refreshSecurityScope(deps as never, 'org_b')).toBe(true);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'organizations',
      'securityAgent',
      'listFindings',
      { organizationId: 'org_b' },
    ]);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getFinding', { organizationId: 'org_b' }],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'securityAgent', 'getConfig', { organizationId: 'org_b' }],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: [
        'organizations',
        'securityAgent',
        'getCommandStatuses',
        { organizationId: 'org_b' },
      ],
    });
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'organizations',
      'securityAgent',
      'listAuditReportFindingEvents',
      { organizationId: 'org_b' },
      { type: 'infinite' },
    ]);
    expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: [
        'organizations',
        'securityAgent',
        'listAuditReportFindingEvents',
        { organizationId: 'org_b' },
        { type: 'infinite' },
      ],
    });
  });

  it('invalidates shared and recovery families for the personal scope', () => {
    const queryClient = makeQueryClient();
    const deps = { trpc: makeTrpcStub(), queryClient };

    expect(refreshSecurityScope(deps as never, 'personal')).toBe(true);

    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getConfig'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getCommandStatuses'],
    });
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listFindings',
    ]);
    expect(mocks.reconcileFirstPage).toHaveBeenCalledWith(queryClient, [
      'securityAgent',
      'listAuditReportFindingEvents',
    ]);
    expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'listAuditReportFindingEvents'],
    });
  });

  it('skips a scope a route refresh just covered when the app-wide trigger runs', () => {
    const queryClient = makeQueryClient();
    const deps = { trpc: makeTrpcStub(), queryClient };

    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(true);
    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();

    expect(refreshAllSecurityScopes(deps as never)).toBe(true);
    const calls = queryClient.invalidateQueries.mock.calls.map(call => call[0] as InvalidateCall);
    const orgFindingCall = calls.find(
      call =>
        JSON.stringify(call.queryKey) ===
        JSON.stringify(['organizations', 'securityAgent', 'getFinding'])
    );
    expect(orgFindingCall?.predicate).toBeTypeOf('function');
    expect(
      orgFindingCall?.predicate?.({
        queryKey: [
          ['organizations', 'securityAgent', 'getFinding'],
          { input: { organizationId: 'org_a', id: 'f-1' } },
        ],
      })
    ).toBe(false);
    expect(
      orgFindingCall?.predicate?.({
        queryKey: [
          ['organizations', 'securityAgent', 'getFinding'],
          { input: { organizationId: 'org_b', id: 'f-2' } },
        ],
      })
    ).toBe(true);
    const personalFindingCall = calls.find(
      call => JSON.stringify(call.queryKey) === JSON.stringify(['securityAgent', 'getFinding'])
    );
    expect(personalFindingCall?.predicate).toBeUndefined();
    expect(
      calls.find(
        call =>
          JSON.stringify(call.queryKey) === JSON.stringify(['securityAgent', 'getDashboardStats'])
      )
    ).toBeUndefined();
    expect(
      calls.find(
        call =>
          JSON.stringify(call.queryKey) ===
          JSON.stringify(['organizations', 'securityAgent', 'getDashboardStats'])
      )
    ).toBeUndefined();

    expect(refreshSecurityScope(deps as never, 'org_c')).toBe(true);
  });

  it('does not let a volatile foreground pass suppress a full single-scope refresh', () => {
    const queryClient = makeQueryClient();
    const deps = { trpc: makeTrpcStub(), queryClient };

    expect(refreshAllSecurityScopes(deps as never)).toBe(true);
    mocks.reconcileFirstPage.mockClear();
    queryClient.invalidateQueries.mockClear();

    expect(refreshSecurityScope(deps as never, 'personal')).toBe(true);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getDashboardStats'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getRepositories'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getConfig'],
    });
  });

  it('resets the shared window explicitly on offline transition', () => {
    const queryClient = makeQueryClient();
    const deps = { trpc: makeTrpcStub(), queryClient };

    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(true);
    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(false);

    resetSecurityRefreshCoalescing(queryClient as never);
    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(true);
  });

  it('prunes expired scope entries after the coalescing window', () => {
    const queryClient = makeQueryClient();
    const deps = { trpc: makeTrpcStub(), queryClient };

    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(true);
    vi.advanceTimersByTime(FULL_INVALIDATION_COALESCE_MS - 1);
    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(true);
  });

  it('does not let a full pass suppress a scope it excluded past its own window', () => {
    const queryClient = makeQueryClient();
    const deps = { trpc: makeTrpcStub(), queryClient };

    // Route refresh at t=0, then a full pass just before the route window
    // expires skips org_a because its own timestamp is still fresh.
    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(true);
    vi.advanceTimersByTime(FULL_INVALIDATION_COALESCE_MS - 1);
    expect(refreshAllSecurityScopes(deps as never)).toBe(true);

    // Past org_a's own window, the full pass it was excluded from must not
    // suppress it for another coalescing window.
    vi.advanceTimersByTime(2);
    expect(refreshSecurityScope(deps as never, 'org_a')).toBe(true);
  });
});
