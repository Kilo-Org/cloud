import { AUDIT_REGION_TAGS } from '@kilocode/app-shared/organizations';
import * as z from 'zod';

/** The caller's data policy, as OpenRouter provider preferences for the classifier request. */
export const ClassifierProviderSchema = z.strictObject({
  data_collection: z.enum(['allow', 'deny']).optional(),
  zdr: z.boolean().optional(),
});
export type ClassifierProvider = z.infer<typeof ClassifierProviderSchema>;

/**
 * The classifier models the organization's policies permit. A model that is not listed must not
 * receive the prompt. `model` is the concrete model the policy admitted, which must be sent instead
 * of an alias that could move. `only` names the inference providers that may serve it.
 */
export const AllowedClassifiersSchema = z.record(
  z.string().min(1),
  z.strictObject({
    model: z.string().min(1),
    only: z.array(z.string().min(1)).min(1).optional(),
  })
);
export type AllowedClassifiers = z.infer<typeof AllowedClassifiersSchema>;

/**
 * The classifiers Kilo's Vercel AI Gateway serves inside the organization's inference region, keyed
 * like `AllowedClassifiers`. `model` and `only` use Vercel's IDs. `only` always names the providers
 * that serve the model in the region and meet every policy.
 */
export const RegionalClassifiersSchema = z.strictObject({
  region: z.enum(AUDIT_REGION_TAGS),
  models: z.record(
    z.string().min(1),
    z.strictObject({
      model: z.string().min(1),
      only: z.array(z.string().min(1)).min(1),
    })
  ),
});
export type RegionalClassifiers = z.infer<typeof RegionalClassifiersSchema>;

/**
 * The classifier a region-bound organization uses: the configured one when it runs in the region,
 * otherwise the regional one, or null when none is set or the region or a policy rules out both.
 */
export function selectRegionalClassifier(
  { models }: RegionalClassifiers,
  configuredModel: string,
  regionalModel: string | null
): string | null {
  return (
    [configuredModel, regionalModel].find(
      model => model !== null && Object.hasOwn(models, model)
    ) ?? null
  );
}

/** The worker's `/preview` error code when `ClassifierPolicy` forbids its configured classifier. */
export const CLASSIFIER_NOT_ALLOWED_ERROR = 'classifier_not_allowed';

export type ClassifierPolicy = {
  classifierProvider?: ClassifierProvider;
  /** Absent when no policy restricts the classifier model. */
  allowedClassifiers?: AllowedClassifiers;
  /**
   * Set for an organization with an inference region. The prompt may then go only to these, and
   * `allowedClassifiers` is empty so a worker that does not know this field classifies nothing.
   */
  regionalClassifiers?: RegionalClassifiers;
};
