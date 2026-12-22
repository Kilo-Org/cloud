import * as z from 'zod';
import {
  PRIVILEGED_ACTION_CLASSES,
  STEP_UP_ERROR_CODES,
  STEP_UP_PURPOSES,
  type PrivilegedActionClass,
  type PrivilegedTargetKind,
  type StepUpErrorCode,
  type StepUpOperationBinding,
  type StepUpProofPurpose,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import { stepUpOperationSchema } from '@kilocode/web-shared/lib/admin/step-up-binding';

export type StepUpRequirement = {
  code: StepUpErrorCode;
  actionClass?: PrivilegedActionClass;
  purpose?: StepUpProofPurpose;
  maxAgeSeconds?: number;
  /** The operation an operation-class proof must be minted for. */
  binding?: StepUpOperationBinding;
};

const stepUpRequirementSchema = z.object({
  code: z.enum(STEP_UP_ERROR_CODES),
  actionClass: z.enum(PRIVILEGED_ACTION_CLASSES).optional(),
  purpose: z.enum(STEP_UP_PURPOSES).optional(),
  maxAgeSeconds: z.number().optional(),
  binding: stepUpOperationSchema.nullish(),
});

/**
 * Read one client-visible step-up requirement from an untrusted payload. A
 * malformed payload reads as absent, so the caller falls back to the plain
 * session prompt instead of minting a proof for a descriptor the server cannot
 * match.
 */
export function parseStepUpRequirement(value: unknown): StepUpRequirement | null {
  const parsed = stepUpRequirementSchema.safeParse(value);
  if (!parsed.success) return null;
  return {
    code: parsed.data.code,
    actionClass: parsed.data.actionClass,
    purpose: parsed.data.purpose,
    maxAgeSeconds: parsed.data.maxAgeSeconds,
    binding: parsed.data.binding ?? undefined,
  };
}

/**
 * Read the formatter's `data.stepUp` contract without importing a client
 * error class, so it works for tRPC errors from any link or transport.
 */
export function stepUpRequirementFromError(error: unknown): StepUpRequirement | null {
  if (typeof error !== 'object' || error === null) return null;
  if (!('data' in error)) return null;
  const data = error.data;
  if (typeof data !== 'object' || data === null || !('stepUp' in data)) return null;
  return parseStepUpRequirement(data.stepUp);
}

export function stepUpDialogTitle(requirement: StepUpRequirement): string {
  switch (requirement.code) {
    case 'NOT_ENROLLED':
      return 'Add a passkey to continue';
    case 'SESSION_UNBOUND':
      return 'Sign in again to continue';
    case 'BEARER_NOT_ALLOWED':
      return 'Use a browser session';
    case 'REAUTH_REQUIRED':
      return 'Verify your sign-in';
    case 'STEP_UP_UNAVAILABLE':
      return 'Verification is temporarily unavailable';
    case 'MFA_EXPIRED':
      return 'Your verification expired';
    case 'MFA_REQUIRED':
      return 'Verify it is you';
  }
}

const stepUpTargetNouns = {
  user: 'account',
  organization: 'organization',
  service: 'service',
  none: 'target',
} satisfies Record<PrivilegedTargetKind, string>;

/** Name the operation an operation-class proof is minted for. */
function stepUpOperationSentence(binding: StepUpOperationBinding): string {
  const target =
    binding.targetId === null
      ? ''
      : ` for ${stepUpTargetNouns[binding.targetKind]} ${binding.targetId}`;
  return `This confirmation covers ${binding.method.toUpperCase()} ${binding.route}${target}.`;
}

export function stepUpDialogDescription(requirement: StepUpRequirement): string {
  switch (requirement.code) {
    case 'NOT_ENROLLED':
      return 'Admin actions need a passkey. Add one now, then verify it to continue.';
    case 'SESSION_UNBOUND':
      return 'This browser session predates session-bound MFA. Signing out signs you out of every browser; then sign in and retry the action.';
    case 'BEARER_NOT_ALLOWED':
      return 'API tokens cannot complete MFA. Use the Kilo web console with a browser session.';
    case 'REAUTH_REQUIRED':
      return 'Sign in again before adding another passkey.';
    case 'STEP_UP_UNAVAILABLE':
      return 'MFA verification could not be checked. Try again in a moment. If it keeps failing, contact support.';
    case 'MFA_EXPIRED':
    case 'MFA_REQUIRED': {
      const prompt = 'Confirm it is you with your passkey to continue.';
      const binding = requirement.binding;
      if (!binding || requirement.purpose === 'session') return prompt;
      // This switch binds a digest of the submitted settings, not an entity an admin can identify.
      if (
        binding.surface === 'trpc' &&
        binding.route === 'admin.usageBackfill.setEnabled' &&
        binding.method.toLowerCase() === 'mutation' &&
        binding.targetKind === 'none'
      ) {
        return 'Use your passkey to confirm this change to the usage backfill.';
      }
      return `${prompt} ${stepUpOperationSentence(binding)}`;
    }
  }
}

/**
 * Read the REST 403 `{ error, stepUp }` contract used by adminOnly routes. The
 * older `{ error }`-only refusal still reads as a plain requirement.
 */
export async function stepUpRequirementFromResponse(
  response: Response
): Promise<StepUpRequirement | null> {
  if (response.status !== 403) return null;
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  if ('stepUp' in body && body.stepUp !== undefined && body.stepUp !== null) {
    const requirement = parseStepUpRequirement(body.stepUp);
    if (requirement) return requirement;
  }
  if (!('error' in body)) return null;
  const { error } = body;
  const requirement = parseStepUpRequirement({ code: error });
  return requirement;
}
