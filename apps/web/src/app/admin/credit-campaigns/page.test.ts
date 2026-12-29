/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist jest.mock above imports, so the mocked page is required after the mocks register. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { QueryClient as QueryClientClass } from '@tanstack/react-query';
import type { CreditCampaign } from '@kilocode/db/schema';

globalThis.React = React;

type CampaignListRow = CreditCampaign & {
  redemption_count: number;
  total_dollars: number;
  last_redemption_at: string | null;
};

type MutationOptions = {
  onSuccess?: (data: CreditCampaign) => unknown;
  onError?: (error: { message?: string }) => unknown;
  onSettled?: () => unknown;
};

const { QueryClient } = jest.requireActual<{ QueryClient: typeof QueryClientClass }>(
  '@tanstack/react-query'
);

let mockQueryClient: InstanceType<typeof QueryClient>;
const mockMutations: Record<string, MutationOptions> = {};
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, isLoading: false }),
  useQueryClient: () => mockQueryClient,
  useMutation: (options: MutationOptions) => options,
}));

jest.mock('@/lib/trpc/utils', () => {
  const queryKey = (path: string[], input?: unknown) =>
    input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
  const queryKeys = new Map<string, unknown>();
  const proc = (path: string[]) => ({
    queryKey: (input?: unknown) => {
      const key = JSON.stringify(input ?? null);
      if (!queryKeys.has(key)) queryKeys.set(key, queryKey(path, input));
      return queryKeys.get(key);
    },
    queryOptions: (input?: unknown, options?: Record<string, unknown>) => ({
      queryKey: queryKey(path, input),
      ...options,
    }),
    mutationOptions: (options: MutationOptions) => {
      mockMutations[path[path.length - 1]] = options;
      return options;
    },
  });
  return {
    useTRPC: () => ({
      admin: {
        creditCampaigns: {
          list: proc(['admin', 'creditCampaigns', 'list']),
          get: proc(['admin', 'creditCampaigns', 'get']),
          create: proc(['admin', 'creditCampaigns', 'create']),
          update: proc(['admin', 'creditCampaigns', 'update']),
          setActive: proc(['admin', 'creditCampaigns', 'setActive']),
        },
      },
    }),
  };
});

jest.mock('@/lib/credit-campaigns-shared', () => ({
  CREDIT_CAMPAIGN_END_DATE_FUTURE_MESSAGE: 'future',
  CREDIT_CAMPAIGN_LIMITS: {
    amountUsdMin: 1,
    amountUsdMax: 1000,
    expiryHoursMax: 1000,
    totalRedemptionsAllowedMax: 1000,
  },
  createCreditCampaignFieldSchemas: () => ({}),
  isCampaignEndDateInFuture: () => true,
}));

jest.mock('@/app/admin/components/AdminPage', () => ({
  __esModule: true,
  default: ({ children }: { children?: unknown }) => children ?? null,
}));
jest.mock('@/components/ui/breadcrumb', () => ({
  BreadcrumbItem: () => null,
  BreadcrumbPage: () => null,
}));
jest.mock('@/app/admin/components/SortableButton', () => ({ SortableButton: () => null }));
jest.mock('@/app/admin/useAdminCreditManagementPermission', () => ({
  useAdminCreditManagementPermission: () => ({
    canManageCredits: true,
    isPermissionResolved: true,
  }),
}));
jest.mock('@/app/admin/components/CreditManagementAccessOverlay', () => ({
  CreditManagementAccessOverlay: () => null,
}));
jest.mock('./CampaignForm', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/ui/card', () => ({
  Card: () => null,
  CardContent: () => null,
  CardDescription: () => null,
  CardHeader: () => null,
  CardTitle: () => null,
}));
jest.mock('@/components/ui/button', () => ({ Button: () => null }));
jest.mock('@/components/ui/table', () => ({
  Table: () => null,
  TableBody: () => null,
  TableCell: () => null,
  TableHead: () => null,
  TableHeader: () => null,
  TableRow: () => null,
}));
jest.mock('@/components/ui/switch', () => ({ Switch: () => null }));
jest.mock('lucide-react', () => ({
  Plus: () => null,
  X: () => null,
  Link: () => null,
  ExternalLink: () => null,
}));
jest.mock('next/link', () => ({ __esModule: true, default: () => null }));
jest.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

