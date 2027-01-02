import {
  formatSandboxCapacity,
  formatSandboxProviderName,
  getSandboxAllocation,
  getSandboxAllocationRequest,
  isSelectableSandboxAllocation,
  sandboxAllocationSchema,
  sandboxDescriptorForDestination,
  type SandboxAllocation,
} from '../sandbox-presentation';

export type ReviewComputeOptionLike = Readonly<{
  allocation: Readonly<{
    provider: Readonly<{ id: string; account: string }>;
    instanceType: string;
  }>;
  unavailableReason?: string;
  repositoryUnavailableReason?: string;
}>;

export type ReviewComputeNoticeKind<Reason = string> =
  | { kind: 'default' }
  | { kind: 'byoc'; label: string }
  | { kind: 'fallback'; reason?: Reason };

/** The provider and capacity label for a known allocation, without an offer. */
export function reviewComputeAllocationLabel(allocation: SandboxAllocation): string {
  const request = getSandboxAllocationRequest(allocation);
  const provider = formatSandboxProviderName(request.provider);
  const descriptor = sandboxDescriptorForDestination(request);
  const capacity = isSelectableSandboxAllocation(allocation)
    ? formatSandboxCapacity(request)
    : (descriptor?.label ?? formatSandboxCapacity(request));
  return `${provider} · ${capacity}`;
}

export function reviewComputeOptionLabel(option: ReviewComputeOptionLike): string {
  const allocation = getSandboxAllocation(option.allocation);
  if (allocation !== undefined) {
    return reviewComputeAllocationLabel(allocation);
  }
  return `${formatSandboxProviderName(option.allocation.provider)} · ${option.allocation.instanceType}`;
}

export function findReviewComputeOption<Option extends ReviewComputeOptionLike>(
  capabilities: { options: readonly Option[] },
  allocation: string
): Option | undefined {
  return capabilities.options.find(
    candidate => getSandboxAllocation(candidate.allocation) === allocation
  );
}

/**
 * What the notice can truthfully say about the review's compute. A selection is
 * only described when the review offers currently include it; a saved choice
 * that stopped being offered falls back to the Kilo default at dispatch, so the
 * notice names that fallback and promises nothing about the old choice.
 */
export function reviewComputeNoticeKind<Option extends ReviewComputeOptionLike, Reason>({
  allocation,
  capabilities,
  selectionDisabledReason,
  optionReason,
}: {
  allocation: string | null;
  capabilities: { enabled: boolean; options: readonly Option[] } | undefined;
  selectionDisabledReason: Reason;
  optionReason: (option: Option) => Reason | undefined;
}): ReviewComputeNoticeKind<Reason> | undefined {
  if (allocation === null) return { kind: 'default' };
  if (capabilities === undefined) return undefined;
  if (!capabilities.enabled) {
    return { kind: 'fallback', reason: selectionDisabledReason };
  }
  const option = findReviewComputeOption(capabilities, allocation);
  if (option === undefined) return { kind: 'fallback' };
  const reason = optionReason(option);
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
  kind: { kind: string; label?: string; reason?: unknown } | undefined;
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

export function reviewComputePolicy(rate: {
  policy?: 'charged' | 'shadow' | 'exempt';
  admitted?: boolean;
}): ReviewComputePolicy | undefined {
  if (rate.policy === 'exempt') return 'included';
  if (rate.policy === 'shadow') return rate.admitted ? 'rollout' : 'unavailable';
  return undefined;
}
