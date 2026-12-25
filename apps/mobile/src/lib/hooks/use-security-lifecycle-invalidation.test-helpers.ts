import { vi } from 'vitest';

import { subscribeToSecurityLifecycleInvalidation } from './use-security-lifecycle-invalidation';

export type ReceivedListener = (notification: { request: { content: { data: unknown } } }) => void;
export type AppStateListener = (state: string) => void;
export type OnlineListener = (online: boolean) => void;

type MockImplementation = {
  mockImplementation: (implementation: (...args: never[]) => unknown) => unknown;
};

export type ListenerMocks = {
  addNotificationReceivedListener: MockImplementation;
  appStateAddEventListener: MockImplementation;
  onlineSubscribe: MockImplementation;
};

export function orgKey(name: string) {
  return (input?: { organizationId: string }) =>
    input
      ? ['organizations', 'securityAgent', name, input]
      : ['organizations', 'securityAgent', name];
}

export function makeTrpcStub() {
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
      getConfig: { queryKey: () => ['securityAgent', 'getConfig'] },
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
        getConfig: { queryKey: orgKey('getConfig') },
        getCommandStatuses: { queryKey: orgKey('getCommandStatuses') },
        listActiveCommands: { queryKey: orgKey('listActiveCommands') },
      },
    },
  };
}

export const lifecycleScopeCases = [
  {
    scope: 'personal',
    findingsKey: ['securityAgent', 'listFindings'],
    findingKey: ['securityAgent', 'getFinding'],
    analysisKey: ['securityAgent', 'getAnalysis'],
    dashboardStatsKey: ['securityAgent', 'getDashboardStats'],
    repositoriesKey: ['securityAgent', 'getRepositories'],
    configKey: ['securityAgent', 'getConfig'],
  },
  {
    scope: 'org_1',
    findingsKey: ['organizations', 'securityAgent', 'listFindings', { organizationId: 'org_1' }],
    findingKey: ['organizations', 'securityAgent', 'getFinding', { organizationId: 'org_1' }],
    analysisKey: ['organizations', 'securityAgent', 'getAnalysis', { organizationId: 'org_1' }],
    dashboardStatsKey: [
      'organizations',
      'securityAgent',
      'getDashboardStats',
      { organizationId: 'org_1' },
    ],
    repositoriesKey: [
      'organizations',
      'securityAgent',
      'getRepositories',
      { organizationId: 'org_1' },
    ],
    configKey: ['organizations', 'securityAgent', 'getConfig', { organizationId: 'org_1' }],
  },
] as const;

export const allLifecycleInvalidationKeys = [
  ['securityAgent', 'getFinding'],
  ['securityAgent', 'getAnalysis'],
  ['securityAgent', 'getCommandStatuses'],
  ['securityAgent', 'listActiveCommands'],
  ['organizations', 'securityAgent', 'getFinding'],
  ['organizations', 'securityAgent', 'getAnalysis'],
  ['organizations', 'securityAgent', 'getCommandStatuses'],
  ['organizations', 'securityAgent', 'listActiveCommands'],
] as const;

export function makeQueryClient() {
  return { invalidateQueries: vi.fn() };
}

export function captureListeners(mocks: ListenerMocks) {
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

export function subscribeWithListeners(mocks: ListenerMocks) {
  const trpc = makeTrpcStub();
  const queryClient = makeQueryClient();
  const deps = { trpc, queryClient };
  const listeners = captureListeners(mocks);
  const cleanup = subscribeToSecurityLifecycleInvalidation(deps as never);
  return { trpc, queryClient, listeners, cleanup };
}
