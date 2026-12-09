/**
 * One dotenv-safe `KEY=value` line for the dev `.env.local` export, serialized for the
 * `dotenv` parser this repo uses and for the `dotenv-expand` pass `@next/env` runs after it:
 * bare for plain values, single-quoted (fully literal) when the value has no single quote or
 * line break, double-quoted with escapes otherwise. A literal `$` is written `\$`, which
 * `dotenv-expand` leaves unexpanded and then unescapes back to `$` (its `(?<!\\)\$` grammar
 * plus `_resolveEscapeSequences`), so `$VAR`, `${VAR}` and `$$` reach the app byte-for-byte.
 * Returns null for a value no dotenv line can represent (a bare carriage return, or a
 * backslash in a double-quoted value, where dotenv would expand `\n`/`\r`), so the export
 * flags the key instead of silently corrupting it.
 */
export function dotenvLine(key: string, value: string): string | null {
  if (/^[A-Za-z0-9_./:@%+-]*$/.test(value)) return `${key}=${value}`;
  if (!value.includes("'") && !value.includes('\n') && !value.includes('\r')) {
    return `${key}='${value.replaceAll('$', '\\$')}'`;
  }
  if (/\r(?!\n)/.test(value)) return null;
  // dotenv keeps backslashes literal inside double quotes (it expands only \n and \r),
  // so a value that needs double quotes and contains a backslash cannot round-trip.
  if (value.includes('\\')) return null;
  // dotenv's double-quoted form expands only \n and \r and keeps every other character
  // (including interior quotes) literal, so only line breaks are escaped.
  const escaped = value.replace(/\r\n/g, '\\r\\n').replace(/\n/g, '\\n');
  return `${key}="${escaped.replaceAll('$', '\\$')}"`;
}
