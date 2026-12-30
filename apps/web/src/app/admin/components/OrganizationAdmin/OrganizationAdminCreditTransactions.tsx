import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { Badge } from '@/components/ui/badge';
import { BooleanBadge } from '@/components/ui/boolean-badge';
import {
  useAdminOrganizationCreditTransactions,
  useAdminOrganizationNextCreditExpiration,
} from '@/app/admin/api/organizations/hooks';
import { ErrorCard } from '@/components/ErrorCard';
import { LoadingCard } from '@/components/LoadingCard';
import { FormattedMicrodollars } from '@/components/organizations/FormattedMicrodollars';
import { Button } from '@/components/ui/button';
import { Loader2, Receipt } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { toast } from 'sonner';
import { formatRelativeTime, formatDateOnly } from '@/lib/admin-utils';
import { useAdminCreditManagementPermission } from '@/app/admin/useAdminCreditManagementPermission';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

function NextCreditExpiration({ organizationId }: { organizationId: string }) {
  const { data, isLoading, isError, isFetching, refetch } =
    useAdminOrganizationNextCreditExpiration(organizationId);

  if (isLoading) {
    return (
      <span className="text-muted-foreground text-xs" aria-live="polite">
        Loading next expiration...
      </span>
    );
  }

  if (isError && !data) {
    return (
      <div className="flex items-center gap-2" role="alert">
        <span className="text-status-destructive text-xs">Expiration unavailable.</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={() => void refetch()}
          disabled={isFetching}
        >
          {isFetching ? (
            <>
              <Loader2 className="size-icon-sm animate-spin" />
              Retrying...
            </>
          ) : (
            'Retry'
          )}
        </Button>
      </div>
    );
  }

  const refreshError = isError ? (
    <div className="flex items-center gap-1" role="alert">
      <span className="text-status-destructive text-xs">Refresh failed.</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 px-2"
        onClick={() => void refetch()}
        disabled={isFetching}
      >
        {isFetching ? <Loader2 className="size-icon-sm animate-spin" /> : 'Retry'}
      </Button>
    </div>
  ) : null;

  if (!data?.next_credit_expiration_at || data.next_credit_expiration_amount == null) {
    return (
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-xs">Next expiration: None</span>
        {refreshError}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-muted-foreground h-auto px-1 py-0 hover:text-foreground"
            suppressHydrationWarning
          >
            <FormattedMicrodollars
              microdollars={data.next_credit_expiration_amount}
              className="inline whitespace-nowrap tabular-nums"
              inline={true}
              decimalPlaces={2}
            />{' '}
            in credits{' '}
            {new Date(data.next_credit_expiration_at) > new Date() ? 'expires' : 'expired'}{' '}
            {formatRelativeTime(data.next_credit_expiration_at)}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8}>
          Expiration date: {formatDateOnly(data.next_credit_expiration_at)}
        </TooltipContent>
      </Tooltip>
      {refreshError}
    </div>
  );
}

