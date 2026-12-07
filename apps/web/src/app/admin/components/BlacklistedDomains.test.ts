import { parseHTML } from 'linkedom';
import React, { act, createElement, type ReactNode } from 'react';
import { toast } from 'sonner';

jest.mock('@/lib/admin/admin-fetch', () => ({ adminFetch: jest.fn() }));

type Tab = 'edit' | 'stats';
let mockActiveTab: Tab = 'edit';
const mockTabsContext = React.createContext<string | null>(null);

// Matches Radix: an inactive tab panel unmounts its content.
jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ value, children }: { value: string; children: ReactNode }) =>
    React.createElement(mockTabsContext.Provider, { value }, children),
  TabsContent: ({ value, children }: { value: string; children: ReactNode }) =>
    React.createElement(
      React.Fragment,
      null,
      React.useContext(mockTabsContext) === value ? children : null
    ),
  TabsList: () => null,
  TabsTrigger: () => null,
}));

type SaveResult = {
  backfill: {
    blocked: number;
    remaining: boolean;
    failed: boolean;
    unconfirmedClosures: { 'session-ingest': number; 'event-service': number };
  };
};

const mockData = {
  domains: ['example.com'],
  version: 'a'.repeat(64),
  blocked_signup_tlds: [],
  updated_at: null,
  updated_by_email: null,
};

const mockStats = { totalDomains: 1, totalBlockedUsers: 0, domains: [] };

let mockSaveOnSuccess: ((result: SaveResult) => void) | undefined;

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      blacklistDomains: {
        get: { queryOptions: () => ({ kind: 'get' }), queryKey: () => ['blacklist-domains'] },
        stats: { queryOptions: () => ({ kind: 'stats' }), queryKey: () => ['blacklist-stats'] },
        set: {
          mutationOptions: (options: { onSuccess?: (result: SaveResult) => void }) => options,
        },
      },
    },
  }),
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}));

jest.mock('next/navigation', () => ({
  usePathname: () => '/admin/blacklisted-domains',
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () =>
    new URLSearchParams(mockActiveTab === 'edit' ? '' : `tab=${mockActiveTab}`),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { kind?: string }) => ({
    data: options.kind === 'stats' ? mockStats : mockData,
    isLoading: false,
  }),
  useMutation: (options: { onSuccess?: (result: SaveResult) => void }) => {
    mockSaveOnSuccess = options.onSuccess;
    return { isPending: false, mutate: jest.fn() };
  },
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

beforeEach(() => {
  mockActiveTab = 'edit';
  jest.clearAllMocks();
});

async function withSave(
  run: (
    container: HTMLElement,
    applySave: (result: SaveResult) => Promise<void>,
    setTab: (tab: Tab) => Promise<void>
  ) => Promise<void>
) {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = {
    window,
    React,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    const { createRoot } = await import('react-dom/client');
    const { BlacklistedDomains } = await import('./BlacklistedDomains');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing root');
    const root = createRoot(container);
    const renderPage = () => root.render(createElement(BlacklistedDomains));
    try {
      await act(async () => {
        renderPage();
      });
      await run(
        container,
        async result => {
          await act(async () => {
            mockSaveOnSuccess?.(result);
          });
        },
        async tab => {
          mockActiveTab = tab;
          await act(async () => {
            renderPage();
          });
        }
      );
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

it('keeps the save toast readable and shows unconfirmed closures on the card', async () => {
  await withSave(async (container, applySave) => {
    await applySave({
      backfill: {
        blocked: 2,
        remaining: false,
        failed: false,
        unconfirmedClosures: { 'session-ingest': 1, 'event-service': 2 },
      },
    });

    expect(toast.success).toHaveBeenCalledWith('Saved. Blocked 2 existing accounts.');
    expect(toast.warning).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Socket closures unconfirmed');
    expect(container.textContent).toContain(
      'Accounts with unconfirmed closures, by service: session-ingest (1), event-service (2).'
    );
    expect(container.textContent).toContain('some sessions may still be open');
  });
});

it('shows only the existing save toast when every closure is confirmed', async () => {
  await withSave(async (container, applySave) => {
    await applySave({
      backfill: {
        blocked: 1,
        remaining: false,
        failed: false,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
      },
    });

    expect(toast.success).toHaveBeenCalledWith('Saved. Blocked 1 existing account.');
    expect(toast.warning).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Socket closures unconfirmed');
  });
});

it('keeps the warning when a save finishes after switching to Stats', async () => {
  await withSave(async (container, applySave, setTab) => {
    // The save is pending, so the edit tab unmounts before its result arrives.
    await setTab('stats');
    await applySave({
      backfill: {
        blocked: 3,
        remaining: false,
        failed: false,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 3 },
      },
    });
    await setTab('edit');

    expect(toast.success).toHaveBeenCalledWith('Saved. Blocked 3 existing accounts.');
    expect(toast.warning).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Socket closures unconfirmed');
    expect(container.textContent).toContain('event-service (3)');
  });
});
