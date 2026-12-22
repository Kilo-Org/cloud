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
 * Exclude individual controls, not unknown provider fields. See packages/web-shared/AGENTS.md,
 * “AI gateway request compatibility”. The gateway replaces `user` with `safety_identifier`
 * and doesn't send native Mistral options to OpenRouter or Vercel.
 */
export function buildUpstreamBody(
  body: EmbeddingProxyRequest & { user?: string },
  requestedModel = body.model
): Record<string, unknown> {
  const upstreamBody: Record<string, unknown> = { ...body };
  delete upstreamBody.providerOptions;
  delete upstreamBody.models;
  delete upstreamBody.fallbacks;
  delete upstreamBody.usage;
  delete upstreamBody.user;
  delete upstreamBody.output_dtype;
  delete upstreamBody.output_dimension;

  // Catalog dimensions for fixed-width models describe local storage shape only.
  if (getKiloEmbeddingModel(requestedModel)?.dimensionMode === 'fixed') {
    delete upstreamBody.dimensions;
  }
  return upstreamBody;
}
