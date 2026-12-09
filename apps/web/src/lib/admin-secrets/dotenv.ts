/**
 * One dotenv-safe `KEY=value` line for the dev `.env.local` export, serialized so BOTH readers of
 * that file agree byte-for-byte: `@next/env` (dotenv plus the `dotenv-expand` pass, which expands
 * `$VAR`/`${VAR}` even inside single quotes) and the plain `dotenv.parse` callers
 * (`apps/web/src/lib/load-env.ts`, `packages/db/drizzle.config.ts`, which keep `\$` literal).
 *
 * No single line can carry a literal `$` through both — one parser expands it, the other keeps
 * the backslash — so a value containing `$` returns null and the export flags the key instead of
 * handing either reader a silently corrupted secret.
 *
 * Otherwise: bare for plain values, single-quoted (fully literal) when the value has no single
 * quote or line break, double-quoted with escapes when it does. The double-quoted form is used
 * only when no line can be plainer, and it returns null for a value that cannot round-trip there:
 * a bare carriage return (no line expresses it), a backslash (dotenv expands `\n`/`\r`), or an
 * unescaped interior `"` (dotenv stops the quoted value there and reads a following `#` as a
 * comment, truncating it under `@next/env`).
 */
export function dotenvLine(key: string, value: string): string | null {
  // `dotenv-expand` expands `$` (even inside single quotes) while the plain-dotenv readers keep
  // `\$` literal, so no line satisfies both parsers.
  if (value.includes('$')) return null;
  if (/^[A-Za-z0-9_./:@%+-]*$/.test(value)) return `${key}=${value}`;
  // `A='end\'` escapes the closing quote under dotenv, which then reads the following key line
  // as part of the value. No single-quoted line can end in a backslash.
  if (value.endsWith('\\')) return null;
  if (!value.includes("'") && !value.includes('\n') && !value.includes('\r')) {
    return `${key}='${value}'`;
  }
  if (/\r(?!\n)/.test(value)) return null;
  // dotenv keeps backslashes literal inside double quotes (it expands only \n and \r),
  // so a value that needs double quotes and contains a backslash cannot round-trip.
  if (value.includes('\\')) return null;
  // An interior `"` closes the quoted value early; verbatim is the only escape dotenv knows,
  // and `@next/env` then treats a following `#` as the start of a comment.
  if (value.includes('"')) return null;
  // dotenv's double-quoted form expands only \n and \r and keeps every other character
  // literal, so only line breaks are escaped.
  const escaped = value.replace(/\r\n/g, '\\r\\n').replace(/\n/g, '\\n');
  return `${key}="${escaped}"`;
}
