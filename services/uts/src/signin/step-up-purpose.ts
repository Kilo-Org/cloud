import {
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  UTS_KEYS_REVOKE_KID_SCOPE,
} from '@kilocode/uts-contracts';

export type StaffStepUpPurpose =
  | typeof INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE
  | typeof UTS_KEYS_REVOKE_KID_SCOPE;

/** What a step-up ceremony was started for: one required scope, or no scope at all. */
export type StepUpPurpose = StaffStepUpPurpose | 'generic';

/**
 * The passkey step-up purpose that satisfies each privileged scope. The stored proof names the
 * exact scope it was completed for, so a step-up for one privileged surface can never satisfy
 * another. A `stepUp: true` scope without an entry here fails closed at mint instead of accepting
 * a shared wildcard purpose.
 */
export const STEP_UP_PURPOSE_BY_SCOPE: Readonly<Record<string, StaffStepUpPurpose>> = {
  [INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE]: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  [UTS_KEYS_REVOKE_KID_SCOPE]: UTS_KEYS_REVOKE_KID_SCOPE,
};

const STAFF_STEP_UP_PURPOSES: ReadonlySet<string> = new Set(
  Object.values(STEP_UP_PURPOSE_BY_SCOPE)
);

export function isStaffStepUpPurpose(
  value: string | null | undefined
): value is StaffStepUpPurpose {
  return value !== null && value !== undefined && STAFF_STEP_UP_PURPOSES.has(value);
}

/** The scope-bound purpose that opens `scope`, or null when the scope has no explicit mapping. */
export function stepUpPurposeForScope(scope: string): StaffStepUpPurpose | null {
  const purpose = Object.hasOwn(STEP_UP_PURPOSE_BY_SCOPE, scope)
    ? STEP_UP_PURPOSE_BY_SCOPE[scope]
    : undefined;
  return purpose ?? null;
}

const STEP_UP_SCOPE_BY_ADMIN_PATH: Readonly<Record<string, StaffStepUpPurpose>> = {
  '/admin/read-proxy': INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  '/admin/signing-keys': UTS_KEYS_REVOKE_KID_SCOPE,
};

/** The step-up purpose an admin page's validated pathname asks for, or null for generic pages. */
export function stepUpPurposeForAdminPath(pathname: string): StaffStepUpPurpose | null {
  for (const [prefix, purpose] of Object.entries(STEP_UP_SCOPE_BY_ADMIN_PATH)) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return purpose;
  }
  return null;
}
