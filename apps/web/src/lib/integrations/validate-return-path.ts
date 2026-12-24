const RETURN_PATH_BASE = 'https://return-path.invalid';

export type ValidateReturnPathOptions = {
  maxLength?: number;
  allowFragment?: boolean;
  allowPathTraversal?: boolean;
};

export const STRICT_RETURN_PATH_OPTIONS = {
  maxLength: 2048,
  allowFragment: false,
  allowPathTraversal: false,
} as const satisfies ValidateReturnPathOptions;

function containsUnsafeReturnPathCharacter(candidate: string): boolean {
  return [...candidate].some(character => {
    const codePoint = character.charCodeAt(0);
    return character === '\\' || codePoint <= 0x1f || codePoint === 0x7f;
  });
}

function hasUnsafePathTraversal(candidate: string): boolean {
  // Split off the raw query/fragment first so an encoded `?` cannot truncate
  // the path, then decode the whole path before splitting so dot segments
  // hidden behind encoded slashes (e.g. `%2e%2e%2f`) are still caught.
  const rawPath = candidate.split(/[?#]/, 1)[0] ?? '';
  let decodedPath: string;
  try {
    // Validate the entire value for malformed percent-encoding too.
    decodeURIComponent(candidate);
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return true;
  }

  return decodedPath.split('/').some(segment => segment === '.' || segment === '..');
}

export function validateReturnPath(
  candidate: string,
  options: ValidateReturnPathOptions = {}
): string | null {
  const { maxLength, allowFragment = true, allowPathTraversal = true } = options;

  if (maxLength !== undefined && candidate.length > maxLength) return null;
  if (!candidate.startsWith('/') || containsUnsafeReturnPathCharacter(candidate)) return null;
  if (!allowFragment && candidate.includes('#')) return null;
  if (!allowPathTraversal && hasUnsafePathTraversal(candidate)) return null;

  try {
    const resolved = new URL(candidate, RETURN_PATH_BASE);
    const normalizedPath = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    if (resolved.origin !== RETURN_PATH_BASE || normalizedPath.startsWith('//')) return null;
    return normalizedPath;
  } catch {
    return null;
  }
}