const { default: CreditCampaignsPage } = require('./page') as { default: ComponentType };

const LIST_KEY = [['admin', 'creditCampaigns', 'list'], { type: 'query' }];
const detailKey = (id: number) => [
  ['admin', 'creditCampaigns', 'get'],
  { input: { id }, type: 'query' },
];

function makeCampaign(overrides: Partial<CreditCampaign> = {}): CreditCampaign {
  return {
    id: 1,
    slug: 'welcome-bonus',
    credit_category: 'c-welcome-bonus',
    amount_microdollars: 5_000_000,
    credit_expiry_hours: 24,
    campaign_ends_at: null,
    total_redemptions_allowed: 100,
    active: true,
    description: 'Welcome bonus',
    created_by_kilo_user_id: 'user-1',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeListRow(
  campaign: CreditCampaign,
  stats: Partial<
    Pick<CampaignListRow, 'redemption_count' | 'total_dollars' | 'last_redemption_at'>
  > = {}
): CampaignListRow {
  return {
    ...campaign,
    redemption_count: stats.redemption_count ?? 7,
    total_dollars: stats.total_dollars ?? 35,
    last_redemption_at: stats.last_redemption_at ?? '2026-02-01T00:00:00.000Z',
  };
}

function renderPage() {
  renderToStaticMarkup(createElement(CreditCampaignsPage));
}

describe('CreditCampaignsPage mutation cache patching', () => {
  let invalidateSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    mockQueryClient = new QueryClient();
    for (const key of Object.keys(mockMutations)) delete mockMutations[key];
    mockToastSuccess.mockClear();
    mockToastError.mockClear();
    invalidateSpy = jest.spyOn(mockQueryClient, 'invalidateQueries');
    renderPage();
  });

  it('prepends a created campaign with zero stats and preserves the previous array', () => {
    const existing = makeListRow(makeCampaign({ id: 1 }));
    const previous = [existing];
    mockQueryClient.setQueryData(LIST_KEY, previous);

    const created = makeCampaign({
      id: 2,
      slug: 'new-campaign',
      credit_category: 'c-new-campaign',
    });
    mockMutations.create.onSuccess?.(created);

    expect(mockQueryClient.getQueryData<CampaignListRow[]>(LIST_KEY)).toEqual([
      {
        ...created,
        redemption_count: 0,
        total_dollars: 0,
        last_redemption_at: null,
      },
      existing,
    ]);
    expect(previous).toHaveLength(1);
    expect(previous[0]).toBe(existing);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledWith('Campaign created');
  });

  it('merges a created campaign into an existing list row while preserving stats', () => {
    const existing = makeListRow(makeCampaign({ id: 1, active: true }), {
      redemption_count: 12,
      total_dollars: 60,
      last_redemption_at: '2026-03-01T00:00:00.000Z',
    });
    const previous = [existing];
    mockQueryClient.setQueryData(LIST_KEY, previous);

    const created = makeCampaign({ id: 1, active: false, description: 'Updated' });
    mockMutations.create.onSuccess?.(created);

    const next = mockQueryClient.getQueryData<CampaignListRow[]>(LIST_KEY);
    expect(next).toHaveLength(1);
    expect(next?.[0]).toEqual({
      ...existing,
      ...created,
      redemption_count: 12,
      total_dollars: 60,
      last_redemption_at: '2026-03-01T00:00:00.000Z',
    });
    expect(previous[0]).toBe(existing);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('leaves an undefined list cache undefined on create', () => {
    mockQueryClient.setQueryData(LIST_KEY, undefined);
    const created = makeCampaign({ id: 2 });
    mockMutations.create.onSuccess?.(created);

    expect(mockQueryClient.getQueryData(LIST_KEY)).toBeUndefined();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('patches an updated list row and cached detail entry while preserving stats', () => {
    const existing = makeListRow(makeCampaign({ id: 1, active: true }), {
      redemption_count: 9,
      total_dollars: 45,
      last_redemption_at: '2026-02-10T00:00:00.000Z',
    });
    const other = makeListRow(makeCampaign({ id: 2, slug: 'other-campaign' }));
    mockQueryClient.setQueryData(LIST_KEY, [existing, other]);
    mockQueryClient.setQueryData(detailKey(1), existing);

    const updated = makeCampaign({
      id: 1,
      active: false,
      amount_microdollars: 9_000_000,
      updated_at: '2026-04-01T00:00:00.000Z',
    });
    mockMutations.update.onSuccess?.(updated);

    const next = mockQueryClient.getQueryData<CampaignListRow[]>(LIST_KEY);
    expect(next?.[0]).toEqual({
      ...existing,
      ...updated,
      redemption_count: 9,
      total_dollars: 45,
      last_redemption_at: '2026-02-10T00:00:00.000Z',
    });
    expect(next?.[1]).toBe(other);
    expect(mockQueryClient.getQueryData(detailKey(1))).toEqual(updated);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledWith('Campaign updated');
  });

  it('returns the previous list unchanged when the updated campaign is absent', () => {
    const existing = makeListRow(makeCampaign({ id: 1 }));
    mockQueryClient.setQueryData(LIST_KEY, [existing]);

    const updated = makeCampaign({ id: 99, active: false });
    mockMutations.update.onSuccess?.(updated);

    const next = mockQueryClient.getQueryData<CampaignListRow[]>(LIST_KEY);
    expect(next).toEqual([existing]);
    expect(mockQueryClient.getQueryData(detailKey(99))).toBeUndefined();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('leaves an undefined list cache undefined on update', () => {
    mockQueryClient.setQueryData(LIST_KEY, undefined);
    const updated = makeCampaign({ id: 1, active: false });
    mockMutations.update.onSuccess?.(updated);

    expect(mockQueryClient.getQueryData(LIST_KEY)).toBeUndefined();
    expect(mockQueryClient.getQueryData(detailKey(1))).toBeUndefined();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('patches a setActive row and cached detail entry while preserving stats', () => {
    const existing = makeListRow(makeCampaign({ id: 1, active: true }), {
      redemption_count: 4,
      total_dollars: 20,
      last_redemption_at: '2026-02-05T00:00:00.000Z',
    });
    mockQueryClient.setQueryData(LIST_KEY, [existing]);
    mockQueryClient.setQueryData(detailKey(1), existing);

    const updated = makeCampaign({
      id: 1,
      active: false,
      updated_at: '2026-04-02T00:00:00.000Z',
    });
    mockMutations.setActive.onSuccess?.(updated);

    const next = mockQueryClient.getQueryData<CampaignListRow[]>(LIST_KEY);
    expect(next?.[0]).toEqual({
      ...existing,
      ...updated,
      redemption_count: 4,
      total_dollars: 20,
      last_redemption_at: '2026-02-05T00:00:00.000Z',
    });
    expect(mockQueryClient.getQueryData(detailKey(1))).toEqual(updated);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('does not seed an uncached detail entry on update or setActive', () => {
    const existing = makeListRow(makeCampaign({ id: 1 }));
    mockQueryClient.setQueryData(LIST_KEY, [existing]);

    const updated = makeCampaign({ id: 1, active: false });
    mockMutations.update.onSuccess?.(updated);

    expect(mockQueryClient.getQueryData(detailKey(1))).toBeUndefined();
    expect(mockQueryClient.getQueryCache().find({ queryKey: detailKey(1) })).toBeUndefined();
  });

  it('does not patch the cache on mutation error', () => {
    const existing = makeListRow(makeCampaign({ id: 1, active: true }));
    mockQueryClient.setQueryData(LIST_KEY, [existing]);
    mockQueryClient.setQueryData(detailKey(1), existing);

    mockMutations.create.onError?.({ message: 'create failed' });
    mockMutations.update.onError?.({ message: 'update failed' });
    mockMutations.setActive.onError?.({ message: 'toggle failed' });

    expect(mockQueryClient.getQueryData(LIST_KEY)).toEqual([existing]);
    expect(mockQueryClient.getQueryData(detailKey(1))).toEqual(existing);
    expect(mockToastError).toHaveBeenCalledWith('create failed');
    expect(mockToastError).toHaveBeenCalledWith('update failed');
    expect(mockToastError).toHaveBeenCalledWith('toggle failed');
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('clears togglingId on setActive settle', () => {
    expect(mockMutations.setActive.onSettled?.()).toBeUndefined();
  });
});
