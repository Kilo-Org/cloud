import {
  type ALLOCATION_REQUESTS,
  formatSandboxCapacity,
  formatSandboxProviderName,
  getSandboxAllocation,
  getSandboxAllocationProvider,
  getSandboxAllocationRequest,
  isSelectableSandboxAllocation,
  sandboxAllocationSchema,
  type SandboxAllocation,
  type SelectableSandboxAllocation,
} from './sandbox-presentation';
import { providerSupports } from './sandbox-provider-capabilities';

type AllocationProvider<A extends SandboxAllocation> =
  (typeof ALLOCATION_REQUESTS)[A]['provider']['id'];

/**
 * Selectable allocations whose provider is not Kilo-hosted containers, so the
 * false branch of {@link isReviewComputeAllocation} is truthful.
 */
export type ReviewComputeAllocation = {
  [A in SelectableSandboxAllocation]: AllocationProvider<A> extends 'cloudflare-containers'
    ? never
    : A;
}[SelectableSandboxAllocation];

export const KILO_HOSTED_REVIEW_COMPUTE_REASON =
  'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';

export const UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON =
  'This compute provider is not available for code reviews. Choose Kilo default or a supported BYOC allocation.';

export const REVIEW_COMPUTE_SELECTION_DISABLED_REASON =
  'Compute selection is not enabled for this organization';

export const REVIEW_COMPUTE_NOT_OFFERED_REASON = 'This compute allocation is no longer offered';

/**
 * The one owner of review allocation eligibility: the allocation must be
 * selectable, must not be a Kilo-hosted containers size, and its provider must
 * ship the SCM command-line tools reviews publish with.
 */
export function isReviewComputeAllocation(
  allocation: SandboxAllocation | undefined
): allocation is ReviewComputeAllocation {
  if (allocation === undefined || !isSelectableSandboxAllocation(allocation)) return false;
  const provider = getSandboxAllocationProvider(allocation);
  return provider !== 'cloudflare-containers' && providerSupports(provider, 'scmCliTools');
}

/**
 * Why an allocation cannot run a code review: undefined only for review-eligible
 * allocations, the hosted-container reason for Kilo-hosted sizes, and the
 * unsupported-provider reason otherwise.
 */
export function reviewComputeAllocationReason(
  allocation: SandboxAllocation | undefined
): string | undefined {
  if (isReviewComputeAllocation(allocation)) return undefined;
  if (
    allocation !== undefined &&
    isSelectableSandboxAllocation(allocation) &&
    getSandboxAllocationProvider(allocation) === 'cloudflare-containers'
  ) {
    return KILO_HOSTED_REVIEW_COMPUTE_REASON;
  }
  return UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON;
}

type ReviewComputeDestinationLike = {
  provider: { id: string; account: string };
  instanceType: string;
};

type ReviewComputeOptionInput = {
  allocation: ReviewComputeDestinationLike;
  unavailableReason?: string;
  repositoryUnavailableReason?: string;
};

type ReviewComputeCapabilitiesLike = {
  enabled: boolean;
  options: readonly ReviewComputeOptionInput[];
};

export type ReviewComputeOptionReason =
  | { kind: 'offer'; message: string }
  | { kind: 'kilo-hosted' }
  | { kind: 'unsupported-provider' };

export type ReviewComputeFallbackReason =
  | ReviewComputeOptionReason
  | { kind: 'selection-disabled' };

export type ReviewComputeUnavailableReason =
  | ReviewComputeOptionReason
  | { kind: 'disabled' }
  | { kind: 'not-offered' };

/** The user-facing copy for any review compute unavailability reason. */
export function reviewComputeReasonText(
  reason: ReviewComputeFallbackReason | ReviewComputeUnavailableReason
): string {
  switch (reason.kind) {
    case 'offer':
      return reason.message;
    case 'kilo-hosted':
      return KILO_HOSTED_REVIEW_COMPUTE_REASON;
    case 'unsupported-provider':
      return UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON;
    case 'selection-disabled':
    case 'disabled':
      return REVIEW_COMPUTE_SELECTION_DISABLED_REASON;
    case 'not-offered':
      return REVIEW_COMPUTE_NOT_OFFERED_REASON;
  }
}

function optionProviderId(allocation: unknown): string | undefined {
  if (typeof allocation !== 'object' || allocation === null || !('provider' in allocation)) {
    return undefined;
  }
  const provider = (allocation as { provider?: unknown }).provider;
  if (typeof provider !== 'object' || provider === null || !('id' in provider)) {
    return undefined;
  }
  const id = (provider as { id?: unknown }).id;
  return typeof id === 'string' ? id : undefined;
}

/**
 * Why an offer cannot be used for reviews. Review-ineligible allocations report
 * the shared eligibility reason instead of the server's offer reason, matching
 * the picker and notice on every surface; eligible offers otherwise report the
 * offer's reason before the repository reason.
 */
export function reviewComputeOptionReason(
  option: ReviewComputeOptionInput
): ReviewComputeOptionReason | undefined {
  const allocation = getSandboxAllocation(option.allocation);
  if (!isReviewComputeAllocation(allocation)) {
    const providerId =
      allocation === undefined
        ? optionProviderId(option.allocation)
        : getSandboxAllocationProvider(allocation);
    return {
      kind: providerId === 'cloudflare-containers' ? 'kilo-hosted' : 'unsupported-provider',
    };
  }
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return { kind: 'offer', message: reportedReason };
  }
  return undefined;
}

