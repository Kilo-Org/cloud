import { REASONING_EFFORTS } from '@kilocode/app-shared/model-variants';
import * as z from 'zod';

// These are the reasoning controls supported by the Kilo catalog's OpenCode variants, taken
// from the canonical shared vocabulary so the benchmark catalog cannot drift from it.
export const BenchmarkCatalogVariantsSchema = z.record(
  z.string().trim().min(1),
  z.object({
    reasoning: z
      .object({
        enabled: z.boolean().optional(),
        effort: z.enum(REASONING_EFFORTS).optional(),
      })
      .optional(),
  })
);

export function getReasoningVariantKeys(
  variants: z.infer<typeof BenchmarkCatalogVariantsSchema> | undefined
): string[] {
  return Object.entries(variants ?? {})
    .filter(
      ([, variant]) =>
        variant.reasoning?.enabled !== undefined || variant.reasoning?.effort !== undefined
    )
    .map(([key]) => key);
}
