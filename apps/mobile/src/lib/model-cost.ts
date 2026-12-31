import { isFreeOrUserByokModel } from '@kilocode/app-shared/cloud-agent';
import { type OpenRouterCatalogPricing } from '@kilocode/app-shared/model-variants';

import { i18n } from '@/i18n';
import { formatNumber, formatPrefixedMoney } from '@/lib/format';

function formatSide(pricePerTokenStr: string | undefined): string | null {
  if (pricePerTokenStr === undefined) {
    return null;
  }

  const pricePer1M = Number.parseFloat(pricePerTokenStr) * 1_000_000;
  if (!Number.isFinite(pricePer1M) || pricePer1M <= 0) {
    return null;
  }

  if (pricePer1M < 0.01) {
    return i18n.t('agentChat.modelCost.lessThan', {
      amount: formatPrefixedMoney(0.01, i18n.language),
    });
  }

  // Two fixed decimals so every row in the picker lines up, matching the web
  // model list (`formatPrice` pins `$X.XX`). Trimming produced "$0.6" beside
  // "$0.54" in the same list.
  return formatPrefixedMoney(pricePer1M, i18n.language);
}

/** Visible per-1M-token cost for picker rows. null = hide the cost line. */
export function formatModelCostPer1M(pricing: OpenRouterCatalogPricing | undefined): string | null {
  if (!pricing) {
    return null;
  }

  const input = formatSide(pricing.prompt);
  const output = formatSide(pricing.completion);
  if (input === null || output === null) {
    return null;
  }

  const million = formatNumber(1_000_000, i18n.language, { notation: 'compact' });
  return i18n.t('agentChat.modelCost.perMillion', {
    input,
    inputLabel: i18n.t('agentChat.messageDetails.input'),
    million,
    output,
    outputLabel: i18n.t('agentChat.messageDetails.output'),
    // This frame prices one million tokens, so the unit label's plural family
    // must pick the form that count selects.
    tokens: i18n.t('agentChat.contextUsage.tokens', { count: 1_000_000 }),
  });
}

/** Row-level cost decision: free/BYOK badges suppress cost; otherwise format. */
export function modelPickerCostLabel(option: {
  isFree?: boolean;
  hasUserByokAvailable?: boolean;
  pricing?: OpenRouterCatalogPricing;
}): string | null {
  if (isFreeOrUserByokModel(option)) {
    return null;
  }
  return formatModelCostPer1M(option.pricing);
}
