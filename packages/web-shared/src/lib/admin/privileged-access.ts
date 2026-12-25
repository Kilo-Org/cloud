import { PASSKEY_STEP_UP_ERROR_CODES } from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';

/**
 * Observe-only contract for privileged platform access.
 *
 * This module defines the vocabulary and measurement only; it does not deny
 * anything. Keep it dependency-free so both `apps/web` and
 * `packages/web-shared` can import it from any runtime boundary, including
 * tests.
 */

/**
 * Where a request's authority comes from. `session` is a NextAuth browser session and
 * `uts_session` a UTS browser session of the `kilo-web` BFF (design 5.5). Staff authority accepts
 * only these two browser sessions; a step-up proof binds to the session's own id.
 */
export type PrivilegedCredentialKind =
  | 'session'
  | 'uts_session'
  | 'human_bearer'
  | 'delegated_workload'
  | 'service_assertion';

export const PRIVILEGED_ACTION_CLASSES = [
  'platform_read',
  'platform_write',
  'sensitive_write',
  'support_read',
  'support_write',
  'worker_admin',
] as const;

export type PrivilegedActionClass = (typeof PRIVILEGED_ACTION_CLASSES)[number];

export const PRIVILEGED_TARGET_KINDS = ['organization', 'user', 'service', 'none'] as const;

export type PrivilegedTargetKind = (typeof PRIVILEGED_TARGET_KINDS)[number];

export type PrivilegedTarget = {
  kind: PrivilegedTargetKind;
  id: string | null;
};

export const ADMIN_ACCESS_SURFACES = ['rest', 'trpc', 'server-component'] as const;

export type AdminAccessSurface = (typeof ADMIN_ACCESS_SURFACES)[number];

/** Surfaces that authenticate from their own request headers, never a tRPC hop. */
export type AdminRequestSurface = Exclude<AdminAccessSurface, 'trpc'>;

export const STEP_UP_SURFACES = ADMIN_ACCESS_SURFACES;

export type StepUpSurface = AdminAccessSurface;

/**
 * What an operation-class step-up proof is bound to: one action class, one
 * exact operation, and the target account where the caller knows it. The
 * refusal carries it so the admin UI can mint the same binding; only its hash
 * is stored.
 */
export type StepUpOperationBinding = {
  actionClass: PrivilegedActionClass;
  surface: StepUpSurface;
  /** Exact tRPC procedure path or request pathname. */
  route: string;
  /** Lower-cased tRPC operation type or HTTP method. */
  method: string;
  targetKind: PrivilegedTargetKind;
  targetId: string | null;
};

export type PlatformAdminPermissions = {
  isAdmin: boolean;
  isSuperAdmin: boolean;
  canViewSessions: boolean;
  canManageCredits: boolean;
  canExportApiRequestLogs: boolean;
  canUseInternalReadProxy: boolean;
  canAccessFactory: boolean;
};

export type AdminStepUpState =
  /** Measurement did not run (for example, step-up mode is off). */
  | { status: 'absent' }
  /** The session predates the per-session claim and cannot be bound to a proof. */
  | { status: 'session_unbound' }
  /** The actor has no passkey enrolled, so no step-up proof can be minted. */
  | { status: 'not_enrolled' }
  /** The actor is enrolled but has no live proof for this session and action. */
  | { status: 'required' }
  | { status: 'expired'; verifiedAt: string }
  /** The newest proof for this session and action was explicitly revoked. */
  | { status: 'revoked'; verifiedAt: string }
  | {
      status: 'fresh';
      method: 'webauthn_uv';
      verifiedAt: string;
      expiresAt: string;
    };

/**
 * What the admin step-up middleware authorized for this request, so a
 * specialized guard chained on it can tell whether the measured decision
 * actually covers the action and target its resolver acts on.
 */
export type AdminStepUpDecision = {
  actionClass: PrivilegedActionClass;
  /** The target the guard measured the request for; `id` is null when the request named none. */
  target: PrivilegedTarget;
};

export type SupportGrantSlot = {
  grantId: string;
  organizationId: string;
  actionClass: 'support_read' | 'support_write';
  expiresAt: string;
};

/**
 * Privileged identity only: who is acting as a platform admin, what they may
 * do, and how strongly they proved it. User authentication (the `User` row and
 * its session) stays in the existing auth layer and is passed in by reference
 * (the user id), never folded into this type.
 */
export type AdminAssurance = {
  userId: string;
  permissions: PlatformAdminPermissions;
  stepUp: AdminStepUpState;
  supportGrant: SupportGrantSlot | null;
};

export type PrivilegedAction = {
  actionClass: PrivilegedActionClass;
  target: PrivilegedTarget;
  /** Stable id from the checked-in inventory, when one matched. */
  inventoryId: string | null;
};

export type PrivilegedActor = {
  assurance: AdminAssurance;
  credential: PrivilegedCredentialKind;
  tokenSource: string | null;
  action: PrivilegedAction;
};

