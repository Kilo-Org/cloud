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
  try {
    // Validate the entire value for malformed percent-encoding, then split
    // the raw path before decoding so an encoded `?` cannot truncate it.
    decodeURIComponent(candidate);
  } catch {
    return true;
  }

  const rawPath = candidate.split(/[?#]/, 1)[0] ?? '';
  return rawPath.split('/').some(segment => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    return decoded === '.' || decoded === '..';
  });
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