/** The provider and capacity label for a known allocation, without an offer. */
export function reviewComputeAllocationLabel(allocation: SandboxAllocation): string {
  const request = getSandboxAllocationRequest(allocation);
  return `${formatSandboxProviderName(request.provider)} · ${formatSandboxCapacity(request)}`;
}

/** The provider and capacity label shared by every picker and notice. */
export function reviewComputeOptionLabel(option: {
  allocation: ReviewComputeDestinationLike;
}): string {
  const allocation = getSandboxAllocation(option.allocation);
  if (allocation !== undefined) {
    return reviewComputeAllocationLabel(allocation);
  }
  return `${formatSandboxProviderName(option.allocation.provider)} · ${
    option.allocation.instanceType
  }`;
}

export function findReviewComputeOption<T extends { allocation: ReviewComputeDestinationLike }>(
  capabilities: { options: readonly T[] },
  allocation: string
): T | undefined {
  return capabilities.options.find(
    candidate => getSandboxAllocation(candidate.allocation) === allocation
  );
}

export type ReviewComputeChoice<Reason = ReviewComputeOptionReason> = {
  allocation: SelectableSandboxAllocation;
  label: string;
  /** Present when the offer exists but the owner cannot use it right now. */
  unavailableReason?: Reason;
};

/**
 * The allocations an organization can pick for code reviews: only review-eligible
 * offers. Unavailable review-eligible offers stay in the list so their reason
 * remains visible.
 */
export function reviewComputeChoices(
  capabilities: ReviewComputeCapabilitiesLike | undefined
): ReviewComputeChoice[];
export function reviewComputeChoices<Reason>(
  capabilities: ReviewComputeCapabilitiesLike | undefined,
  mapReason: (reason: ReviewComputeOptionReason) => Reason
): ReviewComputeChoice<Reason>[];
export function reviewComputeChoices<Reason = ReviewComputeOptionReason>(
  capabilities: ReviewComputeCapabilitiesLike | undefined,
  mapReason?: (reason: ReviewComputeOptionReason) => Reason
): ReviewComputeChoice<Reason>[] {
  if (!capabilities?.enabled) return [];
  return capabilities.options.flatMap(option => {
    const allocation = getSandboxAllocation(option.allocation);
    if (!isReviewComputeAllocation(allocation)) return [];
    const reason = reviewComputeOptionReason(option);
    const unavailableReason =
      reason === undefined
        ? undefined
        : mapReason === undefined
          ? (reason as unknown as Reason)
          : mapReason(reason);
    return [
      {
        allocation,
        label: reviewComputeOptionLabel(option),
        ...(unavailableReason === undefined ? {} : { unavailableReason }),
      },
    ];
  });
}

/** Why a saved value is not a usable offer, when it is not. */
export function savedReviewComputeReason(
  capabilities: ReviewComputeCapabilitiesLike | undefined,
  savedAllocation: string
): ReviewComputeUnavailableReason | undefined {
  if (capabilities === undefined) return undefined;
  if (!capabilities.enabled) return { kind: 'disabled' };
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) return { kind: 'not-offered' };
  return reviewComputeOptionReason(option);
}

export type ReviewComputeNoticeKind =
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
  capabilities: ReviewComputeCapabilitiesLike | undefined
): ReviewComputeNoticeKind | undefined {
  if (allocation === null) return { kind: 'default' };
  if (capabilities === undefined) return undefined;
  if (!capabilities.enabled) {
    return { kind: 'fallback', reason: { kind: 'selection-disabled' } };
  }
  const option = findReviewComputeOption(capabilities, allocation);
  if (option === undefined) return { kind: 'fallback' };
  const reason = reviewComputeOptionReason(option);
  if (reason !== undefined) return { kind: 'fallback', reason };
  return { kind: 'byoc', label: reviewComputeOptionLabel(option) };
}

export type ReviewComputeRatePlan = {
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
  kind: { kind: 'default' | 'byoc' | 'fallback'; label?: string; reason?: unknown } | undefined;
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

export type ReviewComputePolicy = 'included' | 'rollout' | 'unavailable';

export type ReviewComputePolicyStatus = {
  policy?: 'charged' | 'exempt' | 'shadow';
  admitted?: boolean;
};

/** The billing policy tier shared by every compute pricing surface. */
export function reviewComputePolicy(
  rate: ReviewComputePolicyStatus
): ReviewComputePolicy | undefined {
  if (rate.policy === 'exempt') return 'included';
  if (rate.policy === 'shadow') return rate.admitted ? 'rollout' : 'unavailable';
  return undefined;
}

/** The display label for a billing policy tier. */
export function reviewComputePolicyLabel(status: ReviewComputePolicyStatus): string | undefined {
  const policy = reviewComputePolicy(status);
  if (policy === 'included') return 'Included';
  if (policy === 'rollout') return 'No charge (rollout)';
  if (policy === 'unavailable') return 'Unavailable';
  return undefined;
}

export type ReviewComputeRateLike = ReviewComputePolicyStatus & {
  enabled: boolean;
  hourlyUsd: number | null;
  placement?: string;
};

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
  rate: ReviewComputeRateLike | undefined;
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
