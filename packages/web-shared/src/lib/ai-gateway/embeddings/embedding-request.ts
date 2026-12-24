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

/** The most inputs the OpenAI embeddings API takes in one request. */
export const MAX_EMBEDDING_INPUTS = 2048;

/**
 * `input` is text, one token array, or a list of inputs. Items keep their shape: the provider
 * validates them, and OpenRouter also accepts content objects.
 */
export function validateEmbeddingInput(input: unknown): string | undefined {
  if (typeof input === 'string') return undefined;
  if (!Array.isArray(input)) return '`input` must be a string or an array.';
  // One token array is one input, however many tokens it holds.
  if (typeof input[0] === 'number' || input.length <= MAX_EMBEDDING_INPUTS) return undefined;
  return `\`input\` can have at most ${MAX_EMBEDDING_INPUTS} items per request.`;
}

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
