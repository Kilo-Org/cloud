'use client';

import { adminFetch } from '@/lib/admin/admin-fetch';
import { stripePaymentDashboardUrl } from '@/lib/stripe/dashboard-urls';
import { adminUserCreditTransactionsQueryKey } from './credit-transactions-query-key';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { BooleanBadge } from '@/components/ui/boolean-badge';
import { useQuery } from '@tanstack/react-query';
import type {
  AdminCreditTransactionsPage,
  AdminCreditTransaction,
  UserDetailProps,
} from '@/types/admin';
import { ExternalLinkIcon } from 'lucide-react';
import { useEffect, useState } from 'react';

type CursorState = { userId: string; stack: (string | null)[] };

export function UserAdminCreditTransactions({ id }: UserDetailProps) {
  const [pageState, setPageState] = useState<CursorState>({ userId: id, stack: [null] });
  const cursorStack = pageState.userId === id ? pageState.stack : [null];

  useEffect(() => {
    if (pageState.userId !== id) {
      setPageState({ userId: id, stack: [null] });
    }
  }, [id, pageState.userId]);

  const currentCursor = cursorStack[cursorStack.length - 1] ?? null;

  const fetchPage = async (cursor: string | null): Promise<AdminCreditTransactionsPage> => {
    const params = new URLSearchParams({ kilo_user_id: id });
    if (cursor) {
      params.set('cursor', cursor);
      params.set('include_summary', 'false');
    }
    const response = await adminFetch(`/admin/api/users/credit-transactions?${params.toString()}`);
    if (!response.ok) {
      throw new Error('Failed to fetch credit transactions');
    }
    return response.json() as Promise<AdminCreditTransactionsPage>;
  };

  const firstPageQuery = useQuery({
    queryKey: adminUserCreditTransactionsQueryKey(id, null),
    queryFn: () => fetchPage(null),
  });

  const cursorPageQuery = useQuery({
    queryKey: adminUserCreditTransactionsQueryKey(id, currentCursor),
    queryFn: () => fetchPage(currentCursor),
    enabled: currentCursor !== null,
  });

  const { data, isLoading, error } = currentCursor === null ? firstPageQuery : cursorPageQuery;
  const creditTransactions: AdminCreditTransaction[] = data?.credit_transactions || [];
  const summary =
    currentCursor === null
      ? (firstPageQuery.data?.summary ?? null)
      : (data?.summary ?? (firstPageQuery.isError ? null : (firstPageQuery.data?.summary ?? null)));
  const hasMore = data?.has_more ?? false;
  const nextCursor = data?.next_cursor ?? null;

  const goToNextPage = () => {
    if (!nextCursor) return;
    setPageState(current => {
      const stack = current.userId === id ? current.stack : [null];
      return { userId: id, stack: [...stack, nextCursor] };
    });
  };

  const goToPreviousPage = () => {
    if (cursorStack.length <= 1) return;
    const nextStack = cursorStack.slice(0, -1);
    const nextCursor = nextStack[nextStack.length - 1] ?? null;
    if (nextCursor === null && firstPageQuery.isStale) {
      void firstPageQuery.refetch();
    }
    setPageState(current => {
      const stack = current.userId === id ? current.stack : [null];
      if (stack.length <= 1) return { userId: id, stack };
      return { userId: id, stack: stack.slice(0, -1) };
    });
  };

  const formatAmount = (amountMicrodollars: number) => {
    return `$${(amountMicrodollars / 1_000_000).toFixed(2)}`;
  };

  const formatDate = (dateString: string) => {
    return new Date(dateString).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  return (
    <Card className="max-h-max lg:col-span-2 lg:row-span-2">
      <CardHeader>
        <CardTitle>Credit Transaction History</CardTitle>
        <CardDescription>All credit transactions for this user</CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <p className="text-muted-foreground text-sm">Loading credit transactions...</p>
        ) : error ? (
          <p className="text-sm text-red-600">Failed to load credit transactions</p>
        ) : creditTransactions.length > 0 ? (
          <div className="space-y-2">
            {summary && (
              <p className="text-muted-foreground text-sm">
                Total transactions: {summary.total_count} (
                {formatAmount(summary.total_microdollars)})
              </p>
            )}
            <div className="bg-muted/50 rounded-md border">
              <div className="space-y-0">
                {creditTransactions.map(transaction => (
                  <div
                    key={transaction.id}
                    className="border-muted/30 border-b p-3 last:border-b-0"
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex items-center gap-2">
                          <BooleanBadge positive={transaction.amount_microdollars > 0}>
                            {transaction.amount_microdollars > 0 ? '+' : ''}
                            {formatAmount(transaction.amount_microdollars)}
                          </BooleanBadge>
                          {transaction.is_free && (
                            <Badge variant="secondary" className="text-xs">
                              Free flag
                            </Badge>
                          )}
                          {transaction.paid_credit_policy && (
                            <Badge variant="outline" className="text-xs">
                              {transaction.paid_credit_policy === 'one_year'
                                ? 'Paid · one-year expiry'
                                : transaction.paid_credit_policy === 'apple_exempt'
                                  ? 'Apple paid · no expiry'
                                  : transaction.paid_credit_policy === 'legacy'
                                    ? 'Paid · legacy terms'
                                    : transaction.paid_credit_policy}
                            </Badge>
                          )}
                          {transaction.credit_category && (
                            <Badge variant="outline" className="text-xs">
                              {transaction.credit_category}
                            </Badge>
                          )}
                          <span className="text-muted-foreground ml-auto text-xs">
                            {transaction.id}
                          </span>
                        </div>
                        {transaction.description && (
                          <p className="text-muted-foreground mb-1 text-sm">
                            {transaction.description}
                          </p>
                        )}
                        <p className="text-muted-foreground mb-1 text-xs">
                          Created by:{' '}
                          {transaction.created_by_kilo_user_id
                            ? transaction.created_by_user_name ||
                              transaction.created_by_user_email ||
                              transaction.created_by_kilo_user_id
                            : 'Creator not recorded'}
                          {transaction.created_by_user_name && transaction.created_by_user_email
                            ? ` (${transaction.created_by_user_email})`
                            : ''}
                        </p>
                        <div className="text-muted-foreground flex flex-wrap items-center gap-4 text-xs">
                          <span>{formatDate(transaction.created_at)}</span>
                          {transaction.expiry_date && (
                            <span className="text-foreground">
                              Expires: {formatDate(transaction.expiry_date)}
                            </span>
                          )}
                          {transaction.expiration_baseline_microdollars_used != null && (
                            <span>
                              Baseline:{' '}
                              {formatAmount(transaction.expiration_baseline_microdollars_used)}
                            </span>
                          )}
                          {transaction.stripe_payment_id && (
                            <a
                              href={stripePaymentDashboardUrl(transaction.stripe_payment_id)}
                              target="_blank"
                              className="flex items-center gap-1 text-blue-600 underline hover:text-blue-300"
                            >
                              View in Stripe
                              <ExternalLinkIcon className="h-3 w-3" />
                            </a>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <p className="text-muted-foreground text-sm">
            No credit transactions found for this user.
          </p>
        )}
        {!isLoading && (cursorStack.length > 1 || (hasMore && nextCursor)) && (
          <div className="mt-2 flex items-center justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={goToPreviousPage}
              disabled={cursorStack.length <= 1}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={goToNextPage}
              disabled={!hasMore || !nextCursor}
            >
              Next
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
