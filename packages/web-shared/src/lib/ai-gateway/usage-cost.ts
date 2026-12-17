import { calculateTieredCost_mUsd } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing';
import { isDelegatedBillingProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import type {
  JustTheCostsUsageStats,
  MicrodollarUsageContext,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';

/** Finalize market and billed costs. Return the inference estimate in USD only when one was needed. */
export function applyUsagePricing(
  usage: JustTheCostsUsageStats,
  context: Pick<
    MicrodollarUsageContext,
    'requested_model' | 'is_free' | 'user_byok' | 'provider' | 'pricing'
  >
): number | undefined {
  const { provider, pricing, requested_model, user_byok } = context;
  const upstreamCost_mUsd = usage.cost_mUsd;
  const nonInferenceCost_mUsd = usage.nonInferenceCost_mUsd ?? 0;

  // A reported zero sets market_cost. With no quote, the upstream total contains only extras.
  const estimateDirectByok =
    provider === 'direct-byok' &&
    user_byok &&
    usage.market_cost == null &&
    upstreamCost_mUsd === nonInferenceCost_mUsd;
  let estimatedInferenceCost_USD: number | undefined;
  if (pricing && estimateDirectByok) {
    const inference_mUsd = calculateTieredCost_mUsd(pricing, requested_model, usage);
    const total_mUsd = inference_mUsd + nonInferenceCost_mUsd;
    // Invalid private rates must not prevent recording an otherwise valid usage row.
    if (inference_mUsd >= 0 && Number.isSafeInteger(total_mUsd)) {
      usage.market_cost = total_mUsd;
      estimatedInferenceCost_USD = inference_mUsd / 1_000_000;
    }
  } else if (pricing && provider !== 'direct-byok') {
    // Custom and partner rates replace only the billed inference cost.
    usage.cost_mUsd =
      calculateTieredCost_mUsd(pricing, requested_model, usage) + nonInferenceCost_mUsd;
  }

  usage.market_cost ??= upstreamCost_mUsd;
  if (context.is_free || user_byok || isDelegatedBillingProvider(provider)) {
    usage.cost_mUsd = 0;
  }
  return estimatedInferenceCost_USD;
}
