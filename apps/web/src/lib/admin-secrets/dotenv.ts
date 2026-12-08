/**
 * One dotenv-safe `KEY=value` line for the dev `.env.local` export, serialized for the
 * `dotenv` parser this repo uses: bare for plain values, single-quoted (fully literal)
 * when the value has no single quote or line break, double-quoted with escapes otherwise.
 * Returns null for a value no dotenv line can represent (a bare carriage return), so the
 * export flags the key instead of silently corrupting it.
 */
export function dotenvLine(key: string, value: string): string | null {
  if (/^[A-Za-z0-9_./:@%+-]*$/.test(value)) return `${key}=${value}`;
  if (!value.includes("'") && !value.includes('\n') && !value.includes('\r')) {
    return `${key}='${value}'`;
  }
  if (/\r(?!\n)/.test(value)) return null;
  // dotenv's double-quoted form expands only \n and \r and keeps every other character
  // (including interior quotes) literal, so only backslashes and line breaks are escaped.
  const escaped = value.replaceAll('\\', '\\\\').replace(/\r\n/g, '\\r\\n').replace(/\n/g, '\\n');
  return `${key}="${escaped}"`;
}
