/**
 * Shared wire contract for the pending-link flow: the account-link completion
 * routes and the web form that drives them.
 */

import { z } from 'zod';
import { AUTH_PROVIDER_IDS } from './provider-ids';
import { PENDING_LINK_FAILURES } from './native-auth-contract';

export const PENDING_LINK_KINDS = ['existing_account', 'explicit_link'] as const;

export const PendingLinkKindSchema = z.enum(PENDING_LINK_KINDS);

export type PendingLinkKind = (typeof PENDING_LINK_KINDS)[number];

/**
 * Every wire error code owned by the pending-link flow. Extends the shared
 * failure reasons so their five strings have one definition.
 *
 * The routes can also forward codes defined outside this contract: `SSO_ERROR`
 * from the domain sign-in eligibility check, and the
 * `SIGN_IN_METHOD_CHANGE_REFUSAL_CODES` values from the completion route's
 * sign-in method change checks. `PendingLinkErrorResponseSchema.error` stays a
 * plain string for that reason.
 */
export const PENDING_LINK_ERROR_CODES = {
  ...PENDING_LINK_FAILURES,
  sessionRequired: 'SESSION_REQUIRED',
  sessionUnavailable: 'SESSION_UNAVAILABLE',
  codeNotRequested: 'CODE_NOT_REQUESTED',
  codeInProgress: 'CODE_IN_PROGRESS',
  invalidCode: 'INVALID_CODE',
  tooManyAttempts: 'TOO_MANY_ATTEMPTS',
  tooManyCodes: 'TOO_MANY_CODES',
  rateLimited: 'RATE_LIMITED',
  emailCodeNotAllowed: 'EMAIL_CODE_NOT_ALLOWED',
  emailDeliveryFailed: 'EMAIL_DELIVERY_FAILED',
  blocked: 'BLOCKED',
  invalidOrigin: 'INVALID_ORIGIN',
  payloadTooLarge: 'PAYLOAD_TOO_LARGE',
  invalidRequest: 'INVALID_REQUEST',
} as const;

export type PendingLinkErrorCode =
  (typeof PENDING_LINK_ERROR_CODES)[keyof typeof PENDING_LINK_ERROR_CODES];

const PendingLinkProviderSchema = z.enum(AUTH_PROVIDER_IDS);

const pendingLinkClientSummaryBaseShape = {
  provider: PendingLinkProviderSchema,
  email: z.string(),
  displayName: z.string().nullable(),
  kind: PendingLinkKindSchema,
  emailCode: z.boolean(),
  expiresAt: z.string(),
};

// Pre-proof summaries carry no accountEmail/methods: the server sends them
// only to a session that already proved it is the target account.
export const PendingLinkClientSummarySchema = z.discriminatedUnion('proven', [
  z.object({ proven: z.literal(false), ...pendingLinkClientSummaryBaseShape }).strict(),
  z.object({
    proven: z.literal(true),
    ...pendingLinkClientSummaryBaseShape,
    accountEmail: z.string(),
    methods: z.array(PendingLinkProviderSchema),
  }),
]);

export type PendingLinkClientSummary = z.infer<typeof PendingLinkClientSummarySchema>;

export const PendingLinkCompleteResponseSchema = z.object({
  redirectTo: z.string(),
});

export type PendingLinkCompleteResponse = z.infer<typeof PendingLinkCompleteResponseSchema>;

export const PendingLinkEmailCodeResponseSchema = z.object({
  sent: z.literal(true),
});

export type PendingLinkEmailCodeResponse = z.infer<typeof PendingLinkEmailCodeResponseSchema>;

export const PendingLinkVerifyResponseSchema = z.object({
  callbackUrl: z.string(),
  // Optional so a client built here still accepts an older server's response.
  provider: PendingLinkProviderSchema.optional(),
});

export type PendingLinkVerifyResponse = z.infer<typeof PendingLinkVerifyResponseSchema>;

export const PendingLinkErrorResponseSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
  attemptsLeft: z.number().optional(),
});

export type PendingLinkErrorResponse = z.infer<typeof PendingLinkErrorResponseSchema>;

/**
 * Wire offer a native sign-in returns on `DIFFERENT-OAUTH`. `provider` and
 * `methods` stay open non-empty strings so older apps accept future provider or
 * method ids: unknown methods route to browser sign-in, and an unknown provider
 * id passes through the app's provider label.
 */
export const PendingLinkOfferWireSchema = z.object({
  token: z.string().min(1),
  provider: z.string().min(1),
  email: z.string().min(1),
  methods: z.array(z.string().min(1)),
  emailCode: z.boolean(),
  expiresAt: z.iso.datetime({ offset: true }),
});

export type PendingLinkOfferWire = z.infer<typeof PendingLinkOfferWireSchema>;
