import { NextResponse, type NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import * as z from 'zod';
import { MAX_PAGE_NUMBER, MAX_PAGE_SIZE } from '@kilocode/web-shared/types/pagination';
import {
  ACCOUNT_DEDUPLICATION_DEFAULT_LIMIT,
  ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS,
} from '@/lib/admin/account-deduplication-query';
import {
  getAccountDeduplicationPage,
  MAX_ACCOUNTS_PER_GROUP,
  type AccountDeduplicationResponse,
} from '@/lib/admin/account-deduplication';

export { MAX_ACCOUNTS_PER_GROUP };
export type { AccountDeduplicationResponse };

const listingQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(MAX_PAGE_NUMBER).default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(ACCOUNT_DEDUPLICATION_DEFAULT_LIMIT),
  minAccounts: z.coerce
    .number()
    .int()
    .min(ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS)
    .default(ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS),
});

// An absent or empty query parameter keeps the default value.
const readOptionalParam = (searchParams: URLSearchParams, name: string) => {
  const value = searchParams.get(name);
  if (value === null || value.trim() === '') return undefined;
  return value;
};

export async function GET(
  request: NextRequest
): Promise<NextResponse<AccountDeduplicationResponse | { error: string }>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const searchParams = request.nextUrl.searchParams;
  const parsedQuery = listingQuerySchema.safeParse({
    page: readOptionalParam(searchParams, 'page'),
    limit: readOptionalParam(searchParams, 'limit'),
    minAccounts: readOptionalParam(searchParams, 'minAccounts'),
  });
  if (!parsedQuery.success) {
    return NextResponse.json({ error: 'Invalid query parameters' }, { status: 400 });
  }
  const { page, limit, minAccounts } = parsedQuery.data;
  const hideAllBlocked = searchParams.get('hideAllBlocked') === 'true';

  const payload = await getAccountDeduplicationPage({ page, limit, minAccounts, hideAllBlocked });

  return NextResponse.json(payload);
}
