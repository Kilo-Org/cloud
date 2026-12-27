import {
  ADMIN_READ_PROXY_PATH,
  ADMIN_SECRETS_PATH,
  ADMIN_SIGNING_KEYS_PATH,
  type ADMIN_STEP_UP_PATHS,
} from '@kilocode/uts-contracts';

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

/** The scope, recovery page label, and step-up prompt each purpose authorizes. */
export const STAFF_STEP_UP_PURPOSE_METADATA = {
  'staff:sts:secret-crud.manage': {
    scope: 'sts:secret-crud',
    pageLabel: 'admin secrets',
    prompt: 'Confirm with your passkey to authorize secret changes on the admin secrets page.',
  },
  'staff:internal-read-proxy:staff.manage': {
    scope: 'internal-read-proxy:staff.manage',
    pageLabel: 'admin read-proxy',
    prompt:
      'Confirm with your passkey to authorize internal read-proxy management on the admin read-proxy page.',
  },
  'staff:uts:keys.revoke-kid': {
    scope: 'uts:keys.revoke-kid',
    pageLabel: 'admin signing-keys',
    prompt:
      'Confirm with your passkey to authorize signing-key revocation on the admin signing-keys page.',
  },
} as const satisfies Record<
  StaffStepUpPurpose,
  { readonly scope: string; readonly pageLabel: string; readonly prompt: string }
>;

const STAFF_STEP_UP_PURPOSE_BY_SCOPE = new Map<string, StaffStepUpPurpose>(
  STAFF_STEP_UP_PURPOSES.map(
    purpose => [STAFF_STEP_UP_PURPOSE_METADATA[purpose].scope, purpose] as const
  )
);

const STAFF_STEP_UP_PURPOSE_BY_ADMIN_PATH = {
  [ADMIN_SECRETS_PATH]: 'staff:sts:secret-crud.manage',
  [ADMIN_READ_PROXY_PATH]: 'staff:internal-read-proxy:staff.manage',
  [ADMIN_SIGNING_KEYS_PATH]: 'staff:uts:keys.revoke-kid',
} as const satisfies Record<(typeof ADMIN_STEP_UP_PATHS)[number], StaffStepUpPurpose>;

/** The exact staff step-up purpose a scope requires, or null when the scope has none. */
export function staffStepUpPurposeForScope(scope: string): StaffStepUpPurpose | null {
  return STAFF_STEP_UP_PURPOSE_BY_SCOPE.get(scope) ?? null;
}

/** Whether a value is one of the allowlisted staff step-up purpose strings. */
export function isStaffStepUpPurpose(value: string): value is StaffStepUpPurpose {
  return STAFF_STEP_UP_PURPOSES.some(purpose => purpose === value);
}

/**
 * The step-up purpose for a validated admin return pathname. Only the three privileged surfaces
 * and their nested paths name one; every other `/admin/*` path runs a generic step-up that
 * unlocks no staff scope.
 */
export function staffStepUpPurposeForAdminPath(pathname: string): StaffStepUpPurpose | null {
  const match = Object.entries(STAFF_STEP_UP_PURPOSE_BY_ADMIN_PATH).find(
    ([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
  return match === undefined ? null : match[1];
}
