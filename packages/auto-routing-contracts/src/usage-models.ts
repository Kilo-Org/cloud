/**
 * Shared prefix for the internal models auto routing bills its own overhead under.
 *
 * Classifier and benchmark grader usage records are written with these IDs so spend analytics and
 * routing diagnostics can recognize and exclude them.
 */
export const AUTO_ROUTING_INTERNAL_USAGE_MODEL_PREFIX = 'auto-routing/';

/** The billed model ID for auto routing classifier calls. */
export const AUTO_ROUTING_CLASSIFIER_USAGE_MODEL = `${AUTO_ROUTING_INTERNAL_USAGE_MODEL_PREFIX}classifier`;

/** The billed model ID for auto routing benchmark grader calls. */
export const AUTO_ROUTING_GRADER_USAGE_MODEL = `${AUTO_ROUTING_INTERNAL_USAGE_MODEL_PREFIX}grader`;

/** True when `model` is an internal auto routing usage model, including a missing value being false. */
export function isAutoRoutingInternalUsageModel(model: string | null | undefined): boolean {
  return typeof model === 'string' && model.startsWith(AUTO_ROUTING_INTERNAL_USAGE_MODEL_PREFIX);
}
