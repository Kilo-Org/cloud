import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import type {
  GuiCreditCategoryStatistics,
  CreditCategoriesApiResponse,
} from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { toGuiCreditCategory } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { getPromoCreditCategories } from '@kilocode/web-shared/lib/promoCreditCategories';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type { FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import {
  getCachedCreditCategoryStats,
  PAID_CREDIT_CATEGORY_KEY,
  PAID_CREDIT_CATEGORY_METADATA,
} from '@/lib/admin/credit-category-stats';

export async function GET(
  request: NextRequest
): Promise<NextResponse<FailureResult<string> | CreditCategoriesApiResponse>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) {
    return authFailedResponse;
  }

  const searchParams = request.nextUrl.searchParams;
  const key = searchParams.get('key'); // Filter by specific credit category key

  const creditCategoryStats = await getCachedCreditCategoryStats(key || null);

  const promoCreditCategories = await getPromoCreditCategories();
  const promoCreditCategoriesByKey = new Map(
    promoCreditCategories.map(category => [category.credit_category, category])
  );

  const creditCategoriesWithCounts: GuiCreditCategoryStatistics[] = creditCategoryStats.map(
    stats => {
      // Shared sentinel for paid credits (credit_transactions.credit_category IS NULL), which
      // have no promo category config.
      const credit_category = stats.credit_category ?? PAID_CREDIT_CATEGORY_KEY;
      const config = promoCreditCategoriesByKey.get(credit_category);

      return {
        customer_requirement_name: undefined,
        organization_requirement_name: undefined,
        ...(stats.credit_category === null
          ? PAID_CREDIT_CATEGORY_METADATA
          : config && toGuiCreditCategory(config)),
        credit_category,
        user_count: stats.user_count,
        credit_count: stats.credit_count,
        total_dollars: stats.total_dollars,
        user_count_last_week: stats.user_count_last_week,
        credit_count_last_week: stats.credit_count_last_week,
        total_dollars_last_week: stats.total_dollars_last_week,
        first_used_at: stats.first_used_at ? new Date(stats.first_used_at) : null,
        last_used_at: stats.last_used_at ? new Date(stats.last_used_at) : null,
        blocked_user_count: stats.blocked_user_count,
      };
    }
  );

  // Add configured categories that have zero redemptions (not in DB results)
  if (!key) {
    const existingKeys = new Set(creditCategoriesWithCounts.map(c => c.credit_category));
    for (const config of promoCreditCategories) {
      if (!existingKeys.has(config.credit_category)) {
        creditCategoriesWithCounts.push({
          ...toGuiCreditCategory(config),
          credit_category: config.credit_category,
          user_count: 0,
          credit_count: 0,
          total_dollars: 0,
          user_count_last_week: 0,
          credit_count_last_week: 0,
          total_dollars_last_week: 0,
          first_used_at: null,
          last_used_at: null,
          blocked_user_count: 0,
        });
      }
    }
    creditCategoriesWithCounts.sort(
      (a, b) => b.total_dollars_last_week - a.total_dollars_last_week
    );
  }

  return NextResponse.json({
    creditCategories: creditCategoriesWithCounts,
  });
}
