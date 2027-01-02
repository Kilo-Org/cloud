import { approvalKeySchema } from '@kilocode/app-shared/approval-key';

// Shared leaf for the press handler, the baked layout copy, and the layout
// tests so they agree on targets without forming an import cycle. It depends
// only on the shared approval-key schema, not on app modules.
/**
 * The Approve target the Live Activity button carries and the press handler
 * routes. `interaction.ts` re-exports it; the layouts read it through the baked
 * copy because the widget process cannot import module bindings.
 */
export const GLANCEABLE_APPROVE_TARGET = 'approve';

/**
 * Read the approval key a session card's Approve target names, or null when
 * the target is not a well-formed session-card target. Bare `approve` belongs
 * to the aggregate card and names no session request.
 */
export function parseSessionApproveTarget(target: string): string | null {
  const prefix = `${GLANCEABLE_APPROVE_TARGET}:`;
  if (!target.startsWith(prefix)) {
    return null;
  }
  const parsed = approvalKeySchema.safeParse(target.slice(prefix.length));
  return parsed.success ? parsed.data : null;
}

/** The exact session and permission an aggregate Approve tap names. */
export type AggregateApproveTarget = {
  kiloSessionId: string;
  permissionId: string;
};

/**
 * The target an aggregate Approve button carries: the base target followed by
 * the encoded session and permission ids, so the tap answers the request the
 * card drew instead of whatever ask is stored when the press lands.
 */
export function encodeAggregateApproveTarget(
  kiloSessionId: string,
  permissionId: string,
  target = GLANCEABLE_APPROVE_TARGET
): string {
  return `${target}:${encodeURIComponent(kiloSessionId)}:${encodeURIComponent(permissionId)}`;
}

/**
 * Parse one aggregate Approve target. A bare legacy target, an undeclared
 * prefix, a missing segment, or malformed percent-encoding answers null: an
 * unbound or malformed tap must never fall through to the mutable ask.
 */
export function parseAggregateApproveTarget(
  value: unknown,
  target = GLANCEABLE_APPROVE_TARGET
): AggregateApproveTarget | null {
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- the widget passes raw press event data
  if (typeof value !== 'string') {
    return null;
  }
  const parts = value.split(':');
  if (parts.length !== 3 || parts[0] !== target) {
    return null;
  }
  const encodedSessionId = parts[1];
  const encodedPermissionId = parts[2];
  if (encodedSessionId === undefined || encodedPermissionId === undefined) {
    return null;
  }
  if (encodedSessionId.length === 0 || encodedPermissionId.length === 0) {
    return null;
  }
  try {
    const kiloSessionId = decodeURIComponent(encodedSessionId);
    const permissionId = decodeURIComponent(encodedPermissionId);
    if (kiloSessionId.length === 0 || permissionId.length === 0) {
      return null;
    }
    return { kiloSessionId, permissionId };
  } catch {
    return null;
  }
}
