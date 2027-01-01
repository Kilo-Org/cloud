'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { creditPurchaseChannel, getNextCreditExpiry } from '@kilocode/app-shared/commerce';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  CalendarDays,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  Info,
  Loader2,
  X,
} from 'lucide-react';
import { formatIsoDateString_UsaDateOnlyFormat } from '@/lib/utils';
import { formatMicrodollars } from '@/lib/admin-utils';
import { buildDeductionGroups } from '@/lib/credits/deductionGroups';
import { formatExpiryTimestamp, formatSignedCreditAmount } from '@/lib/credits/format';
import { purchasedCreditTermsText } from '@/lib/credits/purchasedCreditTerms';
import type { CreditGrantReason } from '@/lib/getCreditBlocks';
import { CreditsDeductionRows } from '@/components/credits/CreditsDeductionRows';
import { TableCell, TableHeaderCell } from '@/components/credits/table-cells';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { PageLayout } from '@/components/PageLayout';
import { useTRPC } from '@/lib/trpc/utils';
import { isRetryableQueryError } from '@/lib/trpc/query-error';
import { TRPCClientError } from '@trpc/client';
import CreditPurchaseOptions from '@/components/payment/CreditPurchaseOptions';
import { AutoTopUpToggle } from '@/components/payment/AutoTopUpToggle';
import {
  TOPUP_STATUS_PENDING,
  TOPUP_STATUS_QUERY_STRING_KEY,
  TOPUP_TRANSACTION_QUERY_STRING_KEY,
} from '@kilocode/web-shared/lib/organizations/constants';
import * as z from 'zod';
import { toast } from 'sonner';

const HEADER_ACTIONS = (
  <Link
    href="/subscriptions"
    className="type-body text-link hover:text-link-hover focus-visible:ring-ring/50 inline-flex min-h-control-touch w-fit items-center gap-1 rounded-md hover:underline focus-visible:ring-[3px] focus-visible:outline-none sm:min-h-0"
  >
    Manage subscriptions <ChevronRight className="size-4" />
  </Link>
);

const CREDIT_GRANT_KIND_LABELS: Readonly<Record<CreditGrantReason, string>> = {
  referral: 'Referral bonus',
  welcome: 'Welcome credits',
  kilo_pass: 'Kilo Pass',
  promotional: 'Promotional credits',
  influencer: 'Influencer credit',
  usage_issue: 'Usage issue credit',
  pull_request: 'Pull request credit',
  vibe_day: 'Vibe day credit',
  feedback: 'Feedback credit',
  admin_bulk_grant: 'Admin credit grant',
  oss_sponsorship: 'OSS sponsorship credit',
  oss_monthly_reset: 'OSS sponsorship reset',
  contributor_champion: 'Contributor champion credit',
  adjustment: 'Adjustment',
};

type DeductionCursor = { createdAt: string; id: string };

