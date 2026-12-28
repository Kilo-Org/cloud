export const SECURITY_FINDING_SUPERSEDED_REASON_PREFIX = 'superseded:';

// Escape LIKE metacharacters so a prefix containing `%`, `_`, or `\` still
// matches literally, keeping bound SQL LIKE guards aligned with startsWith.
function escapeLikePrefix(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export const SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN = `${escapeLikePrefix(
  SECURITY_FINDING_SUPERSEDED_REASON_PREFIX
)}%`;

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
