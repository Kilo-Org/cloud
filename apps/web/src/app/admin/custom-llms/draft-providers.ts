import * as z from 'zod';

const DraftProvidersSchema = z.object({
  is_enabled: z.boolean().optional(),
  public: z.object({ inference_providers: z.array(z.string()) }).optional(),
  partner: z.object({ inference_provider: z.string() }).optional(),
});

type ProviderSlugs = { existing: readonly string[]; byokOnly: readonly string[] };

/**
 * The drafted providers the next sync would create, none for a disabled custom LLM, and the
 * BYOK-only ones a custom LLM must not use. Both are empty while the draft does not parse and while
 * the existing providers are unknown.
 */
export function checkDraftProviders(
  definitionJson: string,
  providerSlugs: ProviderSlugs | null | undefined
): { toCreate: string[]; byokOnly: string[] } {
  if (!providerSlugs) return { toCreate: [], byokOnly: [] };
  let draft: unknown;
  try {
    draft = JSON.parse(definitionJson);
  } catch {
    return { toCreate: [], byokOnly: [] };
  }
  const { data } = DraftProvidersSchema.safeParse(draft);
  const slugs = [
    ...new Set([
      ...(data?.public?.inference_providers ?? []),
      ...(data?.partner ? [data.partner.inference_provider] : []),
    ]),
  ].filter(slug => slug !== '');
  const byokOnly = slugs.filter(slug => providerSlugs.byokOnly.includes(slug));
  const toCreate = slugs.filter(
    slug => !byokOnly.includes(slug) && !providerSlugs.existing.includes(slug)
  );
  return { toCreate: data?.is_enabled === false ? [] : toCreate, byokOnly };
}
