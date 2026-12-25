/**
 * Decodes a dotenv value using the same rules as Node's `util.parseEnv` and
 * `dev/local/env-sync/parse.ts`.
 */
export function parseDotenvValue(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replace(/\\(["\\n])/g, (_match, ch: string) => (ch === 'n' ? '\n' : ch));
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  // An unquoted value follows dotenv semantics, which nextjs applies when it
  // reads the same environment file: a trailing ` # comment` is not part of the
  // value (the e2e stub tags its env line with one). A value that starts with
  // `#` is the comment itself, not content, so it is dotenv's empty value.
  if (value.startsWith('#')) return '';
  return value.replace(/\s+#.*$/, '').trim();
}

/**
 * Quotes a value with double quotes, escaping backslashes, newlines and double quotes.
 * Used as a last-resort fallback when no form is portable across all dotenv readers.
 */
export function quoteEscapedDotenvValue(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/**
 * Encodes a value using only forms that round-trip identically through both Node's
 * `util.parseEnv` (`--env-file`) and `parseDotenvValue`. Returns `undefined` when no
 * portable form exists.
 */
export function encodePortableDotenvValue(value: string): string | undefined {
  if (value.includes('\r')) return undefined;
  if (value === '') return '';
  const needsQuoting =
    /\s/.test(value) ||
    value.includes('"') ||
    value.includes("'") ||
    value.includes('#') ||
    value.startsWith('`');
  if (!needsQuoting) return value;
  if (!value.includes('"') && !value.includes('\\')) {
    return `"${value.replaceAll('\n', '\\n')}"`;
  }
  if (!value.includes("'") && !value.includes('\n')) {
    return `'${value}'`;
  }
  return undefined;
}

/**
 * Formats a dotenv value so it round-trips identically through BOTH Node's `util.parseEnv`
 * (`--env-file`) and `parseDotenvValue`. Throws when no portable form exists.
 */
export function formatDotenvValue(value: string): string {
  if (value.includes('\r')) {
    throw new Error('Dotenv values cannot contain carriage-return (\\r) characters');
  }
  const encoded = encodePortableDotenvValue(value);
  if (encoded === undefined) {
    throw new Error(
      'Dotenv value combines characters that cannot round-trip identically in Node parseEnv and dev/local/env-sync'
    );
  }
  return encoded;
}
