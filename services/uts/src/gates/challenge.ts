import type { UtsAcr } from '@kilocode/uts-contracts';
import { jsonResponse } from '../responses';

/**
 * Credential-change gates (design 5.11). The identity store decides every gate inside the
 * statement of the gated action (migration 0005): tier B, for creating a PAT or an org bot key, is
 * a sign-in within 10 minutes or a passkey step-up of the same session within 10 minutes. The
 * action's statement records the pass as consumed by its one row, so a pass serves one action of
 * its own account once.
 *
 * A refusal answers with the RFC 9470 step-up challenge: the client signs in again (or completes a
 * passkey check) and retries. `max_age` is the 10-minute window, so an RFC 9470 client asks the
 * authorization server for a sign-in at most that old.
 */

/** Design 5.11: a gate accepts a sign-in or a passkey check at most this old. */
export const GATE_WINDOW_SECONDS = 600;

const DESCRIPTION = 'sign in again or complete a passkey check, then retry within 10 minutes';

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
