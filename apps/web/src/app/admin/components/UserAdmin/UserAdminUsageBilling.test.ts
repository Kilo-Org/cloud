import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement, type ReactNode } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { UseMutationOptions } from '@tanstack/react-query';
import type { UserAdminUsageBilling as UserAdminUsageBillingComponent } from './UserAdminUsageBilling';

type MutationCallbacks<TData, TVariables> = {
  onSuccess?: (data: TData, variables: TVariables) => unknown;
  onError?: (error: Error, variables: TVariables) => unknown;
};
type BalanceUpdates = {
  accounting_error_mUsd: number;
  updatesForOriginalBaseline: { id: string; db?: number | null; baseline: number }[];
  updatesForExpirationBaseline: { id: string; db?: number | null; baseline: number }[];
};
type RecomputeVariables = { userId: string; dryRun: boolean };

const mockRefresh = jest.fn();
const mockInvalidateQueries = jest.fn<(options: unknown) => Promise<void>>();
const mockToast = { success: jest.fn(), error: jest.fn() };
const mockAdminFetch = jest.fn<() => Promise<Response>>();

let mockCapturedOptions: UseMutationOptions<any, any, any>[] = [];

const mockTrpc = {
  admin: {
    users: {
      recomputeBalances: {
        mutationOptions: (options: UseMutationOptions<BalanceUpdates, Error, RecomputeVariables>) =>
          ({ ...options, mutationFn: jest.fn() }) as UseMutationOptions<
            BalanceUpdates,
            Error,
            RecomputeVariables
          >,
      },
      DEV_ONLY_messUpBalance: {
        mutationOptions: (options: UseMutationOptions<unknown, Error, { userId: string }>) =>
          ({ ...options, mutationFn: jest.fn() }) as UseMutationOptions<
            unknown,
            Error,
            { userId: string }
          >,
      },
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock('sonner', () => ({ toast: mockToast }));
jest.mock('@/lib/admin/admin-fetch', () => ({ adminFetch: mockAdminFetch }));
jest.mock('@kilocode/web-shared/lib/constants', () => ({ IS_DEVELOPMENT: true }));
jest.mock('@/lib/admin-utils', () => ({
  formatMicrodollars: (value: number) => `$${value}`,
  formatRelativeTime: (value: string | Date) => `at:${String(value)}`,
}));
jest.mock('lucide-react', () => ({
  AlertTriangle: () => null,
  CheckCircle: () => null,
  Loader2: () => null,
}));
jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
  useMutation: (options: UseMutationOptions<any, any, any>) => {
    mockCapturedOptions.push(options);
    return { isPending: false, mutate: jest.fn() };
  },
}));
jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  CardContent: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  CardDescription: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  CardHeader: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  CardTitle: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}));
jest.mock('@/components/ui/accordion', () => ({
  Accordion: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  AccordionContent: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  AccordionItem: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  AccordionTrigger: ({ children }: { children: ReactNode }) =>
    createElement('button', null, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => createElement('button', { onClick, disabled }, children),
}));
jest.mock('@/components/ui/input', () => ({
  Input: () => createElement('input'),
}));
jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  TooltipTrigger: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  TooltipContent: () => null,
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: { location: { protocol: string; href: string } }
  ) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: { protocol: 'https:', href: '/' } }
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

