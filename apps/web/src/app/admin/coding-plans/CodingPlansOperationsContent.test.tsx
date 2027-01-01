import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import type {
  QueryClient as QueryClientType,
  QueryClientProvider as QueryClientProviderType,
} from '@tanstack/react-query';
import React, { act, createElement } from 'react';
import type { Root, createRoot } from 'react-dom/client';
import type { CodingPlansOperationsContent as CodingPlansOperationsContentComponent } from './CodingPlansOperationsContent';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

const mockReload = jest.fn();
const mockLocalStorage = {
  getItem: jest.fn(),
  setItem: jest.fn(),
  removeItem: jest.fn(),
  clear: jest.fn(),
  key: jest.fn(),
  length: 0,
};

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: mockLocalStorage,
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { reload: mockReload, href: 'https://example.test/admin/coding-plans' },
  });
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement };
}

const dom = installDom();

const QUERY_KEYS = {
  inventoryCounts: ['admin', 'codingPlans', 'adminKeyInventory'] as const,
  revocationQueue: ['admin', 'codingPlans', 'adminRevocationQueue'] as const,
  subscriptions: ['admin', 'codingPlans', 'adminListSubscriptions'] as const,
  subscriptionOverview: ['admin', 'codingPlans', 'adminSubscriptionOverview'] as const,
  insights: ['admin', 'codingPlans', 'adminInsights'] as const,
  catalog: ['admin', 'codingPlans', 'catalog'] as const,
};

const ADMIN_QUERY_KEYS = [
  QUERY_KEYS.inventoryCounts,
  QUERY_KEYS.revocationQueue,
  QUERY_KEYS.subscriptions,
  QUERY_KEYS.subscriptionOverview,
  QUERY_KEYS.insights,
];

const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const mockMutationOptions: Record<string, Record<string, unknown>> = {};

type MockViewer = {
  status: 'loading' | 'authenticated' | 'unauthenticated';
  kiloUserId?: string;
  identityPending?: boolean;
  isAdmin?: boolean;
};

let mockViewer: MockViewer = {
  status: 'authenticated',
  kiloUserId: 'admin-1',
  identityPending: false,
  isAdmin: true,
};
let mockUtsStatus: { viewerAttempt?: string | null; viewerSession?: string | null } = {
  viewerAttempt: 'attempt-1',
  viewerSession: 'session-1',
};

function queryProcedure(key: readonly unknown[], defaultValue: unknown) {
  const options = {
    queryKey: key,
    queryFn: async () => defaultValue,
    staleTime: Infinity,
    gcTime: Infinity,
  };
  return {
    pathFilter: () => ({ queryKey: key }),
    queryOptions: () => options,
  };
}

function mutationProcedure(name: string) {
  return {
    mutationOptions: (options: Record<string, unknown> = {}) => {
      mockMutationOptions[name] = options;
      return {
        ...options,
        mutationFn: async () => ({}),
      };
    },
  };
}

