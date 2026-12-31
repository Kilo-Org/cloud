import { useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { Badge } from '@/components/ui/badge';
import { BooleanBadge } from '@/components/ui/boolean-badge';
import {
  useAdminOrganizationCreditTransactions,
  useAdminOrganizationNextCreditExpiration,
  useInvalidateOrganizationCredits,
  useUpdateOrganizationCreditExpiry,
} from '@/app/admin/api/organizations/hooks';
import { ErrorCard } from '@/components/ErrorCard';
import { LoadingCard } from '@/components/LoadingCard';
import { FormattedMicrodollars } from '@/components/organizations/FormattedMicrodollars';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { CalendarClock, Loader2, Receipt } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { formatRelativeTime, formatDateOnly } from '@/lib/admin-utils';
import { useAdminCreditManagementPermission } from '@/app/admin/useAdminCreditManagementPermission';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { AdminCreditTransaction } from '@kilocode/web-shared/types/admin-credit-transactions';

type EditExpiryDialogState =
  | { status: 'closed' }
  | {
      status: 'editing';
      transaction: AdminCreditTransaction;
      expirationDate: string;
      neverExpire: boolean;
      reason: string;
      error: { message: string; retryable: boolean } | null;
    }
  | {
      status: 'submitting';
      transaction: AdminCreditTransaction;
      expirationDate: string;
      neverExpire: boolean;
      reason: string;
    };

const NON_RETRYABLE_TRPC_CODES: Record<string, true> = {
  BAD_REQUEST: true,
  FORBIDDEN: true,
  NOT_FOUND: true,
  UNAUTHORIZED: true,
  UNPROCESSABLE_CONTENT: true,
};

function isEligibleForExpiryEdit(transaction: AdminCreditTransaction): boolean {
  const consumed = transaction.consumed_microdollars ?? 0;
  const retired = transaction.retired_microdollars ?? 0;
  return (
    transaction.amount_microdollars > 0 &&
    transaction.is_free &&
    (transaction.paid_credit_policy ?? null) === null &&
    transaction.stripe_payment_id === null &&
    !transaction.is_closed &&
    consumed + retired < transaction.amount_microdollars &&
    (transaction.expiry_date === null || new Date(transaction.expiry_date).getTime() > Date.now())
  );
}

function classifyExpiryUpdateError(error: unknown): { message: string; retryable: boolean } {
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : 'Failed to update expiration date';
  const code =
    typeof error === 'object' &&
    error !== null &&
    'data' in error &&
    typeof error.data === 'object' &&
    error.data !== null &&
    'code' in error.data &&
    typeof error.data.code === 'string'
      ? error.data.code
      : null;
  return {
    message,
    retryable: code === null || !Object.hasOwn(NON_RETRYABLE_TRPC_CODES, code),
  };
}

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
  const invalidateOrganizationCredits = useInvalidateOrganizationCredits();
  const updateCreditExpiryMutation = useUpdateOrganizationCreditExpiry();
  const { canManageCredits } = useAdminCreditManagementPermission();
  const [editDialog, setEditDialog] = useState<EditExpiryDialogState>({ status: 'closed' });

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
      invalidateOrganizationCredits({ organizationId });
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
      invalidateOrganizationCredits({ organizationId });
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

  // A YYYY-MM-DD value is midnight UTC, so the earliest acceptable date is the next UTC day.
  const minExpiryDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const openEditExpiryDialog = (transaction: AdminCreditTransaction) => {
    setEditDialog({
      status: 'editing',
      transaction,
      expirationDate: transaction.expiry_date ? transaction.expiry_date.slice(0, 10) : '',
      neverExpire: transaction.expiry_date === null,
      reason: '',
      error: null,
    });
  };

  const resolvedTargetExpiryIso =
    editDialog.status === 'closed'
      ? null
      : editDialog.neverExpire
        ? null
        : editDialog.expirationDate
          ? new Date(editDialog.expirationDate).toISOString()
          : null;

  const isEditUnchanged =
    editDialog.status !== 'closed' &&
    resolvedTargetExpiryIso === editDialog.transaction.expiry_date;

  const isEditFormValid =
    editDialog.status === 'editing' &&
    (editDialog.neverExpire || editDialog.expirationDate.trim().length > 0) &&
    !isEditUnchanged;

  const handleSaveExpiry = async () => {
    if (editDialog.status !== 'editing' || !canManageCredits || !isEditFormValid) return;

    const { transaction, expirationDate, neverExpire, reason } = editDialog;
    const nextExpiryDate = neverExpire ? null : new Date(expirationDate).toISOString();

    setEditDialog({
      status: 'submitting',
      transaction,
      expirationDate,
      neverExpire,
      reason,
    });

    try {
      const result = await updateCreditExpiryMutation.mutateAsync({
        organizationId,
        transactionId: transaction.id,
        expiry_date: nextExpiryDate,
        reason: reason.trim() || undefined,
      });
      toast.success(result.message);
      setEditDialog({ status: 'closed' });
    } catch (mutationError) {
      setEditDialog({
        status: 'editing',
        transaction,
        expirationDate,
        neverExpire,
        reason,
        error: classifyExpiryUpdateError(mutationError),
      });
    }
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
                  {transaction.expiry_date ? (
                    <p className="text-muted-foreground text-xs">
                      Expires: {formatDate(transaction.expiry_date)}
                    </p>
                  ) : (
                    isEligibleForExpiryEdit(transaction) && (
                      <p className="text-muted-foreground text-xs">Expires: Never</p>
                    )
                  )}
                </div>
                <div className="flex flex-col items-end gap-2 text-right text-xs">
                  <div className="text-muted-foreground">
                    <p>ID: {transaction.id.slice(0, 8)}...</p>
                    {transaction.stripe_payment_id && (
                      <p title={transaction.stripe_payment_id}>
                        Stripe: {transaction.stripe_payment_id}
                      </p>
                    )}
                  </div>
                  {isEligibleForExpiryEdit(transaction) && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={!canManageCredits}
                            onClick={() => openEditExpiryDialog(transaction)}
                            data-testid={`edit-expiry-${transaction.id}`}
                          >
                            <CalendarClock className="mr-1.5 h-3.5 w-3.5" />
                            Edit expiry
                          </Button>
                        </span>
                      </TooltipTrigger>
                      {!canManageCredits && (
                        <TooltipContent side="top" sideOffset={8}>
                          Credit management access is required to edit credit expiration dates.
                        </TooltipContent>
                      )}
                    </Tooltip>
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

      <Dialog
        open={editDialog.status !== 'closed'}
        onOpenChange={open => {
          if (!open && editDialog.status !== 'submitting') {
            setEditDialog({ status: 'closed' });
          }
        }}
      >
        <DialogContent>
          {editDialog.status !== 'closed' && (
            <form
              className="space-y-4"
              onSubmit={async event => {
                event.preventDefault();
                await handleSaveExpiry();
              }}
            >
              <DialogHeader>
                <DialogTitle>Edit Promotional Credit Expiration</DialogTitle>
                <DialogDescription>
                  Update the expiration date for{' '}
                  <span className="font-medium">
                    <FormattedMicrodollars
                      microdollars={editDialog.transaction.amount_microdollars}
                      className="inline whitespace-nowrap"
                      inline={true}
                      decimalPlaces={2}
                    />
                  </span>
                  {editDialog.transaction.description
                    ? ` (${editDialog.transaction.description})`
                    : ''}
                  . Past usage is locked to existing lots before applying the new date.
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-4">
                <p className="text-muted-foreground text-xs">
                  Current expiration:{' '}
                  <span className="font-medium text-foreground">
                    {editDialog.transaction.expiry_date
                      ? formatDate(editDialog.transaction.expiry_date)
                      : 'Never'}
                  </span>
                </p>

                <div className="space-y-2">
                  <Label htmlFor="edit-credit-expiry-date">New Expiration Date (00:00 UTC)</Label>
                  <Input
                    id="edit-credit-expiry-date"
                    type="date"
                    min={minExpiryDate}
                    value={editDialog.expirationDate}
                    disabled={editDialog.status === 'submitting' || editDialog.neverExpire}
                    onChange={event => {
                      if (editDialog.status !== 'editing') return;
                      setEditDialog({
                        ...editDialog,
                        expirationDate: event.target.value,
                        error: null,
                      });
                    }}
                  />
                </div>

                <Label className="flex items-center gap-2 text-sm font-medium">
                  <input
                    type="checkbox"
                    checked={editDialog.neverExpire}
                    disabled={editDialog.status === 'submitting'}
                    onChange={event => {
                      if (editDialog.status !== 'editing') return;
                      setEditDialog({
                        ...editDialog,
                        neverExpire: event.target.checked,
                        expirationDate: event.target.checked ? '' : editDialog.expirationDate,
                        error: null,
                      });
                    }}
                  />
                  Never expire
                </Label>

                <div className="space-y-2">
                  <Label htmlFor="edit-credit-expiry-reason">Reason (Optional)</Label>
                  <Input
                    id="edit-credit-expiry-reason"
                    type="text"
                    placeholder="e.g. Correcting promo expiry date typo"
                    maxLength={500}
                    value={editDialog.reason}
                    disabled={editDialog.status === 'submitting'}
                    onChange={event => {
                      if (editDialog.status !== 'editing') return;
                      setEditDialog({
                        ...editDialog,
                        reason: event.target.value,
                      });
                    }}
                  />
                </div>

                {editDialog.status === 'editing' && editDialog.error && (
                  <div
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
                  >
                    <p>{editDialog.error.message}</p>
                    <p className="mt-1 text-xs opacity-90">
                      {editDialog.error.retryable
                        ? 'Temporary error — you can safely try again.'
                        : 'Fix the date or close this dialog and refresh transactions.'}
                    </p>
                  </div>
                )}
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={editDialog.status === 'submitting'}
                  onClick={() => setEditDialog({ status: 'closed' })}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={
                    editDialog.status === 'submitting' ||
                    !canManageCredits ||
                    !isEditFormValid ||
                    (editDialog.status === 'editing' &&
                      editDialog.error !== null &&
                      !editDialog.error.retryable)
                  }
                >
                  {editDialog.status === 'submitting' ? (
                    <>
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      Saving...
                    </>
                  ) : editDialog.status === 'editing' && editDialog.error?.retryable ? (
                    'Try again'
                  ) : (
                    'Save expiration'
                  )}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
