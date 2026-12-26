import * as z from 'zod';

import { parseTimestamp } from '@kilocode/app-shared/utils';
import {
  ADMISSION_RECOVERY_UNKNOWN_KEY,
  type AdmissionRecoveryHint,
  parseAdmissionRecoveryHint,
  type PendingLinkFailureReason,
} from '@kilocode/app-shared/auth';

export { ADMISSION_RECOVERY_UNKNOWN_KEY };
export type { AdmissionRecoveryHint, PendingLinkFailureReason };

const emailCodeResponseSchema = z.object({
  success: z.literal(true),
  challengeId: z.uuid().optional(),
});
const errorResponseSchema = z.object({
  error: z.string(),
  ssoOrganizationId: z.string().min(1).optional(),
  // Parsed on their own below: a malformed method list or link offer must not hide the error code.
  methods: z.unknown().optional(),
  pendingLink: z.unknown().optional(),
  // Parsed on its own below: an unknown hint must be dropped, not hidden, and
  // must never turn a refusal into a recovery.
  recovery: z.unknown().optional(),
});

const signupMethodsSchema = z.array(z.string());

const pendingLinkOfferSchema = z.object({
  token: z.string().min(1),
  provider: z.string().min(1),
  email: z.string().min(1),
  methods: z.array(z.string().min(1)),
  emailCode: z.boolean(),
  expiresAt: z.iso.datetime({ offset: true }),
});

/**
 * A sign-in method waiting to be attached to the existing account that owns its
 * email. `token` is the secret every resolving request sends back as
 * `pendingLinkToken`; `expiresAt` is epoch milliseconds.
 */
export type PendingLinkOffer = {
  token: string;
  provider: string;
  email: string;
  methods: string[];
  emailCode: boolean;
  expiresAt: number;
};

/** What happened to the pending link a successful sign-in carried. */
export type PendingLinkResult =
  | { status: 'linked'; provider: string }
  | { status: 'failed'; reason: PendingLinkFailureReason };

export function parsePendingLinkOffer(value: unknown): PendingLinkOffer | undefined {
  const result = pendingLinkOfferSchema.safeParse(value);
  if (!result.success) {
    return undefined;
  }
  const expiresAt = parseTimestamp(result.data.expiresAt).getTime();
  if (Number.isNaN(expiresAt)) {
    return undefined;
  }
  return { ...result.data, expiresAt };
}

export function parseEmailCodeResponse(value: unknown) {
  const result = emailCodeResponseSchema.safeParse(value);
  return result.success ? result.data : null;
}

export function parseAuthError(value: unknown):
  | {
      code: string;
      ssoOrganizationId?: string;
      signupMethods?: string[];
      pendingLink?: PendingLinkOffer;
      recovery?: AdmissionRecoveryHint;
    }
  | undefined {
  const result = errorResponseSchema.safeParse(value);
  if (!result.success) {
    return undefined;
  }
  const methods = signupMethodsSchema.safeParse(result.data.methods);
  const pendingLink = parsePendingLinkOffer(result.data.pendingLink);
  const recovery = parseAdmissionRecoveryHint(result.data.recovery);
  return {
    code: result.data.error,
    ssoOrganizationId: result.data.ssoOrganizationId,
    signupMethods: methods.success ? methods.data : undefined,
    ...(pendingLink ? { pendingLink } : {}),
    ...(recovery ? { recovery } : {}),
  };
}
