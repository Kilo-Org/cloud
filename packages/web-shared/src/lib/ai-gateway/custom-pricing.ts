import { captureMessage } from '@sentry/nextjs';
import chineseDays from 'chinese-days/dist/chinese-days.json';
import type { ModelPricing } from '@kilocode/db/schema-types';
import type { JustTheCostsUsageStats } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';

/** Freeze the active UTC rates before the response and accounting streams diverge. */
export function resolveRequestPricing(tiers: ModelPricing, requestStart: Date): ModelPricing {
  if (!tiers.some(tier => tier.time_adjustments?.length)) return tiers;

  const day = requestStart.getUTCDay();
  const time = requestStart.toISOString().slice(11, 16);
  // Windows use UTC, but holiday dates start at midnight in China (UTC+8).
  const chinaDate = new Date(requestStart.getTime() + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  const chinaHoliday = Object.hasOwn(chineseDays.holidays, chinaDate);
  function resolveTier({ start_context_length, time_adjustments, ...rates }: ModelPricing[number]) {
    const adjustment = time_adjustments?.find(
      ({ days, start, end, exclude_holidays }) =>
        days.includes(day) &&
        start <= time &&
        time < end &&
        !(exclude_holidays === 'CN' && chinaHoliday)
    );
    const multiplier = adjustment?.multiplier;
    if (multiplier === undefined) {
      return { start_context_length, ...(adjustment?.pricing ?? rates) };
    }
    return {
      start_context_length,
      input: rates.input * multiplier,
      output: rates.output * multiplier,
      reasoning: rates.reasoning === undefined ? undefined : rates.reasoning * multiplier,
      cache_read: rates.cache_read === undefined ? undefined : rates.cache_read * multiplier,
      cache_write: rates.cache_write === undefined ? undefined : rates.cache_write * multiplier,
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

function calculateCost_mUsd(usage: Usage, pricingTiers: ModelPricing): number {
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

  const {
    input,
    output,
    cache_read = input,
    cache_write = input,
    reasoning = output,
  } = selectedTier;
  // Reasoning is a subset of output, even if a provider reports an inconsistent breakdown.
  const reasoningTokens =
    reasoning !== output && Number.isSafeInteger(usage.reasoningTokens)
      ? Math.max(0, Math.min(usage.reasoningTokens, usage.totalOutputTokens))
      : 0;
  return (
    usage.uncachedInputTokens * input +
    usage.cacheWriteTokens * cache_write +
    usage.cacheHitTokens * cache_read +
    (usage.totalOutputTokens - reasoningTokens) * output +
    reasoningTokens * reasoning
  );
}

export function calculateTieredCost_mUsd(
  pricingTiers: ModelPricing,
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
