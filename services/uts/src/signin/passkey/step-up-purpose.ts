import {
  ADMIN_READ_PROXY_PATH,
  ADMIN_SECRETS_PATH,
  ADMIN_SIGNING_KEYS_PATH,
  type ADMIN_STEP_UP_PATHS,
  utsScopeEntry,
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

/** The scope, admin path, recovery page label, and step-up prompt each purpose authorizes. */
export const STAFF_STEP_UP_PURPOSE_METADATA = {
  'staff:sts:secret-crud.manage': {
    scope: 'sts:secret-crud',
    adminPath: ADMIN_SECRETS_PATH,
    pageLabel: 'admin secrets',
    prompt: 'Confirm with your passkey to authorize secret changes on the admin secrets page.',
  },
  'staff:internal-read-proxy:staff.manage': {
    scope: 'internal-read-proxy:staff.manage',
    adminPath: ADMIN_READ_PROXY_PATH,
    pageLabel: 'admin read-proxy',
    prompt:
      'Confirm with your passkey to authorize internal read-proxy management on the admin read-proxy page.',
  },
  'staff:uts:keys.revoke-kid': {
    scope: 'uts:keys.revoke-kid',
    adminPath: ADMIN_SIGNING_KEYS_PATH,
    pageLabel: 'admin signing-keys',
    prompt:
      'Confirm with your passkey to authorize signing-key revocation on the admin signing-keys page.',
  },
} as const satisfies Record<
  StaffStepUpPurpose,
  {
    readonly scope: string;
    readonly adminPath: (typeof ADMIN_STEP_UP_PATHS)[number];
    readonly pageLabel: string;
    readonly prompt: string;
  }
>;

const STAFF_STEP_UP_PURPOSE_BY_SCOPE = new Map<string, StaffStepUpPurpose>(
  STAFF_STEP_UP_PURPOSES.map(
    purpose => [STAFF_STEP_UP_PURPOSE_METADATA[purpose].scope, purpose] as const
  )
);

/** The exact staff step-up purpose a step-up scope requires, or null when it has none. */
export function staffStepUpPurposeForScope(scope: string): StaffStepUpPurpose | null {
  if (utsScopeEntry(scope)?.stepUp !== true) return null;
  return STAFF_STEP_UP_PURPOSE_BY_SCOPE.get(scope) ?? null;
}

/** Whether a staff scope requires a handle step-up, and the purpose it must carry, from one lookup. */
export function staffStepUpPolicy(scope: string): {
  required: boolean;
  expectedPurpose: StaffStepUpPurpose | null;
} {
  const required = utsScopeEntry(scope)?.stepUp === true;
  return {
    required,
    expectedPurpose: required ? (STAFF_STEP_UP_PURPOSE_BY_SCOPE.get(scope) ?? null) : null,
  };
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
  for (const purpose of STAFF_STEP_UP_PURPOSES) {
    const prefix = STAFF_STEP_UP_PURPOSE_METADATA[purpose].adminPath;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return purpose;
  }
  return null;
}
