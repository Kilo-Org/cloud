// How Kilo clients may sync local v2 sessions to this organization: allowed or
// denied. The single canonical list: packages/db builds its stored schema and
// projected view from these constants, and the web UI and session-sync Worker
// share the same parsing rules.
export const ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES = ['allow', 'deny'] as const;

export type OrganizationLocalSessionSyncPolicy =
  (typeof ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES)[number];

export const DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY =
  'allow' as const satisfies OrganizationLocalSessionSyncPolicy;

export const ORGANIZATION_LOCAL_SESSION_SYNC_SETTING_KEY = 'localSessionSync' as const;

export function isOrganizationLocalSessionSyncPolicy(
  value: unknown
): value is OrganizationLocalSessionSyncPolicy {
  return value === 'allow' || value === 'deny';
}

/**
 * Resolves a stored local session sync policy. An absent value uses the
 * default, while any other unreadable value (including explicit null) is
 * returned as null so callers fail closed rather than guessing.
 */
export function resolveOrganizationLocalSessionSyncPolicy(
  value: unknown
): OrganizationLocalSessionSyncPolicy | null {
  if (value === undefined) {
    return DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY;
  }
  return isOrganizationLocalSessionSyncPolicy(value) ? value : null;
}