const mockCodingPlansProcedures = {
  adminKeyInventory: queryProcedure(QUERY_KEYS.inventoryCounts, []),
  adminRevocationQueue: queryProcedure(QUERY_KEYS.revocationQueue, []),
  adminListSubscriptions: queryProcedure(QUERY_KEYS.subscriptions, {
    items: [],
    pagination: { page: 1, total: 0, totalPages: 1 },
  }),
  adminSubscriptionOverview: queryProcedure(QUERY_KEYS.subscriptionOverview, {
    total: 0,
    active: 0,
    pendingCancellation: 0,
    pastDue: 0,
  }),
  adminInsights: queryProcedure(QUERY_KEYS.insights, {
    totals: {
      liveSubscriptions: 0,
      pendingCancellation: 0,
      pastDue: 0,
      mrrKiloCredits: 0,
      revenueAtRiskKiloCredits: 0,
      pastDueMrrKiloCredits: 0,
      createdInRange: 0,
      createdInPriorRange: 0,
      canceledInRange: 0,
      liveAtRangeStart: 0,
      retainedFromRangeStart: 0,
      currentWaitersJoinedInRange: 0,
      currentWaitersJoinedInPriorRange: 0,
      currentWaitlistTotal: 0,
    },
    plans: [],
  }),
  catalog: {
    queryOptions: () => ({
      queryKey: QUERY_KEYS.catalog,
      queryFn: async () => [],
      staleTime: Infinity,
      gcTime: Infinity,
    }),
  },
  adminUploadKeys: mutationProcedure('adminUploadKeys'),
  adminMarkRevocationComplete: mutationProcedure('adminMarkRevocationComplete'),
  adminReplaceRevocationCredential: mutationProcedure('adminReplaceRevocationCredential'),
  adminReplaceInventoryCredential: mutationProcedure('adminReplaceInventoryCredential'),
  adminCancelSubscription: mutationProcedure('adminCancelSubscription'),
  adminTerminateSubscription: mutationProcedure('adminTerminateSubscription'),
  adminExtendSubscriptionPeriod: mutationProcedure('adminExtendSubscriptionPeriod'),
  adminReassignSubscriptionCredential: mutationProcedure('adminReassignSubscriptionCredential'),
  adminReduceInventory: mutationProcedure('adminReduceInventory'),
};

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children?: React.ReactNode; href: string }) =>
    createElement('a', { href }, children),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({ codingPlans: mockCodingPlansProcedures }),
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockViewer,
  useUtsBrowserStatus: () => mockUtsStatus,
}));

jest.mock('@/components/subscriptions/helpers', () => ({
  formatCodingPlanBillingDate: () => 'date',
  formatCodingPlanPrice: () => '$0',
  formatDateLabel: (value: string) => value,
  getCodingPlanBillingDate: () => ({ kind: 'renews', label: 'Renews at', date: '2027-01-30' }),
  getCodingPlanDisplayStatus: (item: { status: string }) =>
    item.status === 'active' ? 'active' : 'inactive',
}));

jest.mock('@/components/subscriptions/SubscriptionStatusBadge', () => ({
  SubscriptionStatusBadge: ({ status }: { status: string }) => createElement('span', null, status),
}));

jest.mock('sonner', () => ({
  toast: {
    success: mockToastSuccess,
    error: mockToastError,
    info: jest.fn(),
  },
}));

jest.mock('lucide-react', () => ({
  Copy: () => null,
  ExternalLink: () => null,
  RefreshCw: () => null,
  Search: () => null,
  ShieldAlert: () => null,
  Upload: () => null,
  X: () => null,
}));

jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  AlertDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    asChild: _asChild,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
    size?: string;
    asChild?: boolean;
  }) => createElement('button', props, children),
}));

jest.mock('@/components/ui/card', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Card: PassThrough,
    CardContent: PassThrough,
    CardDescription: PassThrough,
    CardHeader: PassThrough,
    CardTitle: PassThrough,
  };
});

jest.mock('@/components/ui/dialog', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
      open ? createElement(React.Fragment, null, children) : null,
    DialogContent: PassThrough,
    DialogDescription: PassThrough,
    DialogFooter: PassThrough,
    DialogHeader: PassThrough,
    DialogTitle: PassThrough,
  };
});

jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => createElement('input', props),
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => null,
}));

jest.mock('@/components/ui/table', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Table: PassThrough,
    TableBody: PassThrough,
    TableCell: PassThrough,
    TableHead: PassThrough,
    TableHeader: PassThrough,
    TableRow: PassThrough,
  };
});

jest.mock('@/components/ui/select', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Select: PassThrough,
    SelectContent: PassThrough,
    SelectItem: PassThrough,
    SelectTrigger: PassThrough,
    SelectValue: () => null,
  };
});

jest.mock('@/components/ui/tabs', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Tabs: PassThrough,
    TabsContent: PassThrough,
    TabsList: PassThrough,
    TabsTrigger: PassThrough,
  };
});

jest.mock('@/components/ui/textarea', () => ({
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) =>
    createElement('textarea', props),
}));

