'use client';

import { adminFetch } from '@/lib/admin/admin-fetch';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  GuiCreditCategoryStatistics,
  CreditCategoriesApiResponse,
} from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';

interface CreditCategoryStatsProps {
  creditCategoryKey: string;
}

const fetchCreditCategoryStats = async (
  creditCategoryKey: string
): Promise<GuiCreditCategoryStatistics | null> => {
  const response = await adminFetch(
    `/admin/api/credit-categories?key=${encodeURIComponent(creditCategoryKey)}`
  );

  // The endpoint can return an auth-failure body (e.g. expired/revoked admin
  // access), so don't treat every JSON payload as the success contract.
  if (!response.ok) {
    throw new Error(
      response.status === 401 || response.status === 403
        ? 'You no longer have access to credit category statistics.'
        : 'Failed to load credit category statistics.'
    );
  }

  const data: CreditCategoriesApiResponse = await response.json();
  return data.creditCategories.length === 1 ? data.creditCategories[0] : null;
};

export function CreditCategoryStats({ creditCategoryKey }: CreditCategoryStatsProps) {
  const queryClient = useQueryClient();
  const listQueryState = queryClient.getQueryState<CreditCategoriesApiResponse>([
    'admin-credit-categories',
  ]);
  const seededStats = listQueryState?.data?.creditCategories.find(
    category => category.credit_category === creditCategoryKey
  );

  const {
    data: stats,
    isLoading,
    isError,
    error,
  } = useQuery({
    queryKey: ['credit-category-stats', creditCategoryKey],
    queryFn: () => fetchCreditCategoryStats(creditCategoryKey),
    staleTime: 60_000,
    initialData: seededStats,
    initialDataUpdatedAt: seededStats !== undefined ? listQueryState?.dataUpdatedAt : undefined,
  });

  const valueClassName = isLoading ? 'bg-muted h-6 animate-pulse rounded' : 'text-2xl font-bold';

  if (isError) {
    return (
      <div>
        <h2 className="text-xl font-semibold">Credit category usage statistics</h2>
        <p className="text-destructive mt-2 text-sm">
          {error instanceof Error ? error.message : 'Failed to load credit category statistics.'}
        </p>
      </div>
    );
  }

  return (
    <div>
      <h2 className="text-xl font-semibold">Credit category usage statistics</h2>
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-6">
        <div className="space-y-1">
          <p className="text-muted-foreground text-sm">Total Users</p>
          <p className={valueClassName}>{stats?.user_count.toLocaleString()}</p>
        </div>
        <div className="space-y-1">
          <p className="text-muted-foreground text-sm">Total Credits</p>
          <p className={valueClassName}>{stats?.credit_count.toLocaleString()}</p>
        </div>
        <div className="space-y-1">
          <p className="text-muted-foreground text-sm">Total Dollars</p>
          <p className={valueClassName}>${stats?.total_dollars.toFixed(2)}</p>
        </div>
        <div className="space-y-1">
          <p className="text-muted-foreground text-sm">Users (7d)</p>
          <p className={valueClassName}>{stats?.user_count_last_week.toLocaleString()}</p>
        </div>
        <div className="space-y-1">
          <p className="text-muted-foreground text-sm">Credits (7d)</p>
          <p className={valueClassName}>{stats?.credit_count_last_week.toLocaleString()}</p>
        </div>
        <div className="space-y-1">
          <p className="text-muted-foreground text-sm">Dollars (7d)</p>
          <p className={valueClassName}>${stats?.total_dollars_last_week.toFixed(2)}</p>
        </div>
      </div>
    </div>
  );
}
