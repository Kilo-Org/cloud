/**
 * Shared alert dimension key serialization.
 *
 * Dimension tuples (provider, model, clientName) are joined with `:` in KV keys
 * and in-memory maps. Escaping `%` and `:` makes that mapping injective, so two
 * distinct tuples can never share a key. Values without `%` or `:` serialize
 * unchanged, preserving existing keys for typical model IDs.
 */

function escapeSegment(value: string): string {
  return value.replace(/%/g, '%25').replace(/:/g, '%3A');
}

export function serializeDimension(provider: string, model: string, clientName: string): string {
  return `${escapeSegment(provider)}:${escapeSegment(model)}:${escapeSegment(clientName)}`;
}

export type DimensionKeyVariants = {
  canonical: string;
  legacy: string;
};

/**
 * Build a prefixed key in both canonical (escaped) and legacy (unescaped)
 * forms. When nothing needs escaping both values are identical.
 */
export function dimensionKeyVariants(
  prefix: string,
  provider: string,
  model: string,
  clientName: string
): DimensionKeyVariants {
  const canonical = `${prefix}:${serializeDimension(provider, model, clientName)}`;
  const legacy = `${prefix}:${provider}:${model}:${clientName}`;
  return { canonical, legacy: canonical === legacy ? canonical : legacy };
}