function seedAdminQueries(queryClient: QueryClientType) {
  queryClient.setQueryData(QUERY_KEYS.inventoryCounts, [
    { providerId: 'minimax', planId: 'minimax-token-plan-plus', status: 'available', count: 3 },
  ]);
  queryClient.setQueryData(QUERY_KEYS.revocationQueue, []);
  queryClient.setQueryData(QUERY_KEYS.subscriptions, {
    items: [
      {
        id: 'subscription-1',
        userId: 'user-1',
        userName: 'Visible Customer',
        userEmail: 'customer@example.com',
        planId: 'minimax-token-plan-plus',
        planName: 'MiniMax Plus',
        providerId: 'minimax',
        providerName: 'MiniMax',
        status: 'active',
        billingPeriodDays: 30,
        currentPeriodEnd: '2027-01-30T00:00:00.000Z',
        creditRenewalAt: '2027-01-30T00:00:00.000Z',
        cancelAtPeriodEnd: false,
        paymentGraceExpiresAt: null,
        canceledAt: null,
        createdAt: '2027-01-01T00:00:00.000Z',
        costKiloCredits: 100,
        inventoryKeyId: null,
        upstreamPlanId: null,
      },
    ],
    pagination: { page: 1, total: 1, totalPages: 1 },
  });
  queryClient.setQueryData(QUERY_KEYS.subscriptionOverview, {
    total: 1,
    active: 1,
    pendingCancellation: 0,
    pastDue: 0,
  });
  queryClient.setQueryData(QUERY_KEYS.insights, {
    totals: {
      liveSubscriptions: 0,
      pendingCancellation: 0,
      pastDue: 0,
      mrrKiloCredits: 0,
      revenueAtRiskKiloCredits: 0,
      pastDueMrrKiloCredits: 0,
      createdInRange: 0,
      createdInPriorRange: 0,
      canceledInRange: 0,
      liveAtRangeStart: 0,
      retainedFromRangeStart: 0,
      currentWaitersJoinedInRange: 0,
      currentWaitersJoinedInPriorRange: 0,
      currentWaitlistTotal: 0,
    },
    plans: [],
  });
  queryClient.setQueryData(QUERY_KEYS.catalog, [
    {
      providerId: 'minimax',
      providerName: 'MiniMax',
      planId: 'minimax-token-plan-plus',
      name: 'MiniMax Plus',
    },
  ]);
}

function dispatchStorageEvent({
  key,
  newValue,
  storageArea,
}: {
  key: string | null;
  newValue: string | null;
  storageArea?: unknown;
}) {
  const event = new window.Event('storage');
  const properties: Record<string, PropertyDescriptor> = {
    key: { value: key },
    newValue: { value: newValue },
  };
  if (storageArea !== undefined) properties.storageArea = { value: storageArea };
  Object.defineProperties(event, properties);
  window.dispatchEvent(event);
}

function peerSignOutNotice() {
  return JSON.stringify({ event: 'session', data: { trigger: 'signout' } });
}

function adminQueriesCached(queryClient: QueryClientType) {
  return ADMIN_QUERY_KEYS.map(key => queryClient.getQueryData(key) !== undefined);
}

