import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { CreditCategoryUsersTable } from '../CreditCategoryUsers';
import { CreditCategoryStats } from './CreditCategoryStats';
import { getPromoCreditCategory } from '@kilocode/web-shared/lib/promoCreditCategories';
import {
  formatCategoryAsMarkdown,
  toGuiCreditCategory,
} from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import ReactMarkdown from 'react-markdown';
import AdminPage from '@/app/admin/components/AdminPage';
import {
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { requireAdminPage, AdminStepUpGate } from '@/lib/admin/require-admin-page';
import {
  getCachedCreditCategoryStats,
  PAID_CREDIT_CATEGORY_KEY,
  PAID_CREDIT_CATEGORY_METADATA,
  toGuiCreditCategoryStatistics,
  type CreditCategoryAggregateStats,
} from '@/lib/admin/credit-category-stats';
import { runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';

interface CreditCategoryDetailPageProps {
  params: Promise<{
    key: string;
  }>;
}

export default async function CreditCategoryDetailPage({ params }: CreditCategoryDetailPageProps) {
  const adminAccess = await requireAdminPage();
  if (!adminAccess.user) {
    return <AdminStepUpGate requirement={adminAccess.stepUp} />;
  }

  const { key } = await params;
  // The dynamic segment arrives percent-encoded; Next rejects malformed encodings with 400 first.
  const categoryKey = decodeURIComponent(key);

  const isPaidCreditCategory = categoryKey === PAID_CREDIT_CATEGORY_KEY;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });

  let statsRows: CreditCategoryAggregateStats[] | null = null;
  const getPrefetchedStatsRows = (): CreditCategoryAggregateStats[] | null => statsRows;

  const [category] = await Promise.all([
    isPaidCreditCategory ? Promise.resolve(undefined) : getPromoCreditCategory(categoryKey),
    runBoundedServerPrefetch({
      queryClient,
      prefetch: async ({ isTimedOut, deadlineAt }) => {
        const rows = await getCachedCreditCategoryStats(categoryKey);
        if (isTimedOut() || Date.now() >= deadlineAt) return;
        statsRows = rows;
      },
    }),
  ]);

  const prefetchedStatsRows = getPrefetchedStatsRows();
  if (prefetchedStatsRows !== null) {
    const stats =
      prefetchedStatsRows.length === 1
        ? toGuiCreditCategoryStatistics(
            prefetchedStatsRows[0],
            isPaidCreditCategory ? undefined : category
          )
        : null;
    queryClient.setQueryData(['credit-category-stats', categoryKey], stats);
  }

  const breadcrumbs = (
    <>
      <BreadcrumbItem>
        <BreadcrumbLink href="/admin/credit-categories">Credit Categories</BreadcrumbLink>
      </BreadcrumbItem>
      <BreadcrumbSeparator />
      <BreadcrumbItem>
        <BreadcrumbPage>{categoryKey}</BreadcrumbPage>
      </BreadcrumbItem>
    </>
  );

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <AdminPage breadcrumbs={breadcrumbs}>
        <div className="space-y-6">
          {/* Credit Category Summary */}
          <div className="space-y-4">
            {isPaidCreditCategory ? (
              <div>
                <h2 className="text-xl font-semibold">
                  {PAID_CREDIT_CATEGORY_METADATA.adminUI_label}
                </h2>
                <p className="text-muted-foreground mt-2 text-sm">
                  {PAID_CREDIT_CATEGORY_METADATA.description}
                </p>
              </div>
            ) : (
              category && (
                <div className="prose prose-sm prose-invert max-w-none">
                  <ReactMarkdown>
                    {formatCategoryAsMarkdown(toGuiCreditCategory(category))}
                  </ReactMarkdown>
                </div>
              )
            )}
          </div>
          <CreditCategoryStats creditCategoryKey={categoryKey} />

          <CreditCategoryUsersTable creditCategoryKey={categoryKey} />
        </div>
      </AdminPage>
    </HydrationBoundary>
  );
}
