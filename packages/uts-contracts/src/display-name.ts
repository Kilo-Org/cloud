export const MAX_SEARCHABLE_DISPLAY_NAME_LENGTH = 200;

const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;
const INVISIBLE_FILLER_RE = /[\u115f\u1160\u2800\u3164\uffa0]/;
const PLACEHOLDER_DISPLAY_NAME_RE = /^(undefined|null)(\s+(undefined|null))?$/i;

/**
 * A trimmed 1..200 character display name without email markers (`@`/`＠`),
 * control/format characters, invisible blank fillers, or OAuth placeholder strings.
 */
export function isSearchableDisplayName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SEARCHABLE_DISPLAY_NAME_LENGTH) return false;
  if (trimmed.includes('@') || trimmed.includes('＠')) return false;
  if (CONTROL_OR_FORMAT_RE.test(trimmed)) return false;
  if (INVISIBLE_FILLER_RE.test(trimmed)) return false;
  if (PLACEHOLDER_DISPLAY_NAME_RE.test(trimmed)) return false;
  return true;
}

function emailLocalParts(email?: string | null | readonly (string | null | undefined)[]): string[] {
  const list = Array.isArray(email) ? email : [email];
  const parts: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string' || !entry.includes('@')) continue;
    const localPart = entry.trim().split('@')[0]?.toLowerCase();
    if (localPart) parts.push(localPart);
  }
  return parts;
}

/**
 * Whether `name` matches the local part (before `@`) of any provided email
 * address, case-insensitively. Sign-in fallbacks (magic-link, OIDC without a
 * real name) often store `email.split('@')[0]` as the display name.
 */
export function isEmailLocalPartFallback(
  name: unknown,
  email?: string | null | readonly (string | null | undefined)[]
): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) return false;
  return emailLocalParts(email).includes(trimmed);
}

/**
 * Picks the best available profile display name from an explicit `name` claim
 * and a `given_name` + `family_name` concatenation. When `name` is unsearchable
 * or merely an email local-part fallback and `fullName` is a real searchable
 * name, `fullName` wins.
 */
export function preferredProfileDisplayName(
  name: unknown,
  fullName: unknown,
  email?: string | null | readonly (string | null | undefined)[]
): string {
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  const trimmedFull = typeof fullName === 'string' ? fullName.trim() : '';
  if (isSearchableDisplayName(trimmedName) && !isEmailLocalPartFallback(trimmedName, email)) {
    return trimmedName;
  }
  if (isSearchableDisplayName(trimmedFull) && !isEmailLocalPartFallback(trimmedFull, email)) {
    return trimmedFull;
  }
  if (isSearchableDisplayName(trimmedName)) return trimmedName;
  if (isSearchableDisplayName(trimmedFull)) return trimmedFull;
  return '';
}
