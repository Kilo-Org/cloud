/* eslint-disable max-lines -- cohesive compute notice state and rate plan helpers */
import {
  getSandboxAllocation,
  getSandboxAllocationProvider,
  type SandboxAllocation,
  sandboxAllocationSchema,
} from '@kilocode/app-shared/cloud-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { isReviewComputeAllocation, reviewComputeOptionLabel } from '@/lib/code-reviewer-compute';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type SandboxSelectionCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];
type SandboxSelectionOption = SandboxSelectionCapabilities['options'][number];
type ReviewComputeRate = RouterOutputs['computeBilling']['codeReviewRate'];

function findReviewComputeOption(
  capabilities: SandboxSelectionCapabilities,
  allocation: string
): SandboxSelectionOption | undefined {
  return capabilities.options.find(
    candidate => getSandboxAllocation(candidate.allocation) === allocation
  );
}

export type ReviewComputeFallbackReason =
  | { kind: 'offer'; message: string }
  | { kind: 'selection-disabled' }
  | { kind: 'kilo-hosted' }
  | { kind: 'unsupported-provider' };

function reviewComputeOptionReason(
  option: SandboxSelectionOption
): ReviewComputeFallbackReason | undefined {
  const allocation = getSandboxAllocation(option.allocation);
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return { kind: 'offer', message: reportedReason };
  }
  if (!isReviewComputeAllocation(allocation)) {
    if (
      allocation === undefined ||
      getSandboxAllocationProvider(allocation) !== 'cloudflare-containers'
    ) {
      return { kind: 'unsupported-provider' };
    }
    return { kind: 'kilo-hosted' };
  }
  return undefined;
}

type ReviewComputeNoticeKind =
  | { kind: 'default' }
  | { kind: 'byoc'; label: string }
  | { kind: 'fallback'; reason?: ReviewComputeFallbackReason };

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
  if (allocation === null) {
    return { kind: 'default' };
  }
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return { kind: 'fallback', reason: { kind: 'selection-disabled' } };
  }
  const option = findReviewComputeOption(capabilities, allocation);
  if (option === undefined) {
    return { kind: 'fallback' };
  }
  const reason = reviewComputeOptionReason(option);
  if (reason !== undefined) {
    return { kind: 'fallback', reason };
  }
  return { kind: 'byoc', label: reviewComputeOptionLabel(option) };
}

type ReviewComputeRatePlan = {
  defaultEnabled: boolean;
  allocationEnabled: boolean;
  active: 'default' | 'allocation' | undefined;
  allocation?: SandboxAllocation;
};

/**
 * Chooses which candidate `computeBilling.codeReviewRate` queries to schedule.
 * While a chosen allocation's offers are loading, both the default and
 * allocation-scoped candidates run in parallel so pricing does not wait for a
 * second client-server round trip. Once the offers resolve, only the active
 * candidate stays enabled: the allocation query for an offered BYOC
 * allocation, or the default query for fallbacks and the Kilo default.
 */
export function reviewComputeRatePlan({
  organizationId,
  allocation,
  kind,
}: {
  organizationId?: string;
  allocation: string | null;
  kind: ReviewComputeNoticeKind | undefined;
}): ReviewComputeRatePlan {
  const parsed = allocation === null ? undefined : sandboxAllocationSchema.safeParse(allocation);
  const parsedAllocation = parsed?.success ? parsed.data : undefined;
  const allocationInput = parsedAllocation === undefined ? {} : { allocation: parsedAllocation };

  if (allocation === null) {
    return {
      ...allocationInput,
      defaultEnabled: true,
      allocationEnabled: false,
      active: 'default',
    };
  }
  if (organizationId === undefined) {
    return {
      ...allocationInput,
      defaultEnabled: false,
      allocationEnabled: false,
      active: undefined,
    };
  }
  if (kind === undefined) {
    return {
      ...allocationInput,
      defaultEnabled: true,
      allocationEnabled: parsedAllocation !== undefined,
      active: undefined,
    };
  }
  if (kind.kind === 'byoc' && parsedAllocation !== undefined) {
    return {
      ...allocationInput,
      defaultEnabled: false,
      allocationEnabled: true,
      active: 'allocation',
    };
  }
  return { ...allocationInput, defaultEnabled: true, allocationEnabled: false, active: 'default' };
}

type ReviewComputePolicy = 'included' | 'rollout' | 'unavailable';

function reviewComputePolicy(rate: ReviewComputeRate): ReviewComputePolicy | undefined {
  if (rate.policy === 'exempt') {
    return 'included';
  }
  if (rate.policy === 'shadow') {
    return rate.admitted ? 'rollout' : 'unavailable';
  }
  return undefined;
}

export type CodeReviewComputeNoticeState =
  | {
      kind: 'fallback';
      reason?: ReviewComputeFallbackReason;
      rate?: { policy?: ReviewComputePolicy; hourlyUsd: number | null };
    }
  | { kind: 'byoc'; label: string }
  | { kind: 'error' }
  | { kind: 'policy'; policy: ReviewComputePolicy }
  | { kind: 'paid'; hourlyUsd: number | null };

/**
 * Resolves what the notice should render from the offers, notice kind and
 * active rate. A saved allocation is described only after its offer is known;
 * showing the fallback copy while the offers load or after a failed refresh
 * would disagree with the picker. A disabled billing response hides the notice
 * rather than advertising pricing for compute that is not charged.
 */
export function resolveCodeReviewComputeNoticeState({
  organizationId,
  allocation,
  kind,
  offers,
  rate,
  rateError,
}: {
  organizationId?: string;
  allocation: string | null;
  kind: ReviewComputeNoticeKind | undefined;
  offers: { isPending: boolean; isError: boolean };
  rate: ReviewComputeRate | undefined;
  rateError: boolean;
}): CodeReviewComputeNoticeState | null {
  if (
    (allocation !== null && organizationId === undefined) ||
    kind === undefined ||
    (allocation !== null && (offers.isPending || offers.isError))
  ) {
    return null;
  }

  const policy = rate === undefined ? undefined : reviewComputePolicy(rate);
  const fallback =
    kind.kind === 'fallback' || (kind.kind === 'byoc' && rate?.placement === 'dedicated');
  if (fallback && !rateError) {
    return {
      kind: 'fallback',
      ...(kind.kind === 'fallback' && kind.reason !== undefined ? { reason: kind.reason } : {}),
      ...(rate === undefined || (policy === undefined && !rate.enabled)
        ? {}
        : {
            rate: {
              ...(policy === undefined ? {} : { policy }),
              hourlyUsd: rate.hourlyUsd,
            },
          }),
    };
  }
  if (kind.kind === 'byoc' && !rateError && rate !== undefined) {
    return { kind: 'byoc', label: kind.label };
  }
  if (rateError) {
    return { kind: 'error' };
  }
  if (policy !== undefined) {
    return { kind: 'policy', policy };
  }
  if (rate === undefined || !rate.enabled) {
    return null;
  }
  return { kind: 'paid', hourlyUsd: rate.hourlyUsd };
}
