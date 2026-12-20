/**
 * The passkey step-up purpose that authorizes one handle-gated privileged staff scope.
 *
 * The step-up proof stored on the browser session (`handle_step_up_purpose`) names the exact
 * scope it was completed for, so a proof for one privileged surface cannot be reused for
 * another. `sts:secret-crud.approve` is deliberately absent: it is authorized only by its own
 * single-use, target-bound confirmation record, never by a handle step-up purpose.
 */
export const STAFF_STEP_UP_PURPOSES = [
  'staff:sts:secret-crud.manage',
  'staff:internal-read-proxy:staff.manage',
  'staff:uts:keys.revoke-kid',
] as const;

export type StaffStepUpPurpose = (typeof STAFF_STEP_UP_PURPOSES)[number];

const STAFF_STEP_UP_PURPOSE_BY_SCOPE: Readonly<Record<string, StaffStepUpPurpose>> = {
  'sts:secret-crud': 'staff:sts:secret-crud.manage',
  'internal-read-proxy:staff.manage': 'staff:internal-read-proxy:staff.manage',
  'uts:keys.revoke-kid': 'staff:uts:keys.revoke-kid',
};

const STAFF_STEP_UP_PURPOSE_BY_ADMIN_PATH: Readonly<Record<string, StaffStepUpPurpose>> = {
  '/admin/secrets': 'staff:sts:secret-crud.manage',
  '/admin/read-proxy': 'staff:internal-read-proxy:staff.manage',
  '/admin/signing-keys': 'staff:uts:keys.revoke-kid',
};

/** The exact staff step-up purpose a scope requires, or null when the scope has none. */
export function staffStepUpPurposeForScope(scope: string): StaffStepUpPurpose | null {
  return Object.hasOwn(STAFF_STEP_UP_PURPOSE_BY_SCOPE, scope)
    ? STAFF_STEP_UP_PURPOSE_BY_SCOPE[scope]!
    : null;
}

/** Whether a value is one of the allowlisted staff step-up purpose strings. */
export function isStaffStepUpPurpose(value: string): value is StaffStepUpPurpose {
  return (STAFF_STEP_UP_PURPOSES as readonly string[]).includes(value);
}

/**
 * The step-up purpose for a validated admin return pathname. Only the three privileged surfaces
 * name one; every other `/admin/*` path runs a generic step-up that unlocks no staff scope.
 */
export function staffStepUpPurposeForAdminPath(pathname: string): StaffStepUpPurpose | null {
  return Object.hasOwn(STAFF_STEP_UP_PURPOSE_BY_ADMIN_PATH, pathname)
    ? STAFF_STEP_UP_PURPOSE_BY_ADMIN_PATH[pathname]!
    : null;
}
