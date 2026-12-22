export const SECURITY_FINDING_SUPERSEDED_REASON_PREFIX = 'superseded:';

export const SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN = `${SECURITY_FINDING_SUPERSEDED_REASON_PREFIX}%`;

// SQL literal forms derived from the persisted marker so raw SQL guards cannot
// drift from the TypeScript classification helpers.
export const SECURITY_FINDING_SUPERSEDED_REASON_SQL_LITERAL = `'${SECURITY_FINDING_SUPERSEDED_REASON_PREFIX}'`;
export const SECURITY_FINDING_SUPERSEDED_REASON_SQL_LIKE_PATTERN = `'${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN}'`;

export function buildSecurityFindingSupersededReason(canonicalFindingId: string): string {
  return `${SECURITY_FINDING_SUPERSEDED_REASON_PREFIX}${canonicalFindingId}`;
}

export function hasSupersededFindingIgnoredReason(
  ignoredReason: string | null | undefined
): boolean {
  return (
    typeof ignoredReason === 'string' &&
    ignoredReason.startsWith(SECURITY_FINDING_SUPERSEDED_REASON_PREFIX)
  );
}

export function parseSupersededFindingId(ignoredReason: string | null | undefined): string | null {
  const reason = ignoredReason ?? '';
  if (!hasSupersededFindingIgnoredReason(reason)) return null;
  const findingId = reason.slice(SECURITY_FINDING_SUPERSEDED_REASON_PREFIX.length);
  return findingId || null;
}
