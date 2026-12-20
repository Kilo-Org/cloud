import { getKiloEmbeddingModel } from './kilo-embedding-models';

export type EmbeddingProxyRequest = {
  model: string;
  input: unknown;
  encoding_format?: string;
  dimensions?: number;
  safety_identifier?: string;
  provider?: Record<string, unknown>;
  /** Vercel routing options; the gateway sets them itself and rejects a client value. */
  providerOptions?: unknown;
  input_type?: string;
  // Upstream fallback routing controls are not evaluated by admission checks.
  models?: unknown;
  fallbacks?: unknown;
  // Mistral-specific
  output_dtype?: string;
  output_dimension?: number;
};

export function validateEmbeddingDimensions(
  body: EmbeddingProxyRequest,
  requestedModel = body.model
): string | undefined {
  const model = getKiloEmbeddingModel(requestedModel);
  if (model?.dimensionMode !== 'fixed' || body.dimensions == null) return undefined;
  if (body.dimensions === model.dimension) return undefined;
  return `${model.name} returns fixed ${model.dimension}-dimensional embeddings through Kilo. Remove the custom dimensions setting and re-index.`;
}

/**
 * Build the upstream request body for the target provider.
 * Strips the deprecated `user` field (replaced by `safety_identifier`),
 * native Mistral fields that upstream providers (OpenRouter, Vercel) don't understand,
 * and any client `providerOptions`, which only the gateway may set.
 * Catalog dimensions for fixed-width models describe local storage shape only.
 */
export function buildUpstreamBody(
  body: EmbeddingProxyRequest & { user?: string },
  requestedModel = body.model
): Record<string, unknown> {
  const {
    output_dtype: _,
    output_dimension: __,
    user: ___,
    providerOptions: _____,
    models: ______,
    fallbacks: _______,
    ...upstreamBody
  } = body;
  if (getKiloEmbeddingModel(requestedModel)?.dimensionMode !== 'fixed') return upstreamBody;
  const { dimensions: ____, ...fixedBody } = upstreamBody;
  return fixedBody;
}
