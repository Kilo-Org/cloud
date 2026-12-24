import { captureMessage } from '@sentry/nextjs';
import { calculateTieredCost_mUsd } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing';
import { isDelegatedBillingProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import type {
  JustTheCostsUsageStats,
  MicrodollarUsageContext,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';

/** Rounds an upstream amount, or returns null for one the ledger must not record. */
function ledgerAmount(value: number): number | null {
  const amount = Math.round(value);
  return amount >= 0 && Number.isSafeInteger(amount) ? amount : null;
}

function reportInvalidAmounts(
  { provider, requested_model }: Pick<MicrodollarUsageContext, 'requested_model' | 'provider'>,
  invalidFields: string[]
) {
  if (!claimReportWindow(`usage-cost:invalid:${provider}:${requested_model}`, Date.now())) return;
  captureMessage('SUSPICIOUS: invalid upstream usage amounts', {
    level: 'error',
    tags: { source: 'usage_processing' },
    extra: { provider, model: requested_model, invalidFields },
  });
}

/**
 * Upstreams report token counts and costs that Kilo bills from. A negative one would credit the
 * payer, and an unsafe one would fail the ledger write, so each such amount counts as not reported.
 */
function boundUsageAmounts(
  usage: JustTheCostsUsageStats,
  context: Pick<MicrodollarUsageContext, 'requested_model' | 'provider'>
) {
  const invalidFields: string[] = [];
  for (const field of [
    'cost_mUsd',
    'inputTokens',
    'outputTokens',
    'cacheWriteTokens',
    'cacheHitTokens',
  ] as const) {
    const amount = ledgerAmount(usage[field]);
    if (amount === null) invalidFields.push(field);
    usage[field] = amount ?? 0;
  }
  for (const field of ['market_cost', 'nonInferenceCost_mUsd', 'reasoningTokens'] as const) {
    const value = usage[field];
    if (value === undefined) continue;
    const amount = ledgerAmount(value);
    if (amount === null) invalidFields.push(field);
    usage[field] = amount ?? undefined;
  }
  if (invalidFields.length > 0) reportInvalidAmounts(context, invalidFields);
}

/** Finalize market and billed costs. Return the inference estimate in USD only when one was needed. */
export function applyUsagePricing(
  usage: JustTheCostsUsageStats,
  context: Pick<
    MicrodollarUsageContext,
    'requested_model' | 'is_free' | 'user_byok' | 'provider' | 'pricing'
  >
): number | undefined {
  const { provider, pricing, requested_model, user_byok } = context;
  boundUsageAmounts(usage, context);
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
    // Custom and partner rates replace only the billed inference cost. A price the ledger cannot
    // record, from an absurd token count, leaves the bounded upstream cost in place.
    const billed_mUsd = ledgerAmount(
      calculateTieredCost_mUsd(pricing, requested_model, usage) + nonInferenceCost_mUsd
    );
    if (billed_mUsd === null) reportInvalidAmounts(context, ['custom_cost_mUsd']);
    else usage.cost_mUsd = billed_mUsd;
  }

  usage.market_cost ??= upstreamCost_mUsd;
  if (context.is_free || user_byok || isDelegatedBillingProvider(provider)) {
    usage.cost_mUsd = 0;
  }
  return estimatedInferenceCost_USD;
}
