const REPO_PATH_PREFIXES = ['apps/', 'services/', 'packages/'] as const;

export const OVERSIZED_STRING_PLACEHOLDER = '[truncated]';
export const MAX_RAW_STRING_CHARS = 4_096;

export function truncate(value: string, maxChars: number): string {
  return value.trim().slice(0, maxChars);
}

export function normalizeRepositoryFile(
  raw: string,
  redact: (value: string) => string,
  options: { maxChars: number; maxRawChars?: number; stripQueryAndHash?: boolean }
): string | undefined {
  if (options.maxRawChars !== undefined && raw.length > options.maxRawChars) {
    return OVERSIZED_STRING_PLACEHOLDER;
  }
  let path = raw.trim().replaceAll('\\', '/');
  // URL userinfo and DSNs can contain '/', '?', or '#'; scrub the whole string before any
  // prefix, delimiter, or path-segment processing breaks the URL or credential boundaries.
  const redactedWhole = path.includes('://');
  if (redactedWhole) path = redact(path);
  path = path.replace(/^file:\/\/\/?/i, '').replace(/^webpack:\/\/\/?/i, '');
  if (options.stripQueryAndHash) {
    const query = path.indexOf('?');
    if (query !== -1) path = path.slice(0, query);
    const hash = path.indexOf('#');
    if (hash !== -1) path = path.slice(0, hash);
  }
  for (const prefix of REPO_PATH_PREFIXES) {
    if (path.startsWith(prefix)) break;
    const nested = path.lastIndexOf(`/${prefix}`);
    if (nested !== -1) {
      path = path.slice(nested + 1);
      break;
    }
  }
  if (path.startsWith('./')) path = path.slice(2);
  let redacted = path;
  if (!redactedWhole) {
    if (/[=:'"\s]/.test(path)) {
      // Multi-segment credential syntax (key=value, quoted JSON, headers) must be redacted whole.
      redacted = redact(path);
    } else {
      redacted = path
        .split('/')
        .map(segment => (segment.length === 0 ? segment : redact(segment)))
        .join('/');
    }
  }
  const safe = truncate(redacted, options.maxChars);
  return safe.length === 0 ? undefined : safe;
}
