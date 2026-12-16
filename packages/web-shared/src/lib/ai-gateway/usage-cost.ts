import { calculateTieredCost_mUsd } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing';
import { isDelegatedBillingProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import type {
  JustTheCostsUsageStats,
  MicrodollarUsageContext,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';

export function applyUsagePricing(
  usage: JustTheCostsUsageStats,
  context: Pick<
    MicrodollarUsageContext,
    | 'requested_model'
    | 'is_free'
    | 'user_byok'
    | 'provider'
    | 'custom_llm_pricing'
    | 'direct_byok_pricing'
  >
): void {
  // Custom LLM pricing replaces the inference cost; non-inference costs stay charged on top.
  const nonInferenceCost_mUsd = usage.nonInferenceCost_mUsd ?? 0;
  const inferenceUsage = { ...usage, cost_mUsd: usage.cost_mUsd - nonInferenceCost_mUsd };

  if (
    context.provider === 'direct-byok' &&
    context.direct_byok_pricing &&
    usage.market_cost == null &&
    inferenceUsage.cost_mUsd === 0
  ) {
    const estimate =
      calculateTieredCost_mUsd(
        context.direct_byok_pricing,
        context.requested_model,
        inferenceUsage
      ) + nonInferenceCost_mUsd;
    // A private provider's rates must not invalidate an otherwise recordable usage row.
    if (Number.isSafeInteger(estimate) && estimate >= 0) usage.market_cost = estimate;
  }
  usage.market_cost ??= usage.cost_mUsd;
  if (context.custom_llm_pricing) {
    usage.cost_mUsd =
      calculateTieredCost_mUsd(
        context.custom_llm_pricing,
        context.requested_model,
        inferenceUsage
      ) + nonInferenceCost_mUsd;
  }

  if (context.is_free || context.user_byok || isDelegatedBillingProvider(context.provider)) {
    usage.cost_mUsd = 0;
  }
}
