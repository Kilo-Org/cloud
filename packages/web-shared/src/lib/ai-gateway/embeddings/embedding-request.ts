import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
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
  const fixedDimensions = getKiloEmbeddingModel(requestedModel)?.dimensionMode === 'fixed';
  const strippedFields: string[] = (
    ['user', 'output_dtype', 'output_dimension', 'providerOptions'] as const
  ).filter(field => body[field] !== undefined);
  if (fixedDimensions && body.dimensions !== undefined) strippedFields.push('dimensions');
  if (strippedFields.length > 0) {
    reportCompatHack('embedding-fields-stripped', {
      model: requestedModel,
      fields: strippedFields,
    });
  }
  const {
    output_dtype: _,
    output_dimension: __,
    user: ___,
    providerOptions: _____,
    ...upstreamBody
  } = body;
  if (!fixedDimensions) return upstreamBody;
  const { dimensions: ____, ...fixedBody } = upstreamBody;
  return fixedBody;
}
