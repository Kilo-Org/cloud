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
 * Build the upstream request body for the target provider from an explicit
 * allowlist of supported fields. Deprecated `user`, native Mistral fields
 * (OpenRouter and Vercel don't understand them), client/routing controls
 * (`providerOptions`, `models`, `fallbacks`), paid server features, and any
 * unknown caller properties are never forwarded upstream.
 * Catalog dimensions for fixed-width models describe local storage shape only.
 */
export function buildUpstreamBody(
  body: EmbeddingProxyRequest & { user?: string },
  requestedModel = body.model
): Record<string, unknown> {
  const fixedDimensions = getKiloEmbeddingModel(requestedModel)?.dimensionMode === 'fixed';
  const upstreamBody: Record<string, unknown> = {
    model: body.model,
    input: body.input,
  };
  if (body.encoding_format !== undefined) upstreamBody.encoding_format = body.encoding_format;
  if (!fixedDimensions && body.dimensions !== undefined) upstreamBody.dimensions = body.dimensions;
  if (body.safety_identifier !== undefined) {
    upstreamBody.safety_identifier = body.safety_identifier;
  }
  if (body.provider !== undefined) upstreamBody.provider = body.provider;
  if (body.input_type !== undefined) upstreamBody.input_type = body.input_type;
  return upstreamBody;
}
