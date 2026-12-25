const RETURN_PATH_BASE = 'https://return-path.invalid';

export type ReturnPathValidationOptions = {
  maxLength?: number;
  allowFragment?: boolean;
  rejectPathTraversal?: boolean;
};

export const STRICT_OAUTH_RETURN_PATH_OPTIONS: ReturnPathValidationOptions = {
  maxLength: 2048,
  allowFragment: false,
  rejectPathTraversal: true,
};

function containsUnsafeReturnPathCharacter(candidate: string): boolean {
  return [...candidate].some(character => {
    const codePoint = character.charCodeAt(0);
    return character === '\\' || codePoint <= 0x1f || codePoint === 0x7f;
  });
}

function returnPathHasTraversal(candidate: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(candidate);
  } catch {
    // Malformed percent-encoding is rejected by the strict profile.
    return true;
  }
  const pathOnly = decoded.split('?')[0] ?? '';
  return pathOnly.split('/').some(segment => segment === '..' || segment === '.');
}

export function validateReturnPath(
  candidate: string,
  options: ReturnPathValidationOptions = {}
): string | null {
  const { maxLength, allowFragment = true, rejectPathTraversal = false } = options;

  if (maxLength !== undefined && candidate.length > maxLength) return null;
  if (!allowFragment && candidate.includes('#')) return null;
  if (!candidate.startsWith('/') || containsUnsafeReturnPathCharacter(candidate)) return null;
  if (rejectPathTraversal && returnPathHasTraversal(candidate)) return null;

  try {
    const resolved = new URL(candidate, RETURN_PATH_BASE);
    const normalizedPath = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    if (resolved.origin !== RETURN_PATH_BASE || normalizedPath.startsWith('//')) return null;
    return normalizedPath;
  } catch {
    return null;
  }
}
