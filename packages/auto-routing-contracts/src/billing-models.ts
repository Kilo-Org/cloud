/**
 * Canonical identifiers for Auto routing's internal billing pseudo-models. These rows are
 * platform overhead, not customer-routed model usage, so every reader and writer must share
 * one definition.
 */
export const AUTO_ROUTING_BILLING_MODEL_PREFIX = 'auto-routing/';

export const AUTO_ROUTING_CLASSIFIER_MODEL = `${AUTO_ROUTING_BILLING_MODEL_PREFIX}classifier`;

export const AUTO_ROUTING_GRADER_MODEL = `${AUTO_ROUTING_BILLING_MODEL_PREFIX}grader`;

/** True when `model` is an internal Auto routing billing pseudo-model id. */
export function isAutoRoutingBillingModelId(model: string): boolean {
  return model.startsWith(AUTO_ROUTING_BILLING_MODEL_PREFIX);
}
