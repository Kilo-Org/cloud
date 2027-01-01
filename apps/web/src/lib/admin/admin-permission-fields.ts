/**
 * Canonical platform-admin permission descriptors shared by the admin UI and
 * server router. Kept client-safe so both sides derive keys, labels, columns,
 * audit notes, control IDs, descriptions, and fail-closed defaults from one
 * source of truth.
 */
export const ADMIN_PERMISSION_FIELDS = [
  {
    key: 'isSuperadmin',
    column: 'is_super_admin',
    label: 'Superadmin',
    noteLabel: 'superadmin',
    controlId: 'permission-superadmin',
    description:
      'SUPER USER credential: can grant and revoke admin access and every permission above. Grant only to the small set of people who administer admins. Most admins should NOT have this.',
    badgeVariant: 'warning',
    defaultValue: false,
  },
  {
    key: 'canViewSessions',
    column: 'can_view_sessions',
    label: 'Session viewer',
    noteLabel: 'session viewer',
    controlId: 'permission-session-viewer',
    description: 'Can inspect customer Session Traces and raw conversation history.',
    badgeVariant: 'secondary',
    defaultValue: false,
  },
  {
    key: 'canManageCredits',
    column: 'can_manage_credits',
    label: 'Credit manager',
    noteLabel: 'credit manager',
    controlId: 'permission-credit-manager',
    description: 'Can grant, nullify, and otherwise manage customer credits.',
    badgeVariant: 'secondary',
    defaultValue: false,
  },
  {
    key: 'canExportApiRequestLogs',
    column: 'can_export_api_request_logs',
    label: 'API request log exporter',
    noteLabel: 'API request log export',
    controlId: 'permission-api-request-log-exporter',
    description:
      'Can export logged API requests and responses of opted-in accounts and organizations, and provider metadata of any account or organization.',
    badgeVariant: 'secondary',
    defaultValue: false,
  },
  {
    key: 'canUseInternalReadProxy',
    column: 'can_use_internal_read_proxy',
    label: 'Read Proxy',
    noteLabel: 'internal read proxy',
    controlId: 'permission-internal-read-proxy-user',
    description: 'Mint temporary read-only internal proxy tokens (DB replica).',
    badgeVariant: 'secondary',
    defaultValue: false,
  },
  {
    key: 'canAccessFactory',
    column: 'can_access_factory',
    label: 'KFactory access',
    noteLabel: 'KFactory',
    controlId: 'permission-kfactory-access',
    description: 'Can open KFactory in Personal and organization workspaces when enabled.',
    badgeVariant: 'secondary',
    defaultValue: false,
  },
] as const;

export type AdminPermissionField = (typeof ADMIN_PERMISSION_FIELDS)[number];
export type AdminPermissionKey = AdminPermissionField['key'];
export type AdminPermissionColumn = AdminPermissionField['column'];
export type AdminPermissionValues = Record<AdminPermissionKey, boolean>;

export const ADMIN_PERMISSION_FIELD_BY_KEY = Object.fromEntries(
  ADMIN_PERMISSION_FIELDS.map(field => [field.key, field])
) as Record<AdminPermissionKey, AdminPermissionField>;

export const SUBORDINATE_ADMIN_PERMISSION_FIELDS = ADMIN_PERMISSION_FIELDS.filter(
  field => field.key !== 'isSuperadmin'
);

export const DEFAULT_ADMIN_PERMISSIONS = Object.fromEntries(
  ADMIN_PERMISSION_FIELDS.map(field => [field.key, field.defaultValue])
) as AdminPermissionValues;

export function readAdminPermissions(
  user: Record<AdminPermissionColumn, boolean>
): AdminPermissionValues {
  return Object.fromEntries(
    ADMIN_PERMISSION_FIELDS.map(field => [field.key, user[field.column]])
  ) as AdminPermissionValues;
}

export function diffAdminPermissionValues(
  values: AdminPermissionValues,
  target: Record<AdminPermissionColumn, boolean>
): Partial<AdminPermissionValues> {
  const changed: Partial<AdminPermissionValues> = {};
  for (const field of ADMIN_PERMISSION_FIELDS) {
    if (values[field.key] !== target[field.column]) {
      changed[field.key] = values[field.key];
    }
  }
  return changed;
}

export function diffAdminPermissionColumns(
  target: Record<AdminPermissionColumn, boolean>,
  permissions: Partial<AdminPermissionValues>
): Partial<Record<AdminPermissionColumn, boolean>> {
  const changes: Partial<Record<AdminPermissionColumn, boolean>> = {};
  for (const field of ADMIN_PERMISSION_FIELDS) {
    const next = permissions[field.key];
    if (next !== undefined && next !== target[field.column]) {
      changes[field.column] = next;
    }
  }
  return changes;
}

export function formatAdminPermissionNote(field: AdminPermissionField, granted: boolean): string {
  return `${granted ? 'Granted' : 'Revoked'} ${field.noteLabel} access.`;
}
