import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { type TFunction } from 'i18next';

import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';
import {
  formatDate,
  formatList,
  formatNumber,
  formatPrefixedUsd,
  UNMEASURED_VALUE,
} from '@/lib/format';
import { type AvailableModel } from '@/lib/organization/model-access';

/** The reference catalog rates shown for one model, already formatted. */
type ModelPricingSummary = Readonly<{
  input: string;
  output: string;
  cacheRead?: string;
  cacheWrite?: string;
}>;

/**
 * The organization's available-model entries by the bare model id policy uses,
 * so a row that came from the gateway catalog still resolves its metadata.
 * First entry wins, matching the catalog's own precedence.
 */
export function indexAvailableModelsById(
  models: readonly AvailableModel[]
): ReadonlyMap<string, AvailableModel> {
  const byId = new Map<string, AvailableModel>();
  for (const model of models) {
    const id = normalizeModelId(model.id);
    if (!byId.has(id)) {
      byId.set(id, model);
    }
  }
  return byId;
}

/** Context length in locale-aware compact notation, or a dash when unmeasured. */
export function formatContextLength(length: number | null | undefined, locale: string): string {
  if (length == null || !Number.isFinite(length)) {
    return UNMEASURED_VALUE;
  }
  return formatNumber(length, locale, { notation: 'compact', maximumFractionDigits: 1 });
}

/** The model's modalities as a locale-aware list, or a dash when none are named. */
export function formatModalities(
  modalities: readonly string[] | undefined,
  locale: string
): string {
  const named = (modalities ?? []).map(modality => modality.trim()).filter(Boolean);
  if (named.length === 0) {
    return UNMEASURED_VALUE;
  }
  const isolated = [...new Set(named)].map(modality => isolateBidiText(modality));
  // A right-to-left conjunction can attach directly to the next isolated item;
  // one space between them keeps a mixed-script list legible.
  return formatList(isolated, locale).replaceAll(/و(?=\u2068)/gu, 'و ');
}

/** The retirement date in the reader's locale, or absent when it is not dated. */
export function formatRetirementDate(
  retiresOn: string | undefined,
  locale: string
): string | undefined {
  if (!retiresOn) {
    return undefined;
  }
  const date = new Date(`${retiresOn}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return formatDate(date, locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function parsedPrice(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function formatPaidTokenRate(value: number, locale: string, t: TFunction): string {
  const perMillion = value * 1_000_000;
  const fractionDigits = perMillion >= 0.01 ? 2 : 6;
  const amount = formatPrefixedUsd(perMillion, locale, {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  });
  return isolateLtrBidiText(t('organizationModelAccess.pricePerMillion', { price: amount }));
}

function formatTokenRate(value: number | undefined, locale: string, t: TFunction): string {
  if (value === undefined) {
    return UNMEASURED_VALUE;
  }
  if (value === 0) {
    return t('models.free');
  }
  // Routers such as `openrouter/auto` report `-1` because the picked model sets the price.
  if (value < 0) {
    return t('organizationModelAccess.priceVaries');
  }
  return formatPaidTokenRate(value, locale, t);
}

function formatCacheRate(
  value: string | undefined,
  locale: string,
  t: TFunction
): string | undefined {
  const parsed = parsedPrice(value);
  if (parsed === undefined || parsed === 0) {
    return undefined;
  }
  return formatTokenRate(parsed, locale, t);
}

/**
 * Reference catalog pricing for a model, matching the web's token-rate semantics:
 * transcription prices without unit metadata and image-only models with zero token
 * rates are unmeasured, zero text rates are Free, and negative router rates Vary.
 */
export function formatModelPricing({
  pricing,
  outputModalities = [],
  locale,
  t,
}: Readonly<{
  pricing: AvailableModel['pricing'] | undefined;
  outputModalities?: readonly string[];
  locale: string;
  t: TFunction;
}>): ModelPricingSummary {
  const prompt = parsedPrice(pricing?.prompt);
  const completion = parsedPrice(pricing?.completion);

  // Transcription prices older snapshots carry without unit metadata can be per
  // hour, second or token: a positive number must not read as per million tokens.
  if (outputModalities.includes('transcription') && (prompt ?? 0) > 0) {
    return { input: UNMEASURED_VALUE, output: UNMEASURED_VALUE };
  }

  const cacheRead = formatCacheRate(pricing?.input_cache_read, locale, t);
  const cacheWrite = formatCacheRate(pricing?.input_cache_write, locale, t);
  const withCache = (input: string, output: string): ModelPricingSummary => ({
    input,
    output,
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  });

  // Token prices of image models can be zero or cover only text, so they do not mean "Free".
  if (outputModalities.includes('image') && !outputModalities.includes('text')) {
    return withCache(
      prompt !== undefined && prompt !== 0 ? formatTokenRate(prompt, locale, t) : UNMEASURED_VALUE,
      completion !== undefined && completion !== 0
        ? formatTokenRate(completion, locale, t)
        : UNMEASURED_VALUE
    );
  }

  return withCache(formatTokenRate(prompt, locale, t), formatTokenRate(completion, locale, t));
}
