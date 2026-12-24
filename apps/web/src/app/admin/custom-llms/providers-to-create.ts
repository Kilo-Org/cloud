import * as z from 'zod';

const DraftProvidersSchema = z.object({
  is_enabled: z.boolean().optional(),
  public: z.object({ inference_providers: z.array(z.string()) }).optional(),
  partner: z.object({ inference_provider: z.string() }).optional(),
});

/**
 * The providers the next sync would create for the drafted definition. Empty while the draft does
 * not parse, for a disabled custom LLM, and while the existing providers are unknown.
 */
export function getProvidersToCreate(
  definitionJson: string,
  existingSlugs: readonly string[] | null | undefined
): string[] {
  if (!existingSlugs) return [];
  let draft: unknown;
  try {
    draft = JSON.parse(definitionJson);
  } catch {
    return [];
  }
  const { data } = DraftProvidersSchema.safeParse(draft);
  if (!data || data.is_enabled === false) return [];
  const slugs = [
    ...(data.public?.inference_providers ?? []),
    ...(data.partner ? [data.partner.inference_provider] : []),
  ];
  return [...new Set(slugs)].filter(slug => slug !== '' && !existingSlugs.includes(slug));
}