export function OrganizationAdminCreditTransactions({
  organizationId,
}: {
  organizationId: string;
}) {
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const { canManageCredits } = useAdminCreditManagementPermission();

  const invalidateOrgCreditQueries = () => {
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.withMembers.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getSummary.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getPaymentSummary.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.admin.creditTransactions.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.admin.nextCreditExpiration.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getExpiringCredits.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getCreditBlocks.queryKey({ organizationId }),
    });
  };

  const consumeCreditsMutation = useMutation({
    mutationFn: async (amount_usd: number) => {
      const response = await adminFetch(
        `/admin/api/organizations/${encodeURIComponent(organizationId)}/consume-credits`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount_usd }),
        }
      );
      if (!response.ok) {
        const data: { error?: string } = await response.json();
        throw new Error(data.error || 'Failed to consume credits');
      }
    },
    onSuccess: () => {
      invalidateOrgCreditQueries();
      toast.success('Credits consumed');
    },
    onError: err => {
      toast.error(`Failed: ${err.message}`);
    },
  });

  const forceExpirationMutation = useMutation<void, Error>({
    mutationFn: async () => {
      const response = await adminFetch(
        `/admin/api/organizations/${encodeURIComponent(organizationId)}/force-expiration-check`,
        { method: 'POST' }
      );
      if (!response.ok) {
        const data: { error?: string } = await response.json();
        throw new Error(data.error || 'Failed to force expiration check');
      }
    },
    onSuccess: () => {
      invalidateOrgCreditQueries();
      toast.success('Expiration check completed');
    },
    onError: err => {
      toast.error(`Failed: ${err.message}`);
    },
  });

  const { data, isLoading, error, refetch } =
    useAdminOrganizationCreditTransactions(organizationId);
  const credit_transactions = data?.transactions ?? [];
  const totalCount = data?.total_count ?? 0;

  const formatDate = (dateString: string) => {
    return new Date(dateString).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  if (isLoading) {
    return <LoadingCard title="Credit Transactions" description="Loading credit transactions..." />;
  }

  if (error) {
    return (
      <ErrorCard
        title="Credit Transactions"
        description="Error loading credit transactions"
        error={error}
        onRetry={() => refetch()}
      />
    );
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <CardTitle>
            <Receipt className="mr-2 inline h-5 w-5" />
            Credit Transactions ({totalCount})
          </CardTitle>
          <div className="flex flex-wrap items-center gap-3">
            <NextCreditExpiration organizationId={organizationId} />
            <Button
              variant="outline"
              size="sm"
              onClick={() => forceExpirationMutation.mutate()}
              disabled={forceExpirationMutation.isPending}
            >
              {forceExpirationMutation.isPending ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Recomputing...
                </>
              ) : (
                'Recompute & check expirations'
              )}
            </Button>
            {process.env.NODE_ENV === 'development' && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    tabIndex={canManageCredits ? undefined : 0}
                    className={canManageCredits ? 'inline-flex' : 'inline-flex cursor-not-allowed'}
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      className={canManageCredits ? '' : 'pointer-events-none opacity-35'}
                      onClick={() => {
                        if (!canManageCredits) return;
                        const input = window.prompt('Amount to consume (USD):');
                        if (input) {
                          const amount = parseFloat(input);
                          if (!isNaN(amount) && amount > 0) {
                            consumeCreditsMutation.mutate(amount);
                          }
                        }
                      }}
                      disabled={!canManageCredits || consumeCreditsMutation.isPending}
                    >
                      {consumeCreditsMutation.isPending ? (
                        <>
                          <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                          Consuming...
                        </>
                      ) : (
                        'Consume Credits (Dev)'
                      )}
                    </Button>
                  </span>
                </TooltipTrigger>
                {!canManageCredits && (
                  <TooltipContent side="top" sideOffset={8} className="max-w-xs">
                    You don&apos;t have access to consume organization credits. File an access
                    request before adjusting balances.
                  </TooltipContent>
                )}
              </Tooltip>
            )}
          </div>
        </div>
        <CardDescription>Recent credit transactions for this organization</CardDescription>
      </CardHeader>
      <CardContent>
        {credit_transactions.length === 0 ? (
          <p className="text-muted-foreground text-sm">No credit transactions found</p>
        ) : (
          <div className="space-y-4">
            {credit_transactions.map(transaction => (
              <div
                key={transaction.id}
                className="flex items-center justify-between border-b pb-4 last:border-b-0"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <BooleanBadge positive={transaction.amount_microdollars > 0}>
                      {transaction.amount_microdollars > 0 ? '+' : ''}
                      <FormattedMicrodollars
                        microdollars={transaction.amount_microdollars}
                        className="inline whitespace-nowrap"
                        inline={true}
                        decimalPlaces={2}
                      />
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
                  </div>
                  {transaction.description && (
                    <p className="text-muted-foreground text-sm">{transaction.description}</p>
                  )}
                  <p className="text-muted-foreground text-xs">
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
                  <p className="text-muted-foreground text-xs">
                    {formatDate(transaction.created_at)}
                  </p>
                  {transaction.expiry_date && (
                    <p className="text-muted-foreground text-xs">
                      Expires: {formatDate(transaction.expiry_date)}
                    </p>
                  )}
                </div>
                <div className="text-muted-foreground text-right text-xs">
                  <p>ID: {transaction.id.slice(0, 8)}...</p>
                  {transaction.stripe_payment_id && (
                    <p title={transaction.stripe_payment_id}>
                      Stripe: {transaction.stripe_payment_id}
                    </p>
                  )}
                </div>
              </div>
            ))}
            {totalCount > credit_transactions.length && (
              <p className="text-muted-foreground text-center text-sm">
                Showing {credit_transactions.length} of {totalCount} transactions
              </p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
