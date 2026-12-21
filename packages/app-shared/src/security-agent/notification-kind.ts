/**
 * The security-finding notification kinds the backend can dispatch.
 *
 * This is the single source of truth shared by the database schema, internal
 * RPC validation, push title-key maps, web email routing, the notifications
 * worker, and security-sync sweep types. Runtime-neutral so every layer can
 * import it without pulling in a database or worker runtime.
 */
export const SECURITY_FINDING_NOTIFICATION_KINDS = [
  'new_finding',
  'sla_warning',
  'sla_breach',
] as const;

export type SecurityFindingNotificationKind = (typeof SECURITY_FINDING_NOTIFICATION_KINDS)[number];

export const SecurityFindingNotificationKind = {
  NewFinding: SECURITY_FINDING_NOTIFICATION_KINDS[0],
  SlaWarning: SECURITY_FINDING_NOTIFICATION_KINDS[1],
  SlaBreach: SECURITY_FINDING_NOTIFICATION_KINDS[2],
} as const;
