import {
  sandboxAllocationSchema,
  type ComputeBillingPolicy,
  type SandboxAllocation,
} from '../sandbox-presentation';

export type ReviewComputeNoticeKind<TReason = string> =
  | { kind: 'default' }
  | { kind: 'byoc'; label: string }
  | { kind: 'fallback'; reason?: TReason };

type ReviewComputeCapabilitiesLike<TOption> = {
  enabled: boolean;
  options: TOption[];
};

/**
 * What a review compute notice can truthfully say about a saved selection. A
 * selection is only described when the offers currently include it; a saved
 * choice that stopped being offered falls back to the Kilo default at dispatch.
 */
export function resolveReviewComputeNoticeKind<TOption, TReason>({
  allocation,
  capabilities,
  findOption,
  optionLabel,
  optionReason,
  disabledReason,
}: {
  allocation: string | null;
  capabilities: ReviewComputeCapabilitiesLike<TOption> | undefined;
  findOption: (
    capabilities: ReviewComputeCapabilitiesLike<TOption>,
    allocation: string
  ) => TOption | undefined;
  optionLabel: (option: TOption) => string;
  optionReason: (option: TOption) => TReason | undefined;
  disabledReason: TReason;
}): ReviewComputeNoticeKind<TReason> | undefined {
  if (allocation === null) {
    return { kind: 'default' };
  }
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return { kind: 'fallback', reason: disabledReason };
  }
  const option = findOption(capabilities, allocation);
  if (option === undefined) {
    return { kind: 'fallback' };
  }
  const reason = optionReason(option);
  if (reason !== undefined) {
    return { kind: 'fallback', reason };
  }
  return { kind: 'byoc', label: optionLabel(option) };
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
export function reviewComputeRatePlan<TReason>({
  organizationId,
  allocation,
  kind,
}: {
  organizationId?: string;
  allocation: string | null;
  kind: ReviewComputeNoticeKind<TReason> | undefined;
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

export function resolveComputeBillingPolicy(status: {
  policy?: ComputeBillingPolicy;
  admitted?: boolean;
}): ReviewComputePolicy | undefined {
  if (status.policy === 'exempt') return 'included';
  if (status.policy === 'shadow') return status.admitted ? 'rollout' : 'unavailable';
  return undefined;
}
