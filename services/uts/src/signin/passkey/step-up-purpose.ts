import {
  ADMIN_READ_PROXY_PATH,
  ADMIN_SECRETS_PATH,
  ADMIN_SIGNING_KEYS_PATH,
  type ADMIN_STEP_UP_PATHS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';

/**
 * The single source of truth for one handle-gated privileged staff step-up: the passkey purpose
 * the scope requires, its admin return path, and the labels the prompt and recovery pages show.
 *
 * The step-up proof stored on the browser session (`handle_step_up_purpose`) names the exact
 * scope it was completed for, so a proof for one privileged surface cannot be reused for
 * another. `sts:secret-crud.approve` is deliberately absent: it is authorized only by its own
 * single-use, target-bound confirmation record, never by a handle step-up purpose.
 */
export const STAFF_STEP_UP_SPECS = [
  {
    purpose: 'staff:sts:secret-crud.manage',
    scope: 'sts:secret-crud',
    adminPath: ADMIN_SECRETS_PATH,
    pageLabel: 'admin secrets',
    actionLabel: 'secret changes',
  },
  {
    purpose: 'staff:internal-read-proxy:staff.manage',
    scope: 'internal-read-proxy:staff.manage',
    adminPath: ADMIN_READ_PROXY_PATH,
    pageLabel: 'admin read-proxy',
    actionLabel: 'internal read-proxy management',
  },
  {
    purpose: 'staff:uts:keys.revoke-kid',
    scope: 'uts:keys.revoke-kid',
    adminPath: ADMIN_SIGNING_KEYS_PATH,
    pageLabel: 'admin signing-keys',
    actionLabel: 'signing-key revocation',
  },
] as const satisfies readonly {
  purpose: string;
  scope: string;
  adminPath: (typeof ADMIN_STEP_UP_PATHS)[number];
  pageLabel: string;
  actionLabel: string;
}[];

export type StaffStepUpSpec = (typeof STAFF_STEP_UP_SPECS)[number];
export type StaffStepUpPurpose = StaffStepUpSpec['purpose'];

export const STAFF_STEP_UP_PURPOSES: readonly StaffStepUpPurpose[] = STAFF_STEP_UP_SPECS.map(
  spec => spec.purpose
);

const STAFF_STEP_UP_SPEC_BY_SCOPE = new Map<string, StaffStepUpSpec>(
  STAFF_STEP_UP_SPECS.map(spec => [spec.scope, spec] as const)
);

const STAFF_STEP_UP_SPEC_BY_PURPOSE = new Map<StaffStepUpPurpose, StaffStepUpSpec>(
  STAFF_STEP_UP_SPECS.map(spec => [spec.purpose, spec] as const)
);

/** The exact staff step-up purpose a scope requires, or null when the scope has none. */
export function staffStepUpPurposeForScope(scope: string): StaffStepUpPurpose | null {
  return STAFF_STEP_UP_SPEC_BY_SCOPE.get(scope)?.purpose ?? null;
}

/** The staff step-up requirement flag and expected purpose for a scope, resolved together. */
export function staffStepUpPolicyForScope(scope: string): {
  required: boolean;
  purpose: StaffStepUpPurpose | null;
} {
  return {
    required: utsScopeEntry(scope)?.stepUp === true,
    purpose: staffStepUpPurposeForScope(scope),
  };
}

/** The full staff step-up spec for a purpose, or null when the purpose has none. */
export function staffStepUpSpecForPurpose(purpose: StaffStepUpPurpose): StaffStepUpSpec | null {
  return STAFF_STEP_UP_SPEC_BY_PURPOSE.get(purpose) ?? null;
}

/** Whether a value is one of the allowlisted staff step-up purpose strings. */
export function isStaffStepUpPurpose(value: string): value is StaffStepUpPurpose {
  return STAFF_STEP_UP_PURPOSES.some(purpose => purpose === value);
}

/**
 * The staff step-up spec for a validated admin return pathname. Only the three privileged surfaces
 * and their nested paths name one; every other `/admin/*` path runs a generic step-up that
 * unlocks no staff scope.
 */
export function staffStepUpSpecForAdminPath(pathname: string): StaffStepUpSpec | null {
  return (
    STAFF_STEP_UP_SPECS.find(
      spec => pathname === spec.adminPath || pathname.startsWith(`${spec.adminPath}/`)
    ) ?? null
  );
}

/** The step-up purpose for a validated admin return pathname, or null for a generic path. */
export function staffStepUpPurposeForAdminPath(pathname: string): StaffStepUpPurpose | null {
  return staffStepUpSpecForAdminPath(pathname)?.purpose ?? null;
}
