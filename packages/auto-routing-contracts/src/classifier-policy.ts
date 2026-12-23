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

/** The worker's `/preview` error code when `ClassifierPolicy` forbids its configured classifier. */
export const CLASSIFIER_NOT_ALLOWED_ERROR = 'classifier_not_allowed';

export type ClassifierPolicy = {
  classifierProvider?: ClassifierProvider;
  /** Absent when no policy restricts the classifier model. */
  allowedClassifiers?: AllowedClassifiers;
};