async function settle(action: () => void) {
  await act(async () => {
    action();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

const cleanResult: BalanceUpdates = {
  accounting_error_mUsd: 0,
  updatesForOriginalBaseline: [],
  updatesForExpirationBaseline: [],
};

const discrepancyResult: BalanceUpdates = {
  accounting_error_mUsd: 1_000_000,
  updatesForOriginalBaseline: [],
  updatesForExpirationBaseline: [],
};

describe('UserAdminUsageBilling', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let createRoot: typeof createReactRoot;
  let UserAdminUsageBilling: typeof UserAdminUsageBillingComponent;
  let recomputeOptions: MutationCallbacks<BalanceUpdates, RecomputeVariables>;
  let messUpOptions: MutationCallbacks<unknown, { userId: string }>;
  let expirationOptions: MutationCallbacks<void, void>;
  let devInsertOptions: MutationCallbacks<void, void>;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCapturedOptions = [];
    mockInvalidateQueries.mockResolvedValue(undefined);
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ UserAdminUsageBilling } = await import('./UserAdminUsageBilling'));
    act(() => {
      root = createRoot(dom.container);
      root.render(
        createElement(UserAdminUsageBilling, {
          id: 'user-1',
          microdollars_used: 0,
          total_microdollars_acquired: 0,
          next_credit_expiration_at: null,
          auto_top_up_enabled: false,
          creditInfo: {
            balance: 0,
            microdollars_used: 0,
            total_microdollars_acquired: 0,
            next_credit_expiration_at: null,
          },
          autoTopUpConfig: null,
        } as Parameters<typeof UserAdminUsageBilling>[0])
      );
    });
    [recomputeOptions, messUpOptions, expirationOptions, devInsertOptions] =
      mockCapturedOptions as unknown as [
        MutationCallbacks<BalanceUpdates, RecomputeVariables>,
        MutationCallbacks<unknown, { userId: string }>,
        MutationCallbacks<void, void>,
        MutationCallbacks<void, void>,
      ];
  });

  afterEach(() => {
    try {
      act(() => root?.unmount());
    } finally {
      dom?.cleanup();
    }
  });

  it('renders reconciled usage, acquired totals, and expiration from creditInfo', async () => {
    const expiration = '2030-01-01T00:00:00.000Z';
    await act(async () => {
      root.render(
        createElement(UserAdminUsageBilling, {
          id: 'user-1',
          microdollars_used: 111,
          total_microdollars_acquired: 222,
          next_credit_expiration_at: '1999-01-01T00:00:00.000Z',
          auto_top_up_enabled: false,
          creditInfo: {
            balance: 42,
            microdollars_used: 333,
            total_microdollars_acquired: 444,
            next_credit_expiration_at: expiration,
          },
          autoTopUpConfig: null,
        } as Parameters<typeof UserAdminUsageBilling>[0])
      );
    });

    expect(dom.container.textContent).toContain('$42.00');
    expect(dom.container.textContent).toContain('$333');
    expect(dom.container.textContent).toContain('$444');
    expect(dom.container.textContent).toContain(`at:${expiration}`);
    expect(dom.container.textContent).not.toContain('$111');
    expect(dom.container.textContent).not.toContain('$222');
    expect(dom.container.textContent).not.toContain('1999-01-01');
  });

  it('dry-run recompute updates local discrepancy state without refreshing server props', async () => {
    await settle(() => {
      recomputeOptions.onSuccess?.(discrepancyResult, { userId: 'user-1', dryRun: true });
    });

    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(dom.container.textContent).toContain('Accounting error');
  });

  it('mutating recompute refreshes server-rendered props and credit transactions', async () => {
    await settle(() => {
      recomputeOptions.onSuccess?.(cleanResult, { userId: 'user-1', dryRun: false });
    });

    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['admin-user-credit-transactions', 'user-1'],
    });
    expect(mockToast.success).toHaveBeenCalledWith('Fixed: ');
  });

  it('refreshes server-rendered props after balance corruption and expiration checks', async () => {
    await settle(() => messUpOptions.onSuccess?.(undefined, { userId: 'user-1' }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockToast.success).toHaveBeenCalledWith('Balance messed up!');

    await settle(() => expirationOptions.onSuccess?.());
    expect(mockRefresh).toHaveBeenCalledTimes(2);
  });

  it('refreshes server-rendered props and credit transactions after dev usage insert', async () => {
    await settle(() => devInsertOptions.onSuccess?.());

    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['admin-user-credit-transactions', 'user-1'],
    });
    expect(mockToast.success).toHaveBeenCalledWith('Inserted usage record');
  });

  it('does not refresh or invalidate when mutations fail', async () => {
    await settle(() => {
      recomputeOptions.onError?.(new Error('boom'), { userId: 'user-1', dryRun: false });
    });
    await settle(() => messUpOptions.onError?.(new Error('boom'), { userId: 'user-1' }));
    await settle(() => devInsertOptions.onError?.(new Error('boom')));

    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledTimes(3);
  });
});
