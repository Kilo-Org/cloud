/**
 * Bounded glob matcher for Workload OIDC `subject_pattern` claims.
 * Supports `*` wildcards (at most 4 per pattern) with no regex backtracking (ReDoS-safe).
 * Worst-case time is O(|pattern| * |subject|), bounded by 255 * 1024 operations.
 */

export const MAX_OIDC_SUBJECT_WILDCARDS = 4;
export const MAX_OIDC_SUBJECT_PATTERN_LENGTH = 255;
export const MAX_OIDC_SUBJECT_LENGTH = 1024;

export function isValidOidcSubjectPattern(pattern: string): boolean {
  if (pattern.length < 1 || pattern.length > MAX_OIDC_SUBJECT_PATTERN_LENGTH) return false;
  // Reject bare `*` and leading wildcards so patterns always pin a literal prefix.
  if (pattern.startsWith('*')) return false;
  let wildcards = 0;
  for (let i = 0; i < pattern.length; i++) {
    const code = pattern.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
    if (pattern[i] === '*') {
      wildcards += 1;
      if (wildcards > MAX_OIDC_SUBJECT_WILDCARDS) return false;
    }
  }
  return true;
}

/**
 * Matches `subject` against `pattern` where `*` matches zero or more arbitrary characters.
 * Rejects subjects longer than `MAX_OIDC_SUBJECT_LENGTH` to keep worst-case scan bounded.
 */
export function matchOidcSubject(pattern: string, subject: string): boolean {
  if (!isValidOidcSubjectPattern(pattern)) return false;
  if (subject.length > MAX_OIDC_SUBJECT_LENGTH) return false;
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < subject.length) {
    if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === subject[si]) {
      pi += 1;
      si += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern[pi] === '*') {
    pi += 1;
  }

  return pi === pattern.length;
}

/**
 * Checks that every required key-value pair in `expected` matches the JWT payload's claim value
 * as an exact string (numbers and booleans in JWT claims are not coerced).
 */
export function matchOidcExtraClaims(
  expected: Readonly<Record<string, string>> | null | undefined,
  payload: Readonly<Record<string, unknown>>
): boolean {
  if (!expected) return true;
  for (const [key, value] of Object.entries(expected)) {
    if (payload[key] !== value) return false;
  }
  return true;
}
