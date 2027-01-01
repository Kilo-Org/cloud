import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import * as z from 'zod';
import { EMAIL_VERIFICATION_CODE_LENGTH } from '@kilocode/app-shared/auth';
import {
  createPasskeyOptionsResponseSchema,
  passkeyOptionsObjectSchema,
} from '@kilocode/uts-contracts';

/** The number of digits in the code emailed before a browser session adds a passkey. */
export const PASSKEY_ENROLLMENT_CODE_LENGTH = EMAIL_VERIFICATION_CODE_LENGTH;

/**
 * Stable refusal codes for browser passkey enrollment. This module is free of
 * `server-only` so the route and browser client share one wire map.
 */
export const PASSKEY_ENROLLMENT_ERROR_CODES = {
  reauthRequired: 'REAUTH_REQUIRED',
  emailCodeRequired: 'EMAIL_CODE_REQUIRED',
  emailCodeInvalid: 'EMAIL_CODE_INVALID',
  emailCodeExpired: 'EMAIL_CODE_EXPIRED',
  emailCodeLocked: 'EMAIL_CODE_LOCKED',
  emailCodeCooldown: 'EMAIL_CODE_COOLDOWN',
  emailCodeHourlyLimit: 'EMAIL_CODE_HOURLY_LIMIT',
  emailDeliveryFailed: 'EMAIL_DELIVERY_FAILED',
} as const;

export type PasskeyEnrollmentErrorCode =
  (typeof PASSKEY_ENROLLMENT_ERROR_CODES)[keyof typeof PASSKEY_ENROLLMENT_ERROR_CODES];

/**
 * Generic route refusal payload. `error` stays a string so codes outside the
 * enrollment map (rate limits, unavailable dependencies, invalid requests)
 * parse and map to the client's generic failure state.
 */
export const passkeyEnrollmentRefusalSchema = z.object({
  error: z.string(),
  attemptsLeft: z.number().int().nonnegative().optional(),
  retryAfterSeconds: z.number().int().positive().optional(),
});

export type PasskeyEnrollmentRefusalResponse = z.infer<typeof passkeyEnrollmentRefusalSchema>;

export const passkeyEnrollmentSentSchema = z.object({
  emailCodeId: z.string(),
  expiresInSeconds: z.number().int().positive(),
  email: z.string(),
});

export type PasskeyEnrollmentSentResponse = z.infer<typeof passkeyEnrollmentSentSchema>;

export const passkeyEnrollmentOptionsSchema = createPasskeyOptionsResponseSchema(
  passkeyOptionsObjectSchema as unknown as z.ZodType<PublicKeyCredentialCreationOptionsJSON>
);

export type PasskeyEnrollmentOptionsResponse = z.infer<typeof passkeyEnrollmentOptionsSchema>;
