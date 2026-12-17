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
  const directByok = context.provider === 'direct-byok';
  const nonInferenceCost_mUsd = usage.nonInferenceCost_mUsd ?? 0;
  // A direct BYOK quote, including an explicit zero, always wins over token rates.
  const missingQuote = usage.market_cost == null && usage.cost_mUsd === nonInferenceCost_mUsd;
  usage.market_cost ??= usage.cost_mUsd;

  let estimatedInferenceCost_USD: number | undefined;
  if (context.pricing && (!directByok || (context.user_byok && missingQuote))) {
    const pricedInference_mUsd = calculateTieredCost_mUsd(
      context.pricing,
      context.requested_model,
      usage
    );
    const total_mUsd = pricedInference_mUsd + nonInferenceCost_mUsd;
    if (!directByok) {
      // Custom and partner rates replace only the billed inference cost.
      usage.cost_mUsd = total_mUsd;
    } else if (Number.isSafeInteger(total_mUsd) && pricedInference_mUsd >= 0) {
      // Invalid private rates must not prevent recording an otherwise valid usage row.
      usage.market_cost = total_mUsd;
      estimatedInferenceCost_USD = pricedInference_mUsd / 1_000_000;
    }
  }

  if (context.is_free || context.user_byok || isDelegatedBillingProvider(context.provider)) {
    usage.cost_mUsd = 0;
  }
  return estimatedInferenceCost_USD;
}
