'use client';

import { useQuery } from '@tanstack/react-query';
import { Server } from 'lucide-react';
import {
  reviewComputeNoticeKind as sharedReviewComputeNoticeKind,
  reviewComputeRatePlan as sharedReviewComputeRatePlan,
  reviewComputeReasonText,
  type ReviewComputeNoticeKind as SharedReviewComputeNoticeKind,
  type ReviewComputeRatePlan as SharedReviewComputeRatePlan,
  type SandboxSelectionCapabilities,
} from '@kilocode/app-shared/cloud-agent';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { computePolicyLabel, formatHourlyRate } from '@/lib/cloud-agent/compute-price';
import { useTRPC } from '@/lib/trpc/utils';

export type ReviewComputeNoticeKind =
  | { kind: 'default' }
  | { kind: 'byoc'; label: string }
  | { kind: 'fallback'; reason?: string };

function withTextReason(
  kind: SharedReviewComputeNoticeKind | undefined
): ReviewComputeNoticeKind | undefined {
  if (kind === undefined) return undefined;
  if (kind.kind !== 'fallback') return kind;
  return kind.reason === undefined
    ? { kind: 'fallback' }
    : { kind: 'fallback', reason: reviewComputeReasonText(kind.reason) };
}

/**
 * What the notice can truthfully say about the review's compute. A selection is
 * only described when the review offers currently include it; a saved choice
 * that stopped being offered falls back to the Kilo default at dispatch, so the
 * notice names that fallback and promises nothing about the old choice.
 */
export function reviewComputeNoticeKind(
  allocation: string | null,
  capabilities: SandboxSelectionCapabilities | undefined
): ReviewComputeNoticeKind | undefined {
  return withTextReason(sharedReviewComputeNoticeKind(allocation, capabilities));
}

export type ReviewComputeRatePlan = SharedReviewComputeRatePlan;

export function reviewComputeRatePlan(args: {
  organizationId?: string;
  allocation: string | null;
  kind: ReviewComputeNoticeKind | undefined;
}): ReviewComputeRatePlan {
  return sharedReviewComputeRatePlan(args);
}

export function CodeReviewComputeNotice({
  organizationId,
  repositoryType,
  allocation = null,
}: {
  organizationId?: string;
  repositoryType: 'github' | 'gitlab' | 'bitbucket';
  allocation?: string | null;
}) {
  const trpc = useTRPC();
  // Same input and key as the Compute field, so both controls read one result.
  const offers = useQuery({
    ...trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId: organizationId ?? '',
      repositoryType,
      capability: 'review',
    }),
    enabled: organizationId !== undefined && allocation !== null,
  });
  const kind = reviewComputeNoticeKind(allocation, offers.data);
  const ratePlan = reviewComputeRatePlan({ organizationId, allocation, kind });
  const defaultRate = useQuery({
    ...trpc.computeBilling.codeReviewRate.queryOptions({ organizationId }),
    enabled: ratePlan.defaultEnabled,
  });
  const allocationRate = useQuery({
    ...trpc.computeBilling.codeReviewRate.queryOptions({
      organizationId,
      ...(ratePlan.allocation === undefined ? {} : { allocation: ratePlan.allocation }),
    }),
    enabled: ratePlan.allocationEnabled,
  });
  const activeRate = ratePlan.active === 'allocation' ? allocationRate : defaultRate;

  // A selected allocation is described only after its offer is known; showing
  // the fallback copy while the offers load or after a failed refresh would
  // disagree with the picker.
  if (
    (allocation !== null && organizationId === undefined) ||
    kind === undefined ||
    (allocation !== null && (offers.isPending || offers.isError))
  ) {
    return null;
  }

  const label = activeRate.data && computePolicyLabel(activeRate.data);
  const fallback =
    kind.kind === 'fallback' ||
    (kind.kind === 'byoc' && activeRate.data?.placement === 'dedicated');
  if (fallback && !activeRate.isError) {
    return (
      <Alert>
        <Server aria-hidden="true" />
        <AlertTitle className="line-clamp-none">Selected compute is unavailable</AlertTitle>
        <AlertDescription>
          <p>
            {(kind.kind === 'fallback' && kind.reason) ||
              'The selected compute allocation is unavailable.'}
          </p>
          <p>Code reviews run on the Kilo default compute.</p>
          {activeRate.data && (
            <p>
              {label ??
                (activeRate.data.hourlyUsd != null
                  ? formatHourlyRate(activeRate.data.hourlyUsd)
                  : 'Price unavailable')}
            </p>
          )}
        </AlertDescription>
      </Alert>
    );
  }

  if (kind.kind === 'byoc' && !activeRate.isError && activeRate.data?.placement === 'byoc') {
    return (
      <Alert>
        <Server aria-hidden="true" />
        <AlertTitle className="line-clamp-none">Code reviews use your cloud compute</AlertTitle>
        <AlertDescription>
          <p>
            Each code review runs on {kind.label}. Your cloud provider bills that compute to your
            account; Kilo credits cover model usage only.
          </p>
        </AlertDescription>
      </Alert>
    );
  }

  if (activeRate.isError) {
    return (
      <Alert>
        <Server aria-hidden="true" />
        <AlertTitle className="line-clamp-none">Cloud Agent pricing is unavailable</AlertTitle>
        <AlertDescription>
          <p>
            Code reviews use Cloud Agents. We could not verify compute billing for this account.
          </p>
          <button type="button" className="underline" onClick={() => void activeRate.refetch()}>
            Retry
          </button>
        </AlertDescription>
      </Alert>
    );
  }
  if (label)
    return (
      <Alert>
        <Server aria-hidden="true" />
        <AlertTitle>Code review compute</AlertTitle>
        <AlertDescription>{label}</AlertDescription>
      </Alert>
    );
  if (!activeRate.data?.enabled) return null;

  return (
    <Alert>
      <Server aria-hidden="true" />
      <AlertTitle className="line-clamp-none">Code reviews use paid Cloud Agents</AlertTitle>
      <AlertDescription>
        <p>Each code review uses Cloud Agent compute, a paid resource.</p>
        <p>
          Compute usage:{' '}
          <span className="font-medium">
            {activeRate.data.hourlyUsd === null
              ? 'Price unavailable'
              : formatHourlyRate(activeRate.data.hourlyUsd)}
          </span>
          . Compute costs are charged to your Kilo credits, separately from model usage.
        </p>
      </AlertDescription>
    </Alert>
  );
}
