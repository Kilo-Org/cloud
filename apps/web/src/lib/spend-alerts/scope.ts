/** Prefixes of the server-only `spend_alert_*` scope key. */
export const PERSONAL_SCOPE_PREFIX = 'user:';
export const ORGANIZATION_SCOPE_PREFIX = 'org:';

/**
 * The owner a set of spend-alert settings belongs to. Either a user (personal
 * spend) or an organization (organization spend). This is the domain form of
 * the `scope_key` stored on every spend-alert table.
 */
export type SpendAlertScope =
  | { type: 'personal'; userId: string }
  | { type: 'organization'; organizationId: string };

/** `user:<kilocode_users.id>` — the personal scope key. */
export function personalScopeKey(userId: string): string {
  return `${PERSONAL_SCOPE_PREFIX}${userId}`;
}

const ORGANIZATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Postgres returns `uuid` columns in canonical lowercase. Normalize valid UUID
 * inputs to the same casing for map keys and lookups, so an uppercase scope id
 * does not miss rows the database returned in lowercase.
 */
export function canonicalOrganizationId(organizationId: string): string {
  return ORGANIZATION_ID_PATTERN.test(organizationId)
    ? organizationId.toLowerCase()
    : organizationId;
}

/** `org:<organizations.id>` — the organization scope key. */
export function organizationScopeKey(organizationId: string): string {
  return `${ORGANIZATION_SCOPE_PREFIX}${canonicalOrganizationId(organizationId)}`;
}

/** Whether `organizationId` is a valid UUID, in any casing. */
export function isOrganizationId(organizationId: string): boolean {
  return ORGANIZATION_ID_PATTERN.test(organizationId);
}

/** The stored `scope_key` for a scope. Shared with the sweep. */
export function spendAlertScopeKey(scope: SpendAlertScope): string {
  return scope.type === 'personal'
    ? personalScopeKey(scope.userId)
    : organizationScopeKey(scope.organizationId);
}

/**
 * Inverse of {@link personalScopeKey}/{@link organizationScopeKey}. Returns
 * `null` for a key that names neither scope. The sweep reads only scope keys, so
 * this is how it recovers the owner to authorize and to query.
 */
export function parseSpendAlertScopeKey(key: string): SpendAlertScope | null {
  if (key.startsWith(PERSONAL_SCOPE_PREFIX)) {
    const userId = key.slice(PERSONAL_SCOPE_PREFIX.length);
    return userId === '' ? null : { type: 'personal', userId };
  }
  if (key.startsWith(ORGANIZATION_SCOPE_PREFIX)) {
    const organizationId = key.slice(ORGANIZATION_SCOPE_PREFIX.length);
    return organizationId === '' ? null : { type: 'organization', organizationId };
  }
  return null;
}
