'use client';

import { useQuery } from '@tanstack/react-query';
import { Server } from 'lucide-react';
import {
  reviewComputeNoticeKind as sharedReviewComputeNoticeKind,
  reviewComputeRatePlan,
  type ReviewComputeNoticeKind as SharedReviewComputeNoticeKind,
} from '@kilocode/app-shared/code-review';
import { type SandboxSelectionCapabilities } from '@kilocode/worker-utils/sandbox-allocation';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { computePolicyLabel, formatHourlyRate } from '@/lib/cloud-agent/compute-price';
import { useTRPC } from '@/lib/trpc/utils';
import { reviewComputeOptionReason } from './review-compute-offers';

export { reviewComputeRatePlan };
export type { ReviewComputeRatePlan } from '@kilocode/app-shared/code-review';

export type ReviewComputeNoticeKind = SharedReviewComputeNoticeKind;

export function reviewComputeNoticeKind(
  allocation: string | null,
  capabilities: SandboxSelectionCapabilities | undefined
): ReviewComputeNoticeKind | undefined {
  return sharedReviewComputeNoticeKind<SandboxSelectionCapabilities['options'][number], string>({
    allocation,
    capabilities,
    selectionDisabledReason: 'Compute selection is not enabled for this organization',
    optionReason: reviewComputeOptionReason,
  });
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

  if (
    kind.kind === 'byoc' &&
    !activeRate.isError &&
    activeRate.data !== undefined &&
    activeRate.data.placement !== 'dedicated'
  ) {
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
