import type { CatalogEntry, LoadedManifest } from '../load';

export const BEGIN_CATALOG_MARKER = '<!-- BEGIN GENERATED NON-SECRET ENV CATALOG -->';
export const END_CATALOG_MARKER = '<!-- END GENERATED NON-SECRET ENV CATALOG -->';

function escapeCell(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll(/\r?\n/g, ' ').trim();
}

function formatValueCell(value: string | undefined, manual: boolean): string {
  if (manual) return '_manual_';
  if (value === undefined) return '—';
  const trimmed = value.length > 64 ? `${value.slice(0, 61)}…` : value;
  return `\`${escapeCell(trimmed)}\``;
}

function formatTargetsCell(entry: CatalogEntry): string {
  return entry.bindings
    .map(binding =>
      binding.key === entry.canonicalKey
        ? `\`${binding.target}\``
        : `\`${binding.target}\` (\`${binding.key}\`)`
    )
    .join(', ');
}

/**
 * Renders the generated Markdown catalog table (compliant with `check:md-table-padding`).
 */
export function renderEnvironmentCatalogMarkdown(manifest: LoadedManifest): string {
  const lines: string[] = [
    BEGIN_CATALOG_MARKER,
    '<!-- Auto-generated from config/env/ by @kilocode/env-config. Do not edit manually. -->',
    '',
    '| Variable | Targets | Dev | Production | Description |',
    '|---|---|---|---|---|',
  ];

  for (const entry of manifest.catalog) {
    lines.push(
      `| \`${escapeCell(entry.canonicalKey)}\` | ${formatTargetsCell(entry)} | ${formatValueCell(entry.dev, entry.manual)} | ${formatValueCell(entry.production, entry.manual)} | ${escapeCell(entry.description)} |`
    );
  }

  lines.push('', END_CATALOG_MARKER);
  return lines.join('\n');
}

/**
 * Replaces the generated catalog block inside an existing `ENVIRONMENT.md` file while leaving all
 * secret runbooks and surrounding prose untouched.
 */
export function spliceEnvironmentCatalog(
  existingMarkdown: string,
  manifest: LoadedManifest
): string {
  const generated = renderEnvironmentCatalogMarkdown(manifest);
  const startIdx = existingMarkdown.indexOf(BEGIN_CATALOG_MARKER);
  const endIdx = existingMarkdown.indexOf(END_CATALOG_MARKER);

  if (startIdx === -1 && endIdx === -1) {
    const separator = existingMarkdown.endsWith('\n') ? '\n' : '\n\n';
    return `${existingMarkdown}${separator}## Centralized Non-Secret Environment Variables\n\n${generated}\n`;
  }

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error('ENVIRONMENT.md has malformed generated catalog markers');
  }

  const afterEnd = endIdx + END_CATALOG_MARKER.length;
  return `${existingMarkdown.slice(0, startIdx)}${generated}${existingMarkdown.slice(afterEnd)}`;
}
