const MAX_IMAGE_URL_LENGTH = 2048;

/**
 * Validates and normalizes an optional profile picture URL. Only credential-free
 * HTTPS URLs whose normalized form fits within 2,048 characters are accepted.
 */
export function validHttpsImageUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_IMAGE_URL_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.href.length > MAX_IMAGE_URL_LENGTH
    ) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * A non-empty display name that does not hold an email address (`@` or full-width
 * `＠`), matching the searchable-name rule in organization member search.
 */
export function isSearchableDisplayName(name: string | null | undefined): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  return trimmed.length > 0 && !trimmed.includes('@') && !trimmed.includes('＠');
}

/**
 * Returns the trimmed replacement name when the stored name is empty or an
 * email fallback and the incoming OAuth/SSO name is a real searchable name.
 */
export function backfillSearchableDisplayName(
  existingName: string | null | undefined,
  incomingName: string | null | undefined
): string | null {
  if (isSearchableDisplayName(existingName)) return null;
  if (!incomingName || !isSearchableDisplayName(incomingName)) return null;
  return incomingName.trim();
}
