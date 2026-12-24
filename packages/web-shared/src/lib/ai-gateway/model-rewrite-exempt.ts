/**
 * Requested models that route to another model upstream, such as OpenRouter's
 * `openrouter/auto`, Vercel's `vercel/auto` and `~`-prefixed aliases. Responses to these use the
 * normalized served model; every other response reports the requested model.
 */
export const LATEST_MODEL_PREFIX = '~';
export const VERCEL_ROUTER_MODEL_PREFIX = 'vercel/';
export const ROUTER_MODEL_PREFIXES = ['openrouter/', VERCEL_ROUTER_MODEL_PREFIX] as const;
export const MODEL_REWRITE_EXEMPT_PREFIXES = [
  LATEST_MODEL_PREFIX,
  ...ROUTER_MODEL_PREFIXES,
] as const;
export const MODEL_REWRITE_EXEMPT_MODELS = ['typesafe/jev-router', 'nvidia/switchyard'] as const;

export function isModelRewriteExempt(model: string): boolean {
  return (
    MODEL_REWRITE_EXEMPT_PREFIXES.some(prefix => model.startsWith(prefix)) ||
    (MODEL_REWRITE_EXEMPT_MODELS as readonly string[]).includes(model)
  );
}
