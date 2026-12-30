import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { z } from 'zod';
import { passkeyOptionsEnvelopeSchema } from '@kilocode/app-shared/auth';
import { PASSKEY_STEP_UP_ERROR_CODES } from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';

/** The WebAuthn request options a passkey route mints, as `@simplewebauthn/browser` reads them. */
const PasskeyRequestOptionsSchema = z.object({
  challenge: z.string().min(1),
  timeout: z.number().optional(),
  rpId: z.string().optional(),
  allowCredentials: z
    .array(
      z.object({
        id: z.string().min(1),
        type: z.string(),
        transports: z.array(z.string()).optional(),
      })
    )
    .optional(),
  userVerification: z.enum(['discouraged', 'preferred', 'required']).optional(),
  hints: z.array(z.enum(['hybrid', 'security-key', 'client-device'])).optional(),
  extensions: z
    .object({
      appid: z.string().optional(),
      credProps: z.boolean().optional(),
      hmacCreateSecret: z.boolean().optional(),
      minPinLength: z.boolean().optional(),
    })
    .optional(),
});

/** A passkey route's `{ action: 'options' }` answer: the challenge and the options it binds. */
export const PasskeyOptionsResponseSchema = passkeyOptionsEnvelopeSchema.extend({
  options: PasskeyRequestOptionsSchema,
});

/** A step-up route refusal: `{ error: <code> }`. */
export const StepUpRefusalSchema = z.object({ error: z.string() });

/** A step-up verification the server recorded. */
export const StepUpVerifiedSchema = z.object({ verified: z.literal(true) });

export type StepUpCeremonyResult = { ok: true } | { ok: false; code?: string };

export type StepUpOptions =
  | { ok: true; challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }
  | { ok: false; code?: string };

export type StepUpCeremonyDeps = {
  requestOptions: () => Promise<StepUpOptions>;
  startAuthentication: (options: PublicKeyCredentialRequestOptionsJSON) => Promise<unknown>;
  submitAssertion: (challengeId: string, response: unknown) => Promise<StepUpCeremonyResult>;
};

/**
 * One step-up attempt: mint options, run the browser's passkey sheet, submit the
 * assertion. An account with no passkey answers `NOT_ENROLLED`; the caller
 * enrolls one, which needs a code from the person's email. Cancelling the sheet
 * is a terminal result, not a retry. A refused verification carries the server's
 * code, so the caller can tell a session that must sign in again from a retry.
 */
export async function runStepUpCeremony(deps: StepUpCeremonyDeps): Promise<StepUpCeremonyResult> {
  const options = await deps.requestOptions();
  if (!options.ok) return { ok: false, code: options.code };

  let assertion: unknown;
  try {
    assertion = await deps.startAuthentication(options.options);
  } catch (error) {
    // @simplewebauthn/browser throws NotAllowedError when the user dismisses
    // the sheet and AbortError on a timeout. Anything else is a real browser
    // or authenticator failure and must not read as a deliberate cancel.
    const name = error instanceof Error ? error.name : '';
    if (name === 'NotAllowedError' || name === 'AbortError') {
      return { ok: false, code: 'CANCELLED' };
    }
    return { ok: false, code: PASSKEY_STEP_UP_ERROR_CODES.verificationFailed };
  }

  return deps.submitAssertion(options.challengeId, assertion);
}
