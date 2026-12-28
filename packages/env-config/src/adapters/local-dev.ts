import type { LocalDerivation } from '../schema';
import type { LoadedManifest, ResolvedTargetVar } from '../load';

export type LocalEnvEntry = {
  key: string;
  value: string;
  description: string;
  localDerivation?: LocalDerivation;
};

/**
 * Returns sorted resolved `dev` variables for one `local` target (consumed by `dev/local/env-sync`).
 */
export function exportLocalTargetVars(manifest: LoadedManifest, targetId: string): LocalEnvEntry[] {
  const target = manifest.targets.get(targetId);
  if (!target) {
    throw new Error(`Unknown manifest target: ${targetId}`);
  }
  if (target.definition.kind !== 'local') {
    throw new Error(`Target '${targetId}' is kind '${target.definition.kind}', expected 'local'`);
  }

  return [...target.dev.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((item: ResolvedTargetVar) => ({
      key: item.key,
      value: item.value,
      description: item.description,
      localDerivation: item.localDerivation,
    }));
}

const ENV_VALUE_NEEDS_QUOTING = /[\s"'#]/;

function decodeDoubleQuoted(value: string): string {
  let decoded = '';
  for (let index = 0; index < value.length; index++) {
    const char = value.charAt(index);
    if (char !== '\\' || index + 1 >= value.length) {
      decoded += char;
      continue;
    }
    const next = value.charAt(index + 1);
    switch (next) {
      case '"':
      case '\\':
        decoded += next;
        index++;
        break;
      case 'n':
        decoded += '\n';
        index++;
        break;
      case 'r':
        decoded += '\r';
        index++;
        break;
      default:
        // Unknown escapes stay literal for backward compatibility with legacy
        // env files that contain plain backslashes (for example Windows paths).
        decoded += char;
        break;
    }
  }
  return decoded;
}

function findClosingQuote(value: string, quote: '"' | "'"): number {
  for (let index = 1; index < value.length; index++) {
    const char = value.charAt(index);
    if (quote === '"' && char === '\\') {
      index++;
      continue;
    }
    if (char === quote) return index;
  }
  return -1;
}

/**
 * Decodes the raw value part of a dotenv assignment.
 *
 * Double-quoted values decode `\"`, `\\`, `\n`, and `\r`; unknown escapes stay
 * literal. Single-quoted values are literal. A quoted value may be followed by
 * a trailing ` # comment`. Unquoted values follow dotenv semantics: a trailing
 * ` # comment` is stripped and a leading `#` produces an empty value.
 */
export function parseEnvValue(rawValue: string): string {
  const value = rawValue.trim();
  const quote = value.charAt(0);
  if (quote === '"' || quote === "'") {
    const closing = findClosingQuote(value, quote);
    if (closing !== -1) {
      const remainder = value.slice(closing + 1).trim();
      if (remainder === '' || remainder.startsWith('#')) {
        const inner = value.slice(1, closing);
        return quote === '"' ? decodeDoubleQuoted(inner) : inner;
      }
    }
  }
  if (value.startsWith('#')) return '';
  return value.replace(/\s+#.*$/, '').trim();
}

/** Serializes a value as a double-quoted dotenv scalar, escaping line breaks. */
export function quoteEnvValue(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
  return `"${escaped}"`;
}

/** Formats a dotenv value, leaving simple tokens and URLs unquoted. */
export function formatEnvValue(value: string): string {
  return ENV_VALUE_NEEDS_QUOTING.test(value) ? quoteEnvValue(value) : value;
}

/** Parses dotenv content into ordered key/value pairs; later assignments win. */
export function parseEnvFile(content: string): Map<string, string> {
  const vars = new Map<string, string>();

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;

    const key = line.slice(0, eqIdx).trim();
    vars.set(key, parseEnvValue(line.slice(eqIdx + 1)));
  }

  return vars;
}
