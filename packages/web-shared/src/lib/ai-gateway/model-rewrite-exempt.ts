/**
 * Requested models that route to another model upstream, such as OpenRouter's
 * `openrouter/auto` and `~`-prefixed aliases. Responses to these keep the model
 * the upstream reported; every other response reports the requested model.
 */
export const MODEL_REWRITE_EXEMPT_PREFIXES = ['~', 'openrouter/'] as const;
export const MODEL_REWRITE_EXEMPT_MODELS = ['typesafe/jev-router', 'nvidia/switchyard'] as const;

export function isModelRewriteExempt(model: string): boolean {
  return (
    MODEL_REWRITE_EXEMPT_PREFIXES.some(prefix => model.startsWith(prefix)) ||
    (MODEL_REWRITE_EXEMPT_MODELS as readonly string[]).includes(model)
  );
}
