import { CustomPricingTiersSchema, type CustomPricingTiers } from '@kilocode/db/schema-types';

type Tier = CustomPricingTiers[number];

export function editTier(tier?: Tier) {
  const rates = tier?.pricing;
  return {
    start: String(tier?.start_context_length ?? ''),
    input: String(rates?.prompt_per_million ?? ''),
    output: String(rates?.completion_per_million ?? ''),
    cacheRead: String(rates?.input_cache_read_per_million ?? ''),
    cacheWrite: String(rates?.input_cache_write_per_million ?? ''),
    reasoning: String(rates?.reasoning_per_million ?? ''),
    windows: tier?.time_adjustments,
  };
}

export type PriceDraft = ReturnType<typeof editTier>;

function decimal(value: string) {
  return /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : NaN;
}

export function parseModelPricing(drafts: PriceDraft[]) {
  return CustomPricingTiersSchema.optional().safeParse(
    drafts.length === 0
      ? undefined
      : drafts.map(draft => ({
          start_context_length: decimal(draft.start),
          pricing: {
            prompt_per_million: decimal(draft.input),
            completion_per_million: decimal(draft.output),
            input_cache_read_per_million: draft.cacheRead.trim() ? decimal(draft.cacheRead) : null,
            input_cache_write_per_million: draft.cacheWrite.trim()
              ? decimal(draft.cacheWrite)
              : null,
            ...(draft.reasoning.trim() && { reasoning_per_million: decimal(draft.reasoning) }),
          },
          ...(draft.windows?.length && { time_adjustments: draft.windows }),
        }))
  );
}