function CreditsPageContent() {
  const router = useRouter();
  const trpc = useTRPC();
  const searchParams = useSearchParams();
  const [historyCursor, setHistoryCursor] = useState(0);
  const [deductionCursor, setDeductionCursor] = useState<DeductionCursor | undefined>();
  const [deductionCursorStack, setDeductionCursorStack] = useState<
    Array<DeductionCursor | undefined>
  >([]);
  const [paymentPendingDismissed, setPaymentPendingDismissed] = useState(false);
  const initialPendingBalanceRef = useRef<number | null>(null);
  const refetchedPendingBalanceRef = useRef<number | null>(null);

  const transactionIdParam = searchParams.get(TOPUP_TRANSACTION_QUERY_STRING_KEY);
  const transactionIdIsValid = z.uuid().safeParse(transactionIdParam).success;
  const isPaymentPending = searchParams.get(TOPUP_STATUS_QUERY_STRING_KEY) === TOPUP_STATUS_PENDING;
  const shouldPollPendingPayment = isPaymentPending && !paymentPendingDismissed;

  const {
    data: creditData,
    dataUpdatedAt: creditDataUpdatedAt,
    isLoading,
    error,
    refetch,
  } = useQuery(
    trpc.user.getCreditSummary.queryOptions(
      {},
      { refetchInterval: shouldPollPendingPayment ? 5000 : false }
    )
  );
  const {
    data: deductionData,
    isLoading: isDeductionLoadingResult,
    isPending: isDeductionPending,
    isError: isDeductionError,
    error: deductionError,
    refetch: refetchDeductions,
  } = useQuery(
    trpc.user.getCreditDeductionHistory.queryOptions(
      deductionCursor ? { cursor: deductionCursor } : {}
    )
  );
  const isDeductionLoading = isDeductionLoadingResult || isDeductionPending;
  const {
    data: purchaseHistoryData,
    dataUpdatedAt: purchaseHistoryDataUpdatedAt,
    isLoading: isPurchaseHistoryLoading,
    isError: isPurchaseHistoryError,
    refetch: refetchPurchaseHistory,
  } = useQuery(
    trpc.user.getCreditPurchaseHistory.queryOptions(
      { cursor: historyCursor },
      { refetchInterval: false }
    )
  );
  const polledBalance = creditData?.totalBalance_mUsd;
  useEffect(() => {
    if (!shouldPollPendingPayment || polledBalance === undefined) {
      initialPendingBalanceRef.current = null;
      refetchedPendingBalanceRef.current = null;
      return;
    }
    if (initialPendingBalanceRef.current === null) {
      initialPendingBalanceRef.current = polledBalance;
      if (purchaseHistoryDataUpdatedAt > 0 && creditDataUpdatedAt > purchaseHistoryDataUpdatedAt) {
        refetchedPendingBalanceRef.current = polledBalance;
        void refetchPurchaseHistory();
      }
      return;
    }
    if (
      polledBalance !== initialPendingBalanceRef.current &&
      refetchedPendingBalanceRef.current !== polledBalance
    ) {
      refetchedPendingBalanceRef.current = polledBalance;
      void refetchPurchaseHistory();
    }
  }, [
    shouldPollPendingPayment,
    polledBalance,
    creditDataUpdatedAt,
    purchaseHistoryDataUpdatedAt,
    refetchPurchaseHistory,
  ]);
  const {
    data: grantHistoryData,
    isLoading: isGrantHistoryLoadingResult,
    isPending: isGrantHistoryPending,
    isError: isGrantHistoryError,
    error: grantHistoryError,
    refetch: refetchGrantHistory,
  } = useQuery(trpc.user.getCreditGrantHistory.queryOptions({}));
  const isGrantHistoryLoading = isGrantHistoryLoadingResult || isGrantHistoryPending;
  const { data: confirmation, isError: isPurchaseConfirmationError } = useQuery(
    trpc.user.getCreditPurchaseConfirmation.queryOptions(
      { transactionId: transactionIdParam ?? '' },
      { enabled: transactionIdIsValid, retry: false }
    )
  );
  const {
    data: paidCreditPolicy,
    isError: isPaidCreditPolicyError,
    refetch: refetchPaidCreditPolicy,
  } = useQuery(trpc.user.getPaidCreditPolicy.queryOptions());
  const receiptMutation = useMutation(trpc.user.getCreditPurchaseReceipt.mutationOptions());

  useEffect(() => {
    if (error instanceof TRPCClientError && error.data?.code === 'UNAUTHORIZED') {
      router.push('/users/sign_in?callbackPath=/credits');
    }
  }, [error, router]);

  const goToNextDeductionPage = () => {
    const nextCursor = deductionData?.nextCursor;
    if (!nextCursor) return;
    setDeductionCursorStack(stack => [...stack, deductionCursor]);
    setDeductionCursor(nextCursor);
  };

  const goToPreviousDeductionPage = () => {
    if (deductionCursorStack.length === 0) return;
    const previousCursor = deductionCursorStack[deductionCursorStack.length - 1];
    setDeductionCursorStack(stack => stack.slice(0, -1));
    setDeductionCursor(previousCursor);
  };

  const dismissTopUpStatus = () => {
    setPaymentPendingDismissed(true);
    const params = new URLSearchParams(searchParams.toString());
    params.delete(TOPUP_TRANSACTION_QUERY_STRING_KEY);
    params.delete(TOPUP_STATUS_QUERY_STRING_KEY);
    const query = params.toString();
    router.replace(query ? `${window.location.pathname}?${query}` : window.location.pathname, {
      scroll: false,
    });
  };

  const openReceipt = async (transactionId: string) => {
    try {
      const result = await receiptMutation.mutateAsync({ transactionId });
      if (!result.url) {
        toast.error('Invoice is unavailable for this purchase.');
        return;
      }
      window.location.assign(result.url);
    } catch (receiptError) {
      toast.error(
        receiptError instanceof Error ? receiptError.message : 'Could not open the invoice.'
      );
    }
  };

  if (isLoading) {
    return (
      <PageLayout
        title="Credits"
        subtitle="Buy credits, view your balance, and manage auto top-up."
        headerActions={HEADER_ACTIONS}
      >
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <Skeleton className="h-8 w-36" />
              <Skeleton className="mt-1 h-4 w-24" />
            </CardHeader>
            <CardContent>
              <Skeleton className="h-16 w-full rounded-lg" />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <Skeleton className="h-5 w-32" />
            </CardHeader>
            <CardContent>
              <Skeleton className="h-24 w-full rounded-lg" />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <Skeleton className="h-5 w-32" />
            </CardHeader>
            <CardContent>
              <Skeleton className="h-16 w-full rounded-lg" />
            </CardContent>
          </Card>

          <Card className="overflow-hidden">
            <CardHeader>
              <Skeleton className="h-5 w-40" />
              <Skeleton className="mt-1 h-4 w-64" />
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead>
                    <tr className="bg-muted border-b">
                      <TableHeaderCell>Purchase date</TableHeaderCell>
                      <TableHeaderCell>Type</TableHeaderCell>
                      <TableHeaderCell>Credits added</TableHeaderCell>
                      <TableHeaderCell>Expires</TableHeaderCell>
                      <TableHeaderCell>Invoice</TableHeaderCell>
                    </tr>
                  </thead>
                  <tbody className="divide-border divide-y">
                    {['first', 'second', 'third'].map(row => (
                      <tr key={row} className="even:bg-muted group">
                        <TableCell>
                          <Skeleton className="group-even:bg-background h-4 w-20" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="group-even:bg-background h-4 w-24" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="group-even:bg-background h-4 w-16" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="group-even:bg-background h-4 w-20" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="group-even:bg-background h-4 w-16" />
                        </TableCell>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </div>
      </PageLayout>
    );
  }

  if (error) {
    if (error instanceof TRPCClientError && error.data?.code === 'UNAUTHORIZED') {
      return (
        <PageLayout title="Credits">
          <div className="flex items-center justify-center py-12">
            <p className="type-body text-muted-foreground">Redirecting to sign in...</p>
          </div>
        </PageLayout>
      );
    }

    return (
      <PageLayout title="Credits">
        <div className="flex flex-col items-center justify-center gap-4 py-12" role="alert">
          <p className="type-body text-destructive">
            {error instanceof TRPCClientError
              ? error.message
              : 'Something went wrong. Try refreshing the page.'}
          </p>
          <Button onClick={() => refetch()} variant="outline" className="min-h-control-touch">
            Try again
          </Button>
        </div>
      </PageLayout>
    );
  }

  if (!creditData) {
    return (
      <PageLayout title="Credits">
        <div className="flex items-center justify-center py-12">
          <p className="type-body text-muted-foreground">No credit data available</p>
        </div>
      </PageLayout>
    );
  }

  const currentBalance = creditData.totalBalance_mUsd;
  const nextCreditExpiry = getNextCreditExpiry(creditData.expiringCreditGroups)?.expiryDate ?? null;
  const showUnverifiedConfirmation =
    transactionIdIsValid && isPurchaseConfirmationError && !confirmation;
  // New paid credits follow the live policy; a claim shown before the policy
  // loads, or after it fails, would repeat the old non-expiration promise.
  const purchasedCreditTerms = purchasedCreditTermsText(paidCreditPolicy, isPaidCreditPolicyError);
  const deductionGroups = buildDeductionGroups(deductionData?.deductions ?? []);
  const showDeductionTable =
    !isDeductionError && (isDeductionLoading || deductionGroups.length > 0);
  const deductionErrorRetryable = isRetryableQueryError(deductionError);
  const showPurchaseHistoryTable =
    !isPurchaseHistoryError &&
    (isPurchaseHistoryLoading || (purchaseHistoryData?.entries.length ?? 0) > 0);
  const showGrantHistoryTable =
    !isGrantHistoryError && (isGrantHistoryLoading || (grantHistoryData?.grants.length ?? 0) > 0);
  const grantHistoryErrorRetryable = isRetryableQueryError(grantHistoryError);

  return (
    <PageLayout
      title="Credits"
      subtitle="Buy credits, view your balance, and manage auto top-up."
      headerActions={HEADER_ACTIONS}
    >
      <div className="flex flex-col gap-6">
        {confirmation && (
          <Card
            className="border-status-success-border bg-status-success-surface"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            <CardContent className="p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="text-status-success-icon mt-0.5 size-4 shrink-0" />
                  <div>
                    <p className="text-status-success type-heading">
                      {formatMicrodollars(confirmation.amount_mUsd)} in credits added
                    </p>
                    <p className="type-body text-muted-foreground mt-0.5 font-mono tabular-nums">
                      Current balance: {formatMicrodollars(currentBalance)}
                    </p>
                    <p className="type-body text-muted-foreground mt-0.5">
                      {confirmation.expiryDate
                        ? `Purchased credits expire ${formatExpiryTimestamp(confirmation.expiryDate)}.`
                        : 'These purchased credits do not expire.'}
                    </p>
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Dismiss purchase confirmation"
                  className="size-control-touch sm:size-control-default text-muted-foreground hover:text-foreground shrink-0"
                  onClick={dismissTopUpStatus}
                >
                  <X className="size-4" />
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {isPaymentPending && (
          <Card
            className="border-status-warning-border bg-status-warning-surface"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            <CardContent className="p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex items-start gap-3">
                  <Loader2 className="text-status-warning-icon mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none" />
                  <div>
                    <p className="text-status-warning type-heading">Payment is still processing</p>
                    <p className="type-body text-muted-foreground mt-0.5">
                      Your balance and purchase history will update when processing completes.
                    </p>
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Dismiss payment status"
                  className="size-control-touch sm:size-control-default text-muted-foreground hover:text-foreground shrink-0"
                  onClick={dismissTopUpStatus}
                >
                  <X className="size-4" />
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {showUnverifiedConfirmation && (
          <Card
            className="border-status-warning-border bg-status-warning-surface"
            role="status"
            aria-live="polite"
          >
            <CardContent className="p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex items-start gap-3">
                  <Info className="text-status-warning-icon mt-0.5 size-4 shrink-0" />
                  <div>
                    <p className="text-status-warning type-heading">
                      Purchase confirmation is unavailable
                    </p>
                    <p className="type-body text-muted-foreground mt-0.5">
                      Check your balance and purchase history before trying the payment again.
                    </p>
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Dismiss purchase status"
                  className="size-control-touch sm:size-control-default text-muted-foreground hover:text-foreground shrink-0"
                  onClick={dismissTopUpStatus}
                >
                  <X className="size-4" />
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle>Your credit balance</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1px_1fr_1px_1fr]">
              <div>
                <div className="type-title text-foreground font-mono tabular-nums">
                  {formatMicrodollars(currentBalance)}
                </div>
                <div className="type-label text-muted-foreground mt-1">available</div>
              </div>

              <div className="bg-border hidden w-px self-stretch lg:block" />

              <div>
                <p className="type-body text-muted-foreground">Purchased credits</p>
                <p className="type-body font-medium">{purchasedCreditTerms}</p>
                {isPaidCreditPolicyError && (
                  <button
                    type="button"
                    className="type-label text-link hover:text-link-hover focus-visible:ring-ring/50 mt-1 inline-flex min-h-control-touch items-center rounded-md underline underline-offset-4 focus-visible:ring-[3px] focus-visible:outline-none sm:min-h-0"
                    onClick={() => void refetchPaidCreditPolicy()}
                  >
                    Retry loading terms
                  </button>
                )}
              </div>

              <div className="bg-border hidden w-px self-stretch lg:block" />

              <div className="flex items-start gap-2">
                <CalendarDays className="text-status-info-icon mt-0.5 size-4 shrink-0" />
                <div>
                  <p className="type-body text-muted-foreground">Next credit expiry</p>
                  {nextCreditExpiry ? (
                    <p className="type-body font-medium">
                      {formatExpiryTimestamp(nextCreditExpiry)}
                    </p>
                  ) : (
                    <p className="type-body font-medium">None scheduled</p>
                  )}
                </div>
              </div>
            </div>

            <div className="type-label text-muted-foreground border-border border-t pt-4">
              Credits with the earliest expiration are used first. Non-expiring credits are used
              last. Existing credits keep their current terms.
            </div>
          </CardContent>
        </Card>

        <CreditPurchaseOptions
          isFirstPurchase={creditData.isFirstPurchase}
          showExpiryNotice={false}
        />

        <Card>
          <CardHeader>
            <CardTitle>Automatic top-up</CardTitle>
          </CardHeader>
          <CardContent>
            <AutoTopUpToggle showExpiryNotice={false} />
          </CardContent>
        </Card>

        <Card className="overflow-hidden">
          <CardHeader>
            <CardTitle>Credit purchase history</CardTitle>
            <CardDescription>Completed personal credit purchases and invoices.</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {showPurchaseHistoryTable && (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[36rem]">
                  <thead>
                    <tr className="bg-muted border-b">
                      <TableHeaderCell>Purchase date</TableHeaderCell>
                      <TableHeaderCell>Type</TableHeaderCell>
                      <TableHeaderCell>Credits added</TableHeaderCell>
                      <TableHeaderCell>Expires</TableHeaderCell>
                      <TableHeaderCell>Invoice</TableHeaderCell>
                    </tr>
                  </thead>
                  <tbody className="divide-border divide-y">
                    {isPurchaseHistoryLoading && (
                      <tr>
                        <TableCell>
                          <Skeleton className="h-4 w-20" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-24" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-16" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-20" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-20" />
                        </TableCell>
                      </tr>
                    )}
                    {purchaseHistoryData?.entries.map(entry => {
                      const channel = creditPurchaseChannel(entry.creditSource);
                      const isOpeningReceipt =
                        receiptMutation.isPending &&
                        receiptMutation.variables?.transactionId === entry.id;
                      return (
                        <tr key={entry.id} className="even:bg-muted">
                          <TableCell numeric>
                            {formatIsoDateString_UsaDateOnlyFormat(entry.date)}
                          </TableCell>
                          <TableCell>
                            {entry.kind === 'auto_top_up' ? 'Automatic top-up' : 'Credit purchase'}
                          </TableCell>
                          <TableCell numeric>{formatMicrodollars(entry.amount_mUsd)}</TableCell>
                          <TableCell numeric>
                            {entry.expiryDate
                              ? formatExpiryTimestamp(entry.expiryDate)
                              : 'Does not expire'}
                          </TableCell>
                          <TableCell>
                            {/* A pack bought in the app has no Stripe invoice: the
                                store's own record is its receipt. */}
                            {channel === 'app_store' ? (
                              <span className="type-body text-muted-foreground">
                                Receipt from the App Store
                              </span>
                            ) : channel === 'google_play' ? (
                              <span className="type-body text-muted-foreground">
                                Receipt from Google Play
                              </span>
                            ) : channel === 'card' ? (
                              <Button
                                variant="link"
                                className="h-auto p-0"
                                disabled={receiptMutation.isPending}
                                onClick={() => openReceipt(entry.id)}
                              >
                                {isOpeningReceipt ? (
                                  <>
                                    <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
                                    Opening...
                                  </>
                                ) : (
                                  <>
                                    View invoice <ExternalLink className="size-3" />
                                  </>
                                )}
                              </Button>
                            ) : null}
                          </TableCell>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {isPurchaseHistoryError && (
              <div className="flex flex-col items-center gap-3 px-6 py-8 text-center" role="alert">
                <p className="type-body text-destructive">Could not load purchase history.</p>
                <Button
                  variant="outline"
                  className="min-h-control-touch"
                  onClick={() => refetchPurchaseHistory()}
                >
                  Try again
                </Button>
              </div>
            )}
            {!isPurchaseHistoryError && purchaseHistoryData?.entries.length === 0 && (
              <div className="type-body text-muted-foreground px-6 py-12 text-center">
                No credit purchases yet.
              </div>
            )}
            {showPurchaseHistoryTable &&
              purchaseHistoryData &&
              (purchaseHistoryData.previousCursor !== null ||
                purchaseHistoryData.nextCursor !== null) && (
                <div className="border-border flex items-center justify-end gap-2 border-t px-6 py-3">
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-control-touch sm:min-h-0"
                    disabled={purchaseHistoryData.previousCursor === null}
                    onClick={() =>
                      setHistoryCursor(purchaseHistoryData?.previousCursor ?? historyCursor)
                    }
                  >
                    Previous
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-control-touch sm:min-h-0"
                    disabled={purchaseHistoryData.nextCursor === null}
                    onClick={() =>
                      setHistoryCursor(purchaseHistoryData?.nextCursor ?? historyCursor)
                    }
                  >
                    Next
                  </Button>
                </div>
              )}
          </CardContent>
        </Card>

        <Card className="overflow-hidden">
          <CardHeader>
            <CardTitle>Credit grants</CardTitle>
            <CardDescription>
              Free credits added to your account, including welcome, referral, promotional, and
              program grants.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {showGrantHistoryTable && (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[36rem]">
                  <thead>
                    <tr className="bg-muted border-b">
                      <TableHeaderCell>Grant date</TableHeaderCell>
                      <TableHeaderCell>Type</TableHeaderCell>
                      <TableHeaderCell>Credits added</TableHeaderCell>
                      <TableHeaderCell>Expires</TableHeaderCell>
                    </tr>
                  </thead>
                  <tbody className="divide-border divide-y">
                    {isGrantHistoryLoading && (
                      <tr>
                        <TableCell>
                          <Skeleton className="h-4 w-20" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-24" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-16" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-20" />
                        </TableCell>
                      </tr>
                    )}
                    {grantHistoryData?.grants.map(grant => (
                      <tr key={grant.id} className="even:bg-muted">
                        <TableCell numeric>
                          {formatIsoDateString_UsaDateOnlyFormat(grant.date)}
                        </TableCell>
                        <TableCell>{CREDIT_GRANT_KIND_LABELS[grant.kind]}</TableCell>
                        <TableCell numeric>{formatSignedCreditAmount(grant.amount_mUsd)}</TableCell>
                        <TableCell numeric>
                          {grant.expiryDate
                            ? formatExpiryTimestamp(grant.expiryDate)
                            : 'Does not expire'}
                        </TableCell>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {isGrantHistoryError && (
              <div className="flex flex-col items-center gap-3 px-6 py-8 text-center" role="alert">
                <p className="type-body text-destructive">Could not load credit grants.</p>
                {grantHistoryErrorRetryable && (
                  <Button
                    variant="outline"
                    className="min-h-control-touch"
                    onClick={() => refetchGrantHistory()}
                  >
                    Try again
                  </Button>
                )}
              </div>
            )}
            {!isGrantHistoryError &&
              !isGrantHistoryLoading &&
              (grantHistoryData?.grants.length ?? 0) === 0 && (
                <div className="type-body text-muted-foreground px-6 py-12 text-center">
                  No credit grants yet.
                </div>
              )}
            {showGrantHistoryTable && grantHistoryData?.hasMore && (
              <div className="type-label text-muted-foreground border-border border-t px-6 py-3">
                Showing the most recent credit grants. Older grants are not shown.
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="overflow-hidden">
          <CardHeader>
            <CardTitle>Credit deductions and adjustments</CardTitle>
            <CardDescription>
              Usage, expirations, and balance-neutral billing entries.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {showDeductionTable && (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[36rem]">
                  <thead>
                    <tr className="bg-muted border-b">
                      <TableHeaderCell>Date</TableHeaderCell>
                      <TableHeaderCell>Description</TableHeaderCell>
                      <TableHeaderCell>Type</TableHeaderCell>
                      <TableHeaderCell align="right">Amount</TableHeaderCell>
                    </tr>
                  </thead>
                  {isDeductionLoading ? (
                    <tbody className="divide-border divide-y">
                      <tr>
                        <TableCell>
                          <Skeleton className="h-4 w-20" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-32" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-16" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-16" />
                        </TableCell>
                      </tr>
                    </tbody>
                  ) : (
                    <CreditsDeductionRows groups={deductionGroups} />
                  )}
                </table>
              </div>
            )}
            {isDeductionError && (
              <div className="flex flex-col items-center gap-3 px-6 py-8 text-center" role="alert">
                <p className="type-body text-destructive">Could not load credit deductions.</p>
                {deductionErrorRetryable && (
                  <Button
                    variant="outline"
                    className="min-h-control-touch"
                    onClick={() => refetchDeductions()}
                  >
                    Try again
                  </Button>
                )}
              </div>
            )}
            {!isDeductionError && !isDeductionLoading && deductionGroups.length === 0 && (
              <div className="type-body text-muted-foreground px-6 py-12 text-center">
                No credit deductions or adjustments yet.
              </div>
            )}
            {showDeductionTable &&
              deductionData &&
              (deductionCursorStack.length > 0 || deductionData.nextCursor !== null) && (
                <div className="border-border flex items-center justify-end gap-2 border-t px-6 py-3">
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-control-touch sm:min-h-0"
                    disabled={deductionCursorStack.length === 0}
                    onClick={goToPreviousDeductionPage}
                  >
                    Previous
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-control-touch sm:min-h-0"
                    disabled={deductionData.nextCursor === null}
                    onClick={goToNextDeductionPage}
                  >
                    Next
                  </Button>
                </div>
              )}
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex items-start gap-3 py-3">
            <Info className="text-muted-foreground mt-0.5 size-4 shrink-0" />
            <p className="type-label text-muted-foreground">
              Credits are non-refundable. For questions about billing or credits, please{' '}
              <Link
                href={`mailto:${SUPPORT_EMAIL}`}
                className="text-link hover:text-link-hover hover:underline"
              >
                contact support
              </Link>
              .
            </p>
          </CardContent>
        </Card>
      </div>
    </PageLayout>
  );
}

export default function CreditsPageClient() {
  return (
    <Suspense>
      <CreditsPageContent />
    </Suspense>
  );
}