describe('CodingPlansOperationsContent session retirement', () => {
  let Content: typeof CodingPlansOperationsContentComponent;
  let QueryClientCtor: typeof QueryClientType;
  let QueryClientProvider: typeof QueryClientProviderType;
  let createRootFn: typeof createRoot;
  let root: Root | undefined;
  let queryClient: QueryClientType;

  async function renderComponent() {
    const currentRoot = root ?? (root = createRootFn(dom.container));
    await act(async () => {
      currentRoot.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Content))
      );
      await Promise.resolve();
    });
  }

  async function rerenderComponent() {
    await renderComponent();
  }

  beforeEach(async () => {
    mockReload.mockClear();
    mockToastSuccess.mockClear();
    mockToastError.mockClear();
    for (const key of Object.keys(mockMutationOptions)) delete mockMutationOptions[key];
    mockViewer = {
      status: 'authenticated',
      kiloUserId: 'admin-1',
      identityPending: false,
      isAdmin: true,
    };
    mockUtsStatus = { viewerAttempt: 'attempt-1', viewerSession: 'session-1' };
    const reactQuery = await import('@tanstack/react-query');
    QueryClientCtor = reactQuery.QueryClient;
    QueryClientProvider = reactQuery.QueryClientProvider;
    queryClient = new QueryClientCtor({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    seedAdminQueries(queryClient);
    const { createRoot } = await import('react-dom/client');
    createRootFn = createRoot;
    const { CodingPlansOperationsContent } = await import('./CodingPlansOperationsContent');
    Content = CodingPlansOperationsContent;
  });

  afterEach(() => {
    if (root) {
      const currentRoot = root;
      root = undefined;
      act(() => currentRoot.unmount());
    }
  });

  it('clears admin queries, unmounts the view, and reloads on a peer-tab sign-out', async () => {
    await renderComponent();

    expect(dom.container.textContent).toContain('Coding plans operations');
    expect(dom.container.textContent).toContain('Visible Customer');
    expect(adminQueriesCached(queryClient)).toEqual([true, true, true, true, true]);

    await act(async () => {
      dispatchStorageEvent({
        key: 'nextauth.message',
        newValue: peerSignOutNotice(),
        storageArea: mockLocalStorage,
      });
      await Promise.resolve();
    });

    expect(adminQueriesCached(queryClient)).toEqual([false, false, false, false, false]);
    expect(queryClient.getQueryData(QUERY_KEYS.catalog)).toBeDefined();
    expect(dom.container.textContent).not.toContain('Coding plans operations');
    expect(dom.container.textContent).not.toContain('Visible Customer');
    expect(mockReload).toHaveBeenCalledTimes(1);

    mockViewer = {
      status: 'authenticated',
      kiloUserId: 'user-2',
      identityPending: false,
      isAdmin: false,
    };
    await rerenderComponent();
    expect(dom.container.textContent).not.toContain('Coding plans operations');
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it('treats a synthetic peer-tab sign-out event without storageArea as a sign-out', async () => {
    await renderComponent();

    await act(async () => {
      dispatchStorageEvent({
        key: 'nextauth.message',
        newValue: peerSignOutNotice(),
      });
      await Promise.resolve();
    });

    expect(adminQueriesCached(queryClient)).toEqual([false, false, false, false, false]);
    expect(dom.container.textContent).not.toContain('Coding plans operations');
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it('keeps queries and the view for non-sign-out storage events', async () => {
    await renderComponent();

    await act(async () => {
      dispatchStorageEvent({
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signin' } }),
        storageArea: mockLocalStorage,
      });
      dispatchStorageEvent({
        key: 'unrelated',
        newValue: peerSignOutNotice(),
        storageArea: mockLocalStorage,
      });
      dispatchStorageEvent({
        key: 'nextauth.message',
        newValue: peerSignOutNotice(),
        storageArea: { other: true },
      });
      await Promise.resolve();
    });

    expect(adminQueriesCached(queryClient)).toEqual([true, true, true, true, true]);
    expect(dom.container.textContent).toContain('Coding plans operations');
    expect(mockReload).not.toHaveBeenCalled();
  });

  it('retires on session transitions without reloading', async () => {
    const scenarios: Array<() => void> = [
      () => {
        mockViewer = { ...mockViewer, status: 'unauthenticated' };
      },
      () => {
        mockViewer = { ...mockViewer, kiloUserId: 'admin-2' };
      },
      () => {
        mockUtsStatus = { viewerAttempt: 'attempt-2', viewerSession: 'session-2' };
      },
      () => {
        mockViewer = { ...mockViewer, identityPending: false, isAdmin: false };
      },
    ];

    for (const scenario of scenarios) {
      mockViewer = {
        status: 'authenticated',
        kiloUserId: 'admin-1',
        identityPending: false,
        isAdmin: true,
      };
      mockUtsStatus = { viewerAttempt: 'attempt-1', viewerSession: 'session-1' };
      mockReload.mockClear();
      if (root) {
        const currentRoot = root;
        root = undefined;
        act(() => currentRoot.unmount());
      }
      queryClient = new QueryClientCtor({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      seedAdminQueries(queryClient);
      await renderComponent();
      expect(dom.container.textContent).toContain('Coding plans operations');

      scenario();
      await rerenderComponent();

      expect(adminQueriesCached(queryClient)).toEqual([false, false, false, false, false]);
      expect(dom.container.textContent).not.toContain('Coding plans operations');
      expect(mockReload).not.toHaveBeenCalled();
    }
  });

  it('keeps the view through initial auth resolution and partial viewer data', async () => {
    mockViewer = {
      status: 'loading',
      kiloUserId: undefined,
      identityPending: true,
      isAdmin: false,
    };
    mockUtsStatus = { viewerAttempt: null, viewerSession: null };

    await renderComponent();
    expect(dom.container.textContent).toContain('Coding plans operations');
    expect(adminQueriesCached(queryClient)).toEqual([true, true, true, true, true]);

    mockViewer = {
      status: 'authenticated',
      kiloUserId: 'admin-1',
      identityPending: false,
      isAdmin: true,
    };
    mockUtsStatus = { viewerAttempt: 'attempt-1', viewerSession: 'session-1' };
    await rerenderComponent();

    expect(dom.container.textContent).toContain('Coding plans operations');
    expect(adminQueriesCached(queryClient)).toEqual([true, true, true, true, true]);

    mockViewer = { status: 'authenticated', kiloUserId: 'admin-1' };
    await rerenderComponent();

    expect(dom.container.textContent).toContain('Coding plans operations');
    expect(adminQueriesCached(queryClient)).toEqual([true, true, true, true, true]);
    expect(mockReload).not.toHaveBeenCalled();
  });

  it('survives transient session and viewer unavailability and still retires on a later replacement', async () => {
    await renderComponent();
    expect(dom.container.textContent).toContain('Coding plans operations');

    mockViewer = {
      status: 'authenticated',
      kiloUserId: undefined,
      identityPending: true,
      isAdmin: false,
    };
    mockUtsStatus = { viewerAttempt: null, viewerSession: null };
    await rerenderComponent();

    expect(dom.container.textContent).toContain('Coding plans operations');
    expect(adminQueriesCached(queryClient)).toEqual([true, true, true, true, true]);

    mockViewer = {
      status: 'authenticated',
      kiloUserId: 'admin-1',
      identityPending: false,
      isAdmin: true,
    };
    mockUtsStatus = { viewerAttempt: 'attempt-1', viewerSession: 'session-1' };
    await rerenderComponent();

    expect(dom.container.textContent).toContain('Coding plans operations');
    expect(adminQueriesCached(queryClient)).toEqual([true, true, true, true, true]);

    mockUtsStatus = { viewerAttempt: 'attempt-2', viewerSession: 'session-2' };
    await rerenderComponent();

    expect(adminQueriesCached(queryClient)).toEqual([false, false, false, false, false]);
    expect(dom.container.textContent).not.toContain('Coding plans operations');
    expect(mockReload).not.toHaveBeenCalled();
  });

  it('ignores late mutation callbacks after retirement', async () => {
    await renderComponent();

    await act(async () => {
      dispatchStorageEvent({
        key: 'nextauth.message',
        newValue: peerSignOutNotice(),
        storageArea: mockLocalStorage,
      });
      await Promise.resolve();
    });
    expect(dom.container.textContent).not.toContain('Coding plans operations');

    const onSuccess = mockMutationOptions.adminCancelSubscription?.onSuccess as
      | (() => Promise<void>)
      | undefined;
    const onError = mockMutationOptions.adminCancelSubscription?.onError as
      | ((error: Error) => void)
      | undefined;
    expect(onSuccess).toBeDefined();
    expect(onError).toBeDefined();

    await act(async () => {
      await onSuccess?.();
      onError?.(new Error('late failure'));
      await Promise.resolve();
    });

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
  });
});
