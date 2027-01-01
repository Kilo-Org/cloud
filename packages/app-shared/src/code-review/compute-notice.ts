import { type SandboxAllocation, sandboxAllocationSchema } from '../sandbox-presentation';

export type ReviewComputeNoticeKind<Reason = string> =
  | { kind: 'default' }
  | { kind: 'byoc'; label: string }
  | { kind: 'fallback'; reason?: Reason };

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
  kind: ReviewComputeNoticeKind<unknown> | undefined;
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
  if (rate.policy === 'exempt') {
    return 'included';
  }
  if (rate.policy === 'shadow') {
    return rate.admitted ? 'rollout' : 'unavailable';
  }
  return undefined;
}

/**
 * What the notice can truthfully say about the review's compute. A selection is
 * only described when the review offers currently include it; a saved choice
 * that stopped being offered falls back to the Kilo default at dispatch, so the
 * notice names that fallback and promises nothing about the old choice.
 */
export function resolveReviewComputeNoticeKind<
  Capabilities extends { enabled: boolean },
  Option,
  Reason,
>({
  allocation,
  capabilities,
  disabledReason,
  findOption,
  optionReason,
  optionLabel,
}: {
  allocation: string | null;
  capabilities: Capabilities | undefined;
  disabledReason: Reason;
  findOption: (capabilities: Capabilities, allocation: string) => Option | undefined;
  optionReason: (option: Option) => Reason | undefined;
  optionLabel: (option: Option) => string;
}): ReviewComputeNoticeKind<Reason> | undefined {
  if (allocation === null) return { kind: 'default' };
  if (capabilities === undefined) return undefined;
  if (!capabilities.enabled) {
    return { kind: 'fallback', reason: disabledReason };
  }
  const option = findOption(capabilities, allocation);
  if (option === undefined) return { kind: 'fallback' };
  const reason = optionReason(option);
  if (reason !== undefined) return { kind: 'fallback', reason };
  return { kind: 'byoc', label: optionLabel(option) };
}
