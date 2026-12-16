import { captureMessage } from '@sentry/nextjs';
import chineseDays from 'chinese-days/dist/chinese-days.json';
import type { CustomPricingTiers } from '@kilocode/db/schema-types';
import type { JustTheCostsUsageStats } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';

/** Freeze the active UTC rates before the response and accounting streams diverge. */
export function resolveRequestPricing(
  tiers: CustomPricingTiers,
  requestStart: Date
): CustomPricingTiers {
  if (!tiers.some(tier => tier.time_adjustments?.length)) return tiers;

  const day = requestStart.getUTCDay();
  const iso = requestStart.toISOString();
  const time = iso.slice(11, 16);
  function resolveTier({
    start_context_length,
    pricing,
    time_adjustments,
  }: CustomPricingTiers[number]) {
    const adjustment = time_adjustments?.find(
      ({ days, start, end, exclude_holidays }) =>
        days.includes(day) &&
        start <= time &&
        time < end &&
        !(exclude_holidays === 'CN' && Object.hasOwn(chineseDays.holidays, iso.slice(0, 10)))
    );
    const multiplier = adjustment?.multiplier;
    if (multiplier === undefined) {
      return { start_context_length, pricing: adjustment?.pricing ?? pricing };
    }
    return {
      start_context_length,
      pricing: {
        prompt_per_million: pricing.prompt_per_million * multiplier,
        completion_per_million: pricing.completion_per_million * multiplier,
        reasoning_per_million:
          pricing.reasoning_per_million === undefined
            ? undefined
            : pricing.reasoning_per_million * multiplier,
        input_cache_read_per_million:
          pricing.input_cache_read_per_million === null
            ? null
            : pricing.input_cache_read_per_million * multiplier,
        input_cache_write_per_million:
          pricing.input_cache_write_per_million === null
            ? null
            : pricing.input_cache_write_per_million * multiplier,
      },
    };
  }

  return [resolveTier(tiers[0]), ...tiers.slice(1).map(resolveTier)];
}

type Usage = {
  uncachedInputTokens: number;
  totalOutputTokens: number;
  reasoningTokens: number;
  cacheWriteTokens: number;
  cacheHitTokens: number;
};

function calculateCost_mUsd(usage: Usage, pricingTiers: CustomPricingTiers): number {
  if (pricingTiers[0].start_context_length !== 0) {
    throw new Error('The first pricing tier must start at context length 0');
  }

  const totalInputTokens =
    usage.uncachedInputTokens + usage.cacheWriteTokens + usage.cacheHitTokens;
  let selectedTier = pricingTiers[0];
  let previousTier = pricingTiers[0];
  for (const tier of pricingTiers.slice(1)) {
    if (tier.start_context_length <= previousTier.start_context_length) {
      throw new Error('Pricing tiers must be ordered by ascending start context length');
    }
    if (tier.start_context_length <= totalInputTokens) {
      selectedTier = tier;
    }
    previousTier = tier;
  }

  const pricing = selectedTier.pricing;
  // Reasoning is a subset of output, even if a provider reports an inconsistent breakdown.
  const reasoningTokens =
    pricing.reasoning_per_million !== undefined && Number.isSafeInteger(usage.reasoningTokens)
      ? Math.max(0, Math.min(usage.reasoningTokens, usage.totalOutputTokens))
      : 0;
  return (
    usage.uncachedInputTokens * pricing.prompt_per_million +
    usage.cacheWriteTokens * (pricing.input_cache_write_per_million ?? pricing.prompt_per_million) +
    usage.cacheHitTokens * (pricing.input_cache_read_per_million ?? pricing.prompt_per_million) +
    (usage.totalOutputTokens - reasoningTokens) * pricing.completion_per_million +
    reasoningTokens * (pricing.reasoning_per_million ?? pricing.completion_per_million)
  );
}

export function calculateTieredCost_mUsd(
  pricingTiers: CustomPricingTiers,
  modelId: string,
  usage: JustTheCostsUsageStats
): number {
  const uncachedInputTokens = usage.inputTokens - usage.cacheHitTokens - usage.cacheWriteTokens;
  // A model that keeps reporting impossible token counts would otherwise add one Sentry event per
  // usage, so the anomaly reports once per model per window.
  if (
    uncachedInputTokens < 0 &&
    claimReportWindow(`custom-pricing:negative-uncached:${modelId}`, Date.now())
  ) {
    captureMessage('SUSPICIOUS: negative uncached input tokens for custom pricing', {
      level: 'error',
      tags: { source: 'usage_processing' },
      extra: { model: modelId, usage },
    });
  }

  return Math.round(
    calculateCost_mUsd(
      {
        uncachedInputTokens: Math.max(0, uncachedInputTokens),
        totalOutputTokens: usage.outputTokens,
        reasoningTokens: usage.reasoningTokens ?? 0,
        cacheHitTokens: usage.cacheHitTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      },
      pricingTiers
    )
  );
}
