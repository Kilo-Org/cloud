'use client';

import { useQuery } from '@tanstack/react-query';
import { Server } from 'lucide-react';
import {
  getSandboxAllocation,
  type CloudflareContainersInstance,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  formatSandboxCapacity,
  formatSandboxProviderName,
} from '@/components/cloud-agent-next/sandbox-selection';
import {
  formatHourlyRate,
  formatComputePrice,
  kiloContainersInstance,
} from '@/lib/cloud-agent/compute-price';
import { useTRPC } from '@/lib/trpc/utils';

export type ReviewComputeNoticeKind =
  | { kind: 'default' }
  | { kind: 'kilo-container'; label: string; instance: CloudflareContainersInstance }
  | { kind: 'byoc'; label: string }
  | { kind: 'fallback'; reason?: string };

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
  if (allocation === null) return { kind: 'default' };
  if (capabilities === undefined) return undefined;
  const option = capabilities.options.find(
    candidate => getSandboxAllocation(candidate.allocation) === allocation
  );
  const reason = option?.unavailableReason ?? option?.repositoryUnavailableReason;
  if (option === undefined || reason !== undefined) {
    return { kind: 'fallback', ...(reason === undefined ? {} : { reason }) };
  }
  const label = `${formatSandboxProviderName(option.allocation.provider)} · ${formatSandboxCapacity(option.allocation)}`;
  const instance = kiloContainersInstance(option.allocation);
  return instance ? { kind: 'kilo-container', label, instance } : { kind: 'byoc', label };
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
  const defaultRate = useQuery({
    ...trpc.computeBilling.codeReviewRate.queryOptions({ organizationId }),
    enabled: kind?.kind === 'default',
  });
  const containerRates = useQuery(
    trpc.computeBilling.rates.queryOptions(undefined, {
      enabled: kind?.kind === 'kilo-container',
    })
  );

  // A selected allocation is described only after its offer is known; showing
  // the fallback copy while the offers load or after a failed refresh would
  // disagree with the picker.
  if (kind === undefined || (allocation !== null && (offers.isPending || offers.isError))) {
    return null;
  }

  if (kind.kind === 'fallback') {
    return (
      <Alert>
        <Server aria-hidden="true" />
        <AlertTitle className="line-clamp-none">Selected compute is unavailable</AlertTitle>
        <AlertDescription>
          <p>{kind.reason ?? 'The selected compute allocation is unavailable.'}</p>
          <p>Code reviews run on the Kilo default compute.</p>
        </AlertDescription>
      </Alert>
    );
  }

  if (kind.kind === 'byoc') {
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

  if (kind.kind === 'kilo-container') {
    if (containerRates.isPending) return null;
    const rate = containerRates.data?.find(candidate => candidate.instance === kind.instance);
    return (
      <Alert>
        <Server aria-hidden="true" />
        <AlertTitle className="line-clamp-none">Code reviews use Cloud Agent compute</AlertTitle>
        <AlertDescription>
          <p>Each code review runs on {kind.label}.</p>
          <p>
            Compute price:{' '}
            <span className="font-medium">{formatComputePrice(rate?.hourlyUsd)}</span>. Compute is
            charged according to this account&apos;s compute billing mode, separately from model
            usage.
          </p>
        </AlertDescription>
      </Alert>
    );
  }

  if (defaultRate.isError) {
    return (
      <Alert>
        <Server aria-hidden="true" />
        <AlertTitle className="line-clamp-none">Cloud Agent pricing is unavailable</AlertTitle>
        <AlertDescription>
          <p>
            Code reviews use Cloud Agents. We could not verify compute billing for this account.
          </p>
          <button type="button" className="underline" onClick={() => void defaultRate.refetch()}>
            Retry
          </button>
        </AlertDescription>
      </Alert>
    );
  }
  if (!defaultRate.data?.enabled) return null;

  return (
    <Alert>
      <Server aria-hidden="true" />
      <AlertTitle className="line-clamp-none">Code reviews use paid Cloud Agents</AlertTitle>
      <AlertDescription>
        <p>Each code review uses Cloud Agent compute, a paid resource.</p>
        <p>
          Compute usage:{' '}
          <span className="font-medium">
            {defaultRate.data.hourlyUsd === null
              ? 'Price unavailable'
              : formatHourlyRate(defaultRate.data.hourlyUsd)}
          </span>
          . Compute costs are charged to your Kilo credits, separately from model usage.
        </p>
      </AlertDescription>
    </Alert>
  );
}
