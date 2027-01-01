'use client';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { PageContainer } from '@/components/layouts/PageContainer';
import { CodeReviewStreamView } from '@/components/code-reviews/CodeReviewStreamView';
import { getCodeReviewDetailPollInterval } from '@/components/code-reviews/code-review-stream-behavior';
import { CouncilGovernancePanel } from '@/components/code-reviews/CouncilGovernancePanel';
import { formatTokenCount } from '@/lib/code-reviews/summary/usage-footer';
import { getCodeReviewJobsHref } from '@/lib/code-reviews/code-review-links';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import { getCodeReviewCancellationCopy } from '@/lib/code-reviews/cancellation-copy';
import { getCodeReviewFailureRecovery } from '@/lib/code-reviews/error-recovery';
import { getCodeReviewTerminalReasonCopy } from '@/lib/code-reviews/terminal-reason-copy';
import {
  formatSessionCost,
  formatSessionTotalCost,
  isRenderableSessionCost,
} from '@/components/cloud-agent-next/session-cost-breakdown';
import { ExternalLink, GitPullRequest, Loader2, ArrowLeft, RotateCcw, Ban } from 'lucide-react';
import { getCodeReviewStatusIcon } from '@/components/code-reviews/code-review-status-icons';
import { useTRPC } from '@/lib/trpc/utils';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { TimeAgo } from '@/components/shared/TimeAgo';
import { TRPCClientError } from '@trpc/client';
import { toast } from 'sonner';
import { useCallback, useRef } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  CODE_REVIEW_STATUS_LABELS,
  canRetriggerReview,
  isCancellableReviewStatus,
  isInFlightReviewStatus,
  type CodeReviewStatus,
} from '@kilocode/app-shared/code-review';

type CodeReviewDetailClientProps = {
  reviewId: string;
};

// Review detail can be server-rendered from a hydrated query, so timestamps must
// format identically on the server and client regardless of the runtime timezone.
const REVIEW_DATE_TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
});

function formatReviewDateTime(value: string): string {
  // Drop the comma between the date and time to preserve the previous layout.
  return REVIEW_DATE_TIME_FORMATTER.format(new Date(value)).replace(/, (?=\d{2}:)/, ' ');
}

