import { PERF_PROFILE_MAX_SYMBOL_CHARS } from '@kilocode/sts-contracts';

const REPO_PATH_PREFIXES = ['apps/', 'services/', 'packages/'] as const;

export const OVERSIZED_STRING_PLACEHOLDER = '[truncated]';

export function truncate(value: string, maxChars: number): string {
  return value.trim().slice(0, maxChars);
}

export function normalizeRepositoryFile(
  raw: string,
  redact: (value: string) => string,
  options: { maxChars?: number; maxRawChars?: number } = {}
): string | undefined {
  if (options.maxRawChars !== undefined && raw.length > options.maxRawChars) {
    return OVERSIZED_STRING_PLACEHOLDER;
  }
  let path = raw.trim().replaceAll('\\', '/');
  path = path.replace(/^file:\/\/\/?/i, '').replace(/^webpack:\/\/\/?/i, '');
  const query = path.indexOf('?');
  if (query !== -1) path = path.slice(0, query);
  const hash = path.indexOf('#');
  if (hash !== -1) path = path.slice(0, hash);
  for (const prefix of REPO_PATH_PREFIXES) {
    if (path.startsWith(prefix)) break;
    const nested = path.lastIndexOf(`/${prefix}`);
    if (nested !== -1) {
      path = path.slice(nested + 1);
      break;
    }
  }
  if (path.startsWith('./')) path = path.slice(2);
  const redacted = path
    .split('/')
    .map(segment => (segment.length === 0 ? segment : redact(segment)))
    .join('/');
  const safe = truncate(redacted, options.maxChars ?? PERF_PROFILE_MAX_SYMBOL_CHARS);
  return safe.length === 0 ? undefined : safe;
}