export type CredentialProvenanceInput = {
  /** True when the request carried any `Authorization` header. */
  authViaToken: boolean;
  tokenSource?: string | null;
  /** Internal-service tokens minted for trusted callers. */
  internalApiUse?: boolean;
  /** A verified runtime-proxy attestation or scoped Cloud Agent authority. */
  serviceAssertion?: boolean;
  /** A scoped, delegated Cloud Agent authority that is still a workload. */
  delegatedWorkload?: boolean;
  /** The browser session was a UTS one (`kilo-web`), not NextAuth. */
  utsBrowserSession?: boolean;
};

/**
 * Sources that mint a token for an agent, bot, or background workflow. They are
 * not a human sitting at a browser, even when the underlying user is an admin.
 * Anything else that arrives as a bearer token is treated as a human bearer
 * key, which is the credential class this telemetry alerts on.
 */
const DELEGATED_WORKLOAD_TOKEN_SOURCES = new Set([
  'cloud-agent',
  'code-review',
  'security-agent',
  'kilo-bot',
  'kilo-chat',
  'mcp-catalog',
  'internal-bot',
  'discord-bot',
]);

export function isDelegatedWorkloadTokenSource(tokenSource: string | null | undefined): boolean {
  return typeof tokenSource === 'string' && DELEGATED_WORKLOAD_TOKEN_SOURCES.has(tokenSource);
}

export function deriveCredentialKind(input: CredentialProvenanceInput): PrivilegedCredentialKind {
  if (!input.authViaToken) return input.utsBrowserSession ? 'uts_session' : 'session';
  if (input.serviceAssertion || input.internalApiUse) return 'service_assertion';
  if (input.delegatedWorkload || isDelegatedWorkloadTokenSource(input.tokenSource)) {
    return 'delegated_workload';
  }
  return 'human_bearer';
}

/** True for the two browser sessions staff authority and step-up accept. */
export function isBrowserSessionCredential(
  credential: PrivilegedCredentialKind | undefined
): credential is 'session' | 'uts_session' {
  return credential === 'session' || credential === 'uts_session';
}

export function describePrivilegedAction(
  actionClass: PrivilegedActionClass,
  target: PrivilegedTarget = { kind: 'none', id: null },
  inventoryId: string | null = null
): PrivilegedAction {
  return { actionClass, target, inventoryId };
}
export const ADMIN_STEP_UP_ABSENT: AdminStepUpState = { status: 'absent' };

export function createAdminAssurance(params: {
  userId: string;
  permissions: PlatformAdminPermissions;
  supportGrant?: SupportGrantSlot | null;
  stepUp?: AdminStepUpState;
}): AdminAssurance {
  return {
    userId: params.userId,
    permissions: params.permissions,
    stepUp: params.stepUp ?? ADMIN_STEP_UP_ABSENT,
    supportGrant: params.supportGrant ?? null,
  };
}

export const STEP_UP_ERROR_CODES = [
  'MFA_REQUIRED',
  'MFA_EXPIRED',
  PASSKEY_STEP_UP_ERROR_CODES.notEnrolled,
  PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound,
  'BEARER_NOT_ALLOWED',
  'REAUTH_REQUIRED',
  'STEP_UP_UNAVAILABLE',
] as const;

export type StepUpErrorCode = (typeof STEP_UP_ERROR_CODES)[number];

export const STEP_UP_PURPOSES = ['session', 'operation'] as const;

export type StepUpProofPurpose = (typeof STEP_UP_PURPOSES)[number];

/**
 * The client-visible step-up detail carried by a tRPC error (`data.stepUp`) and
 * by a REST refusal (`{ error, stepUp }`). It names only the action class, the
 * purpose and the operation binding; never the session or the proof.
 */
export type StepUpRequirementPayload = {
  code: StepUpErrorCode;
  actionClass: PrivilegedActionClass;
  purpose: StepUpProofPurpose;
  maxAgeSeconds: number;
  binding: StepUpOperationBinding | null;
};

/**
 * Cause attached to a FORBIDDEN tRPC error when enforcement refuses a request
 * for missing or stale step-up. The error formatter exposes only these fields
 * as `data.stepUp`, never the underlying session or proof.
 */
export class StepUpRequiredError extends Error {
  readonly code: StepUpErrorCode;
  readonly actionClass: PrivilegedActionClass;
  readonly purpose: StepUpProofPurpose;
  readonly maxAgeSeconds: number;
  /** Set for an operation-class refusal; null for a session-class one. */
  readonly binding: StepUpOperationBinding | null;
  /**
   * The measured step-up state when the refusal came from a guard evaluation.
   * Server-internal: the tRPC formatter and REST payload expose only the
   * client-visible fields above, never this state.
   */
  readonly state: AdminStepUpState | null;

  constructor(params: {
    code: StepUpErrorCode;
    actionClass: PrivilegedActionClass;
    purpose: StepUpProofPurpose;
    maxAgeSeconds: number;
    binding?: StepUpOperationBinding | null;
    state?: AdminStepUpState | null;
  }) {
    super(params.code);
    this.name = 'StepUpRequiredError';
    this.code = params.code;
    this.actionClass = params.actionClass;
    this.purpose = params.purpose;
    this.maxAgeSeconds = params.maxAgeSeconds;
    this.binding = params.binding ?? null;
    this.state = params.state ?? null;
  }
}