export function CodeReviewDetailClient({ reviewId }: CodeReviewDetailClientProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const handleComplete = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: trpc.codeReviews.get.queryKey({ reviewId }),
    });
  }, [queryClient, reviewId, trpc]);

  const lastPollableReviewRef = useRef<{
    status: string;
    agentVersion: string | null | undefined;
  } | null>(null);
  const { data, isLoading, error } = useQuery({
    ...trpc.codeReviews.get.queryOptions({ reviewId }),
    refetchInterval: query => {
      const result = query.state.data;
      if (result?.success) {
        const interval = getCodeReviewDetailPollInterval(
          result.review.status,
          result.review.agent_version
        );
        lastPollableReviewRef.current =
          interval === false
            ? null
            : { status: result.review.status, agentVersion: result.review.agent_version };
        return interval;
      }
      // Transient failures resolve `{ success: false }` instead of throwing, so
      // keep the fallback poll alive based on the last known in-flight review.
      const lastPollableReview = lastPollableReviewRef.current;
      if (!lastPollableReview) return false;
      return getCodeReviewDetailPollInterval(
        lastPollableReview.status,
        lastPollableReview.agentVersion
      );
    },
  });

  const handleStreamStatusChange = useCallback(
    (status: string) => {
      if (!data?.success || status === data.review.status) return;
      void queryClient.invalidateQueries({
        queryKey: trpc.codeReviews.get.queryKey({ reviewId }),
      });
    },
    [data, queryClient, reviewId, trpc]
  );

  const retriggerMutation = useMutation(
    trpc.codeReviews.retrigger.mutationOptions({
      onSuccess: async result => {
        if (!result.success) {
          // Dispatch marked the review failed again, so the retry never started.
          toast.error('Failed to retrigger code review', { description: result.error });
        } else {
          toast.success('Code review retriggered', {
            description: 'The code review has been queued for processing.',
          });
        }
        await queryClient.invalidateQueries({
          queryKey: trpc.codeReviews.get.queryKey({ reviewId }),
        });
      },
      onError: err => {
        toast.error('Failed to retrigger code review', { description: err.message });
      },
    })
  );

  const cancelMutation = useMutation(
    trpc.codeReviews.cancel.mutationOptions({
      onSuccess: async () => {
        toast.success('Code review cancelled');
        await queryClient.invalidateQueries({
          queryKey: trpc.codeReviews.get.queryKey({ reviewId }),
        });
      },
      onError: err => {
        toast.error('Failed to cancel code review', { description: err.message });
      },
    })
  );

  if (isLoading) {
    return (
      <PageContainer>
        <div className="flex items-center justify-center py-20">
          <Loader2 className="text-muted-foreground h-8 w-8 animate-spin" />
        </div>
      </PageContainer>
    );
  }

  if (error || !data?.success) {
    if (error instanceof TRPCClientError && error.data?.code === 'NOT_FOUND') {
      return notFound();
    }
    return (
      <PageContainer>
        <div className="py-20 text-center">
          <h2 className="text-xl font-semibold">Code review not found</h2>
          <p className="text-muted-foreground mt-2">
            This code review may have been deleted or you don&apos;t have access to it.
          </p>
          <Link href="/code-reviews" className="mt-4 inline-block">
            <Button variant="outline">
              <ArrowLeft className="mr-2 h-4 w-4" />
              Back to Code Reviews
            </Button>
          </Link>
        </div>
      </PageContainer>
    );
  }

  const review = data.review;
  const latestAttempt = data.attempts.at(-1);
  const displaySessionId =
    review.session_id ??
    review.cli_session_id ??
    latestAttempt?.session_id ??
    latestAttempt?.cli_session_id ??
    null;
  const status = review.status as CodeReviewStatus;
  const statusInfo = getCodeReviewStatusIcon(status);
  const statusLabel = CODE_REVIEW_STATUS_LABELS[status] ?? review.status;
  const StatusIcon = statusInfo.icon;
  const showStreamView = status !== 'pending';
  const canRetry = canRetriggerReview(review);
  const canCancel = isCancellableReviewStatus(status);
  const terminalReasonCopy = getCodeReviewTerminalReasonCopy(review.terminal_reason, {
    platform: review.platform,
    organizationId: review.owned_by_organization_id ?? undefined,
  });
  const failureRecovery = canRetry
    ? (getCodeReviewFailureRecovery(
        review.error_message,
        review.owned_by_organization_id ?? undefined
      ) ??
      terminalReasonCopy?.recovery ??
      null)
    : null;
  const prLabel = review.platform === 'gitlab' ? 'MR' : 'PR';
  const prUrl = toSafeHttpUrl(review.pr_url);
  const jobsHref = getCodeReviewJobsHref(review.platform, review.owned_by_organization_id);
  // Billing-derived session cost is authoritative when available; fall back to the
  // orchestrator-accumulated review cost when the billing lookup has nothing (no
  // linked session, an in-flight review, or a failed lookup).
  const sessionCostMusd = data.sessionCostMusd ?? review.total_cost_musd;
  // Reasons with customer-facing copy render muted rather than destructive: the
  // cause is stated plainly and there is nothing broken on our side to alarm
  // about. Checked before the cancellation copy so the specific reason wins, and
  // both before the raw error_message.
  const cancellationCopy = getCodeReviewCancellationCopy({
    status: review.status,
    terminalReason: review.terminal_reason,
    errorMessage: review.error_message,
    platform: review.platform,
  });
  const reviewMessage = terminalReasonCopy
    ? {
        label: terminalReasonCopy.label,
        message: terminalReasonCopy.message,
        className: 'border-border bg-muted/30 text-muted-foreground',
      }
    : cancellationCopy
      ? {
          label: cancellationCopy.label,
          message: cancellationCopy.message,
          className: 'border-border bg-muted/30 text-muted-foreground',
        }
      : review.error_message
        ? {
            label: 'Error',
            message: review.error_message,
            className: 'border-destructive/30 bg-destructive/10 text-destructive',
          }
        : null;
  return (
    <PageContainer>
      {/* Back link */}
      <Link
        href={jobsHref}
        className="text-muted-foreground hover:text-foreground inline-flex min-h-11 items-center gap-1 text-sm transition-colors sm:min-h-9"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to Code Review Jobs
      </Link>

      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-3">
            <GitPullRequest className="text-muted-foreground h-6 w-6 shrink-0" />
            <h1 className="text-2xl font-bold">{review.pr_title}</h1>
          </div>
          <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm">
            <span>{review.repo_full_name}</span>
            <span>&middot;</span>
            {prUrl ? (
              <a
                href={prUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:text-foreground inline-flex items-center gap-1 transition-colors"
              >
                {prLabel} #{review.pr_number}
                <ExternalLink className="h-3 w-3" />
              </a>
            ) : (
              <span>
                {prLabel} #{review.pr_number}
              </span>
            )}
            <span>&middot;</span>
            <span>by @{review.pr_author}</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {review.agent_version && (
            <Badge variant="outline" className="mt-1 text-xs whitespace-nowrap">
              {review.agent_version}
            </Badge>
          )}
          <Badge variant={statusInfo.variant} className="mt-1 gap-1.5 text-sm whitespace-nowrap">
            <StatusIcon className={`h-4 w-4 ${status === 'running' ? 'animate-spin' : ''}`} />
            {statusLabel}
          </Badge>
        </div>
      </div>

      {/* Details card */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Review Details</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-1 gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">Branch</dt>
              <dd className="font-medium">
                {review.head_ref} &rarr; {review.base_ref}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Commit</dt>
              <dd className="font-mono text-xs">{review.head_sha.slice(0, 12)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Platform</dt>
              <dd className="capitalize">{review.platform}</dd>
            </div>
            {review.model && (
              <div>
                <dt className="text-muted-foreground">Model</dt>
                <dd className="break-all">{review.model}</dd>
              </div>
            )}
            {displaySessionId && (
              <div>
                <dt className="text-muted-foreground">Session</dt>
                <dd title={displaySessionId} className="font-mono text-xs break-all">
                  {displaySessionId}
                </dd>
              </div>
            )}
            <div>
              <dt className="text-muted-foreground">Created</dt>
              <dd>
                {formatReviewDateTime(review.created_at)}
                <span className="text-muted-foreground ml-1 text-xs">
                  (<TimeAgo timestamp={review.created_at} />)
                </span>
              </dd>
            </div>
            {review.started_at && (
              <div>
                <dt className="text-muted-foreground">Started</dt>
                <dd>
                  {formatReviewDateTime(review.started_at)}
                  <span className="text-muted-foreground ml-1 text-xs">
                    (<TimeAgo timestamp={review.started_at} />)
                  </span>
                </dd>
              </div>
            )}
            {review.completed_at && (
              <div>
                <dt className="text-muted-foreground">Completed</dt>
                <dd>
                  {formatReviewDateTime(review.completed_at)}
                  <span className="text-muted-foreground ml-1 text-xs">
                    (<TimeAgo timestamp={review.completed_at} />)
                  </span>
                </dd>
              </div>
            )}
            {sessionCostMusd != null && isRenderableSessionCost(sessionCostMusd / 1_000_000) && (
              <div>
                <dt className="text-muted-foreground">Model cost</dt>
                <dd>{formatSessionCost(sessionCostMusd / 1_000_000)}</dd>
              </div>
            )}
            {data.containerCostMusd != null && (
              <div>
                <dt className="text-muted-foreground">Compute cost</dt>
                <dd>{formatSessionTotalCost(data.containerCostMusd / 1_000_000)}</dd>
              </div>
            )}
            <div>
              <dt className="text-muted-foreground">Tokens</dt>
              <dd className="tabular-nums">
                Input {formatTokenCount(data.tokenUsage.input)} / Output{' '}
                {formatTokenCount(data.tokenUsage.output)} / Cached{' '}
                {formatTokenCount(data.tokenUsage.cached)}
              </dd>
            </div>
          </dl>

          {reviewMessage && (
            <div className={`mt-4 rounded-md border p-3 text-sm ${reviewMessage.className}`}>
              <strong>{reviewMessage.label}:</strong> {reviewMessage.message}
            </div>
          )}

          {/* Action buttons */}
          {(canCancel || canRetry || failureRecovery) && (
            <div className="mt-4 flex gap-2">
              {canCancel && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => cancelMutation.mutate({ reviewId })}
                  disabled={cancelMutation.isPending}
                  className="gap-2"
                >
                  <Ban className={`h-3 w-3 ${cancelMutation.isPending ? 'animate-spin' : ''}`} />
                  {cancelMutation.isPending ? 'Cancelling...' : 'Cancel'}
                </Button>
              )}
              {canRetry && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => retriggerMutation.mutate({ reviewId })}
                  disabled={retriggerMutation.isPending}
                  className="gap-2"
                >
                  <RotateCcw
                    className={`h-3 w-3 ${retriggerMutation.isPending ? 'animate-spin [animation-direction:reverse]' : ''}`}
                  />
                  {retriggerMutation.isPending ? 'Retrying...' : 'Retry'}
                </Button>
              )}
              {failureRecovery && (
                <Button variant="outline" size="sm" asChild className="gap-2">
                  <Link href={failureRecovery.href}>
                    {failureRecovery.label}
                    <ExternalLink className="h-3 w-3" />
                  </Link>
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Council results (council runs only) */}
      {review.review_type === 'council' && (
        <CouncilGovernancePanel
          councilResult={review.council_result}
          awaitingResults={isInFlightReviewStatus(status)}
        />
      )}

      {/* Session log / live stream */}
      {showStreamView && (
        <CodeReviewStreamView
          reviewId={reviewId}
          attempts={data.attempts}
          reviewStatusHint={review.status}
          agentVersionHint={review.agent_version}
          organizationIdHint={review.owned_by_organization_id ?? undefined}
          isOrganizationReviewHint={Boolean(review.owned_by_organization_id)}
          onComplete={handleComplete}
          onStatusChange={handleStreamStatusChange}
        />
      )}
    </PageContainer>
  );
}
