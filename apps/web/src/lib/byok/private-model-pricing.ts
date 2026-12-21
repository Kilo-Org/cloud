import { ModelPricingSchema, type ModelPricing } from '@kilocode/db/schema-types';

type Tier = ModelPricing[number];

export function editTier(tier?: Tier) {
  return {
    start: String(tier?.start_context_length ?? ''),
    input: String(tier?.input ?? ''),
    output: String(tier?.output ?? ''),
    cache_read: String(tier?.cache_read ?? ''),
    cache_write: String(tier?.cache_write ?? ''),
    reasoning: String(tier?.reasoning ?? ''),
    windows: tier?.time_adjustments,
  };
}

export type PriceDraft = ReturnType<typeof editTier>;

function decimal(value: string) {
  return /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : NaN;
}

export function parseModelPricing(drafts: PriceDraft[]) {
  return ModelPricingSchema.optional().safeParse(
    drafts.length === 0
      ? undefined
      : drafts.map(draft => ({
          start_context_length: decimal(draft.start),
          input: decimal(draft.input),
          output: decimal(draft.output),
          ...(draft.cache_read.trim() && { cache_read: decimal(draft.cache_read) }),
          ...(draft.cache_write.trim() && { cache_write: decimal(draft.cache_write) }),
          ...(draft.reasoning.trim() && { reasoning: decimal(draft.reasoning) }),
          ...(draft.windows?.length && { time_adjustments: draft.windows }),
        }))
  );
}
