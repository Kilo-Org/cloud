import {
  resolveReviewComputeNoticeKind,
  reviewComputePolicy,
  type ReviewComputePolicy,
  reviewComputeRatePlan,
} from '@kilocode/app-shared/code-review';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import {
  findReviewComputeOption,
  reviewComputeOptionLabel,
  reviewComputeOptionReason,
  type ReviewComputeUnavailableReason,
} from '@/lib/code-reviewer-compute';

export { reviewComputeRatePlan };

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type SandboxSelectionCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];
type SandboxSelectionOption = SandboxSelectionCapabilities['options'][number];
type ReviewComputeRate = RouterOutputs['computeBilling']['codeReviewRate'];

type ReviewComputeFallbackReason =
  | { kind: 'offer'; message: string }
  | { kind: 'selection-disabled' }
  | { kind: 'kilo-hosted' }
  | { kind: 'unsupported-provider' };

type ReviewComputeNoticeKind =
  | { kind: 'default' }
  | { kind: 'byoc'; label: string }
  | { kind: 'fallback'; reason?: ReviewComputeFallbackReason };

type ReviewComputeOptionFallbackReason = Exclude<
  ReviewComputeUnavailableReason,
  { readonly kind: 'disabled' } | { readonly kind: 'not-offered' }
>;

function isFallbackOptionReason(
  reason: ReviewComputeUnavailableReason
): reason is ReviewComputeOptionFallbackReason {
  return reason.kind !== 'disabled' && reason.kind !== 'not-offered';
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
  return resolveReviewComputeNoticeKind({
    allocation,
    capabilities,
    disabledReason: { kind: 'selection-disabled' } satisfies ReviewComputeFallbackReason,
    findOption: findReviewComputeOption,
    optionReason: (option: SandboxSelectionOption): ReviewComputeFallbackReason | undefined => {
      const reason = reviewComputeOptionReason(option);
      return reason !== undefined && isFallbackOptionReason(reason) ? reason : undefined;
    },
    optionLabel: reviewComputeOptionLabel,
  });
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
