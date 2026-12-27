/**
 * Shared alert dimension key serialization.
 *
 * Dimension tuples (provider, model, clientName) are joined with `:` in KV keys
 * and in-memory maps. Escaping `%` and `:` makes that mapping injective, so two
 * distinct tuples can never share a key. Values without `%` or `:` serialize
 * unchanged, preserving existing keys for typical model IDs.
 *
 * Escaped keys live in a versioned namespace (`o11y:v2:...`) that legacy
 * unescaped keys (`o11y:episode:...`, `o11y:alert:...`) can never match. Legacy
 * keys are read-only pre-migration fallbacks and are never written back: a
 * legacy key with a colon in any segment is ambiguous across tuples, so it is
 * not consulted or cleared, while an unambiguous fallback may be deleted after
 * the canonical state is written.
 */

function escapeSegment(value: string): string {
  return value.replace(/%/g, '%25').replace(/:/g, '%3A');
}

function needsEscaping(value: string): boolean {
  return value.includes('%') || value.includes(':');
}

export function serializeDimension(provider: string, model: string, clientName: string): string {
  return `${escapeSegment(provider)}:${escapeSegment(model)}:${escapeSegment(clientName)}`;
}

const KEY_ROOT = 'o11y:';
const CANONICAL_VERSION = 'v2';

function canonicalPrefix(prefix: string): string {
  return prefix.startsWith(KEY_ROOT)
    ? `${KEY_ROOT}${CANONICAL_VERSION}:${prefix.slice(KEY_ROOT.length)}`
    : `${CANONICAL_VERSION}:${prefix}`;
}

export type DimensionKeyVariants = {
  canonical: string;
  /**
   * Pre-migration key to read when `canonical` is absent. Null when there is
   * no safe legacy fallback: unescaped tuples already use `canonical` as their
   * legacy key, and tuples with a colon in any segment have legacy keys that
   * can also describe a different tuple.
   */
  legacy: string | null;
};

export function dimensionKeyVariants(
  prefix: string,
  provider: string,
  model: string,
  clientName: string
): DimensionKeyVariants {
  const legacy = `${prefix}:${provider}:${model}:${clientName}`;
  const escaped = needsEscaping(provider) || needsEscaping(model) || needsEscaping(clientName);
  if (!escaped) return { canonical: legacy, legacy: null };

  const canonical = `${canonicalPrefix(prefix)}:${serializeDimension(provider, model, clientName)}`;
  const legacyIsUnambiguous =
    !provider.includes(':') && !model.includes(':') && !clientName.includes(':');
  return { canonical, legacy: legacyIsUnambiguous ? legacy : null };
}
