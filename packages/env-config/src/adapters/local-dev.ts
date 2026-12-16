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

/**
 * Formats a dotenv value so it round-trips identically through BOTH Node's `util.parseEnv`
 * (`--env-file`) and `dev/local/env-sync/parse.ts` (`stripEnvQuotes`):
 * - Safe bare tokens are emitted unquoted.
 * - Single-line values without `'` use `'...'` (verbatim in both parsers: preserves tabs, `#`, `"`, `\`).
 * - Values containing `'` or `\n` (without `"` or `\`) use `"..."` with `\n` escaped (identical in both parsers).
 * - Rejects values with `\r`, or combinations (`"` or `\` alongside `'` or `\n`) where Node's
 *   `util.parseEnv` and `stripEnvQuotes` diverge on backslash/quote unescaping.
 */
export function formatDotenvValue(value: string): string {
  if (value.includes('\r')) {
    throw new Error('Dotenv values cannot contain carriage-return (\\r) characters');
  }
  if (value === '') return '';
  const hasEdgeWhitespace = value.trim() !== value;
  const needsQuoting = hasEdgeWhitespace || /[\s"'#\\`$]/.test(value) || value.includes('\n');
  if (!needsQuoting) {
    return value;
  }
  if (!value.includes("'") && !value.includes('\n')) {
    return `'${value}'`;
  }
  if (value.includes('"') || value.includes('\\')) {
    throw new Error(
      'Dotenv value combines single-quote/newline with double-quote or backslash, which cannot round-trip identically in Node parseEnv and dev/local/env-sync'
    );
  }
  return `"${value.replaceAll('\n', '\\n')}"`;
}

/**
 * Renders a deterministic `.env` block for a local target, applying optional untracked developer
 * overrides on top so local workstation tweaks always win over manifest defaults.
 */
export function renderLocalDotenv(
  entries: readonly LocalEnvEntry[],
  overrides: ReadonlyMap<string, string> = new Map()
): string {
  const lines: string[] = [
    '# Auto-generated from config/env manifest — do not edit defaults here.',
    '# Add personal overrides in your untracked local override file.',
  ];
  const seen = new Set<string>();

  for (const entry of entries) {
    seen.add(entry.key);
    const effective = overrides.get(entry.key) ?? entry.value;
    lines.push(`${entry.key}=${formatDotenvValue(effective)}`);
  }

  const extraOverrideKeys = [...overrides.keys()]
    .filter(key => !seen.has(key))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (extraOverrideKeys.length > 0) {
    lines.push('', '# Local developer overrides');
    for (const key of extraOverrideKeys) {
      const value = overrides.get(key);
      if (value !== undefined) {
        lines.push(`${key}=${formatDotenvValue(value)}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}
