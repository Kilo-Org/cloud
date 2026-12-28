import type { CatalogEntry, LoadedManifest } from '../load';

export const BEGIN_CATALOG_MARKER = '<!-- BEGIN GENERATED NON-SECRET ENV CATALOG -->';
export const END_CATALOG_MARKER = '<!-- END GENERATED NON-SECRET ENV CATALOG -->';

function escapeCell(value: string): string {
  return value
    .replaceAll('|', '\\|')
    .replaceAll('<!--', '&lt;!--')
    .replaceAll('-->', '--&gt;')
    .replaceAll(/\r\n?|\n/g, ' ')
    .trim();
}

function escapeCodeValue(value: string): string {
  return value
    .replaceAll('|', '\\|')
    .replaceAll(/\r\n?|\n/g, ' ')
    .trim();
}

function formatInlineCode(text: string): string {
  let maxRun = 0;
  let currentRun = 0;
  for (const ch of text) {
    if (ch === '`') {
      currentRun++;
      if (currentRun > maxRun) maxRun = currentRun;
    } else {
      currentRun = 0;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPadding = text.startsWith('`') || text.endsWith('`');
  return needsPadding ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function isMultilinePem(value: string): boolean {
  return (
    /^-{5}BEGIN [A-Z0-9 ]+-{5}\r?\n/.test(value) && /\r?\n-{5}END [A-Z0-9 ]+-{5}\s*$/.test(value)
  );
}

function formatValueCell(value: string | undefined): string {
  if (value === undefined) return '—';
  if (isMultilinePem(value)) return '_multiline_';
  const sanitized = escapeCodeValue(value);
  if (sanitized === '') return '_empty_';
  const trimmed = sanitized.length > 64 ? `${sanitized.slice(0, 61)}…` : sanitized;
  return formatInlineCode(trimmed);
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
      `| \`${escapeCell(entry.canonicalKey)}\` | ${formatTargetsCell(entry)} | ${formatValueCell(entry.dev)} | ${formatValueCell(entry.production)} | ${escapeCell(entry.description)} |`
    );
  }

  lines.push('', END_CATALOG_MARKER);
  return lines.join('\n');
}

function findStandaloneMarkerLines(markdown: string, marker: string): number[] {
  const lines = markdown.split('\n');
  const indices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]?.trimEnd() === marker) {
      indices.push(i);
    }
  }
  return indices;
}

/**
 * Replaces the generated catalog block inside an existing `ENVIRONMENT.md` file while leaving all
 * secret runbooks and surrounding prose untouched. Matches sentinels strictly as standalone lines.
 */
export function spliceEnvironmentCatalog(
  existingMarkdown: string,
  manifest: LoadedManifest
): string {
  const generated = renderEnvironmentCatalogMarkdown(manifest);
  const startLines = findStandaloneMarkerLines(existingMarkdown, BEGIN_CATALOG_MARKER);
  const endLines = findStandaloneMarkerLines(existingMarkdown, END_CATALOG_MARKER);

  if (startLines.length === 0 && endLines.length === 0) {
    const separator = existingMarkdown.endsWith('\n') ? '\n' : '\n\n';
    return `${existingMarkdown}${separator}## Centralized Non-Secret Environment Variables\n\n${generated}\n`;
  }

  if (startLines.length !== 1 || endLines.length !== 1) {
    throw new Error(
      'ENVIRONMENT.md must contain at most one standalone begin/end catalog marker pair'
    );
  }

  const startLine = startLines[0] ?? 0;
  const endLine = endLines[0] ?? 0;
  if (endLine < startLine) {
    throw new Error('ENVIRONMENT.md has malformed generated catalog markers');
  }

  const lines = existingMarkdown.split('\n');
  const before = lines.slice(0, startLine);
  const after = lines.slice(endLine + 1);
  return [...before, ...generated.split('\n'), ...after].join('\n');
}
