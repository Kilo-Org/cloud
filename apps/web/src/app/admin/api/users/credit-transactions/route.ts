import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  ADMIN_CREDIT_TRANSACTIONS_DEFAULT_PAGE_SIZE,
  ADMIN_CREDIT_TRANSACTIONS_MAX_PAGE_SIZE,
  getAdminCreditTransactionsForUserPage,
  isValidCreditTransactionsCursor,
} from '@kilocode/web-shared/lib/creditTransactions';
import type { AdminCreditTransactionsPage } from '@/types/admin';

export async function GET(
  request: NextRequest
): Promise<NextResponse<{ error: string } | AdminCreditTransactionsPage>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const { searchParams } = new URL(request.url);
  const kilo_user_id = searchParams.get('kilo_user_id');

  if (!kilo_user_id) {
    return NextResponse.json({ error: 'kilo_user_id is required' }, { status: 400 });
  }

  const cursor = searchParams.get('cursor');
  if (cursor !== null && !isValidCreditTransactionsCursor(cursor)) {
    return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 });
  }

  const limitParam = searchParams.get('limit');
  let limit: number = ADMIN_CREDIT_TRANSACTIONS_DEFAULT_PAGE_SIZE;
  if (limitParam !== null) {
    if (!/^\d+$/.test(limitParam)) {
      return NextResponse.json({ error: 'Invalid limit' }, { status: 400 });
    }
    limit = Number(limitParam);
    if (limit < 1 || limit > ADMIN_CREDIT_TRANSACTIONS_MAX_PAGE_SIZE) {
      return NextResponse.json(
        { error: `limit must be between 1 and ${ADMIN_CREDIT_TRANSACTIONS_MAX_PAGE_SIZE}` },
        { status: 400 }
      );
    }
  }

  const includeSummaryParam = searchParams.get('include_summary');
  let includeSummary = true;
  if (includeSummaryParam !== null) {
    if (includeSummaryParam !== 'true' && includeSummaryParam !== 'false') {
      return NextResponse.json({ error: 'include_summary must be true or false' }, { status: 400 });
    }
    includeSummary = includeSummaryParam === 'true';
  }

  const page = await getAdminCreditTransactionsForUserPage(kilo_user_id, {
    cursor,
    limit,
    includeSummary,
  });

  return NextResponse.json({
    credit_transactions: page.entries,
    next_cursor: page.nextCursor,
    has_more: page.hasMore,
    summary: page.summary,
  });
}
