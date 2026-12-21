import { UTS_CREDENTIAL_GATE_WINDOW_SECONDS, type UtsAcr } from '@kilocode/uts-contracts';
import { jsonResponse } from '../responses';

/**
 * Credential-change gates (design 5.11). The identity store decides every gate inside the
 * statement of the gated action. Tier B covers creating a PAT, creating an org bot key, and
 * keeping a flagged org bot key; it accepts a sign-in within 10 minutes or a passkey step-up of
 * the same session within 10 minutes. A credential create records a consumed gate pass bound to
 * its one credential row, which the fresh-gate trigger from Drizzle migration 0008 enforces; a
 * keep re-reads the tier B check after locking its key and session rows so a gate that aged out
 * while waiting cannot keep the key.
 *
 * A refusal answers with the RFC 9470 step-up challenge: the client signs in again (or completes a
 * passkey check) and retries. `max_age` is the 10-minute window, so an RFC 9470 client asks the
 * authorization server for a sign-in at most that old.
 */

/** Design 5.11: a gate accepts a sign-in or a passkey check at most this old. */
export const GATE_WINDOW_SECONDS = UTS_CREDENTIAL_GATE_WINDOW_SECONDS;
const GATE_WINDOW_MINUTES = UTS_CREDENTIAL_GATE_WINDOW_SECONDS / 60;
const DESCRIPTION = `sign in again or complete a passkey check, then retry within ${GATE_WINDOW_MINUTES} minutes`;

/**
 * What an RFC 9470 challenge asks for: `acrValues`, the levels any of which satisfies the
 * resource (section 3, sent as `acr_values` at `/authorize`); `maxAge`, the oldest sign-in it
 * accepts in seconds (sent as `max_age`). Each is omitted when absent.
 */
export type StepUpRequirement = { acrValues?: readonly UtsAcr[]; maxAge?: number };

/**
 * The RFC 9470 section 3 `WWW-Authenticate` value: the `insufficient_user_authentication` Bearer
 * error with the description and the requirement's `acr_values` and `max_age`, in that order.
 * Every value is NQCHAR (RFC 6749 appendix A.6), so none needs escaping inside its quotes.
 */
export function stepUpChallenge(description: string, requirement: StepUpRequirement): string {
  const acrValues = requirement.acrValues ?? [];
  return [
    'Bearer error="insufficient_user_authentication"',
    `error_description="${description}"`,
    ...(acrValues.length === 0 ? [] : [`acr_values="${acrValues.join(' ')}"`]),
    ...(requirement.maxAge === undefined ? [] : [`max_age="${requirement.maxAge}"`]),
  ].join(', ');
}

/** The tier B gate refusal: any sign-in or passkey check within the gate window passes. */
export function gateRequiredResponse(): Response {
  return jsonResponse(
    { error: 'insufficient_user_authentication', error_description: DESCRIPTION },
    401,
    { 'WWW-Authenticate': stepUpChallenge(DESCRIPTION, { maxAge: GATE_WINDOW_SECONDS }) }
  );
}
