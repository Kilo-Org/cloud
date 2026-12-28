import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { OPENAI_ON_BEHALF_OF_TOKEN_HEADER, withTraceabilityMetadata } from './routing';
import { isOpenAiModelServed } from './served-models';
import { OPENAI_CHATGPT_API_URL, readOpenAiChatGptPartnerKey } from './upstream';

/**
 * Detection for an account OpenAI refuses to share a plan for.
 *
 * OpenAI returns `403 subscription_sharing_user_not_eligible` when ChatGPT plan
 * usage is unavailable for the selected user, workspace, or policy. Its
 * "Errors and recovery" reference says to explain the restriction and not to
 * repeat the request or loop through OAuth: every later request on the same
 * account fails the same way, and so does a reconnect to the same account.
 */

const NOT_ELIGIBLE_STATUS = 403;
const NOT_ELIGIBLE_CODE = 'subscription_sharing_user_not_eligible';

/**
 * Shown on the connection card after OpenAI refused the connected account. The
 * refused row stays enabled and errored, so later requests it would serve follow
 * the owner's Kilo-credits fallback setting: refused while it is off, Kilo credits
 * while it is on.
 */
export const OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE =
  "OpenAI doesn't allow this ChatGPT account or workspace to share its plan. Connect a different ChatGPT account. Until then, requests it would serve fail, unless Fall back to Kilo credits is on.";

/**
 * OpenAI returns `401 token_revoked` once it has invalidated the delegated
 * access token, for example after the person disconnects the app in ChatGPT
 * settings. OpenAI sends no notice of the disconnect; its "Errors and recovery"
 * reference says a request that confirms it must stop the token set from being
 * used and ask the person to sign in again. The gateway serves a stored token
 * without refreshing it until it nears expiry, so it would otherwise send the
 * revoked token on every request until then.
 */
const TOKEN_REVOKED_STATUS = 401;
const TOKEN_REVOKED_CODE = 'token_revoked';

function readErrorCode(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const error = body.error;
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

/** Whether an upstream failure says the connected account is not eligible. */
export function isChatGptUserNotEligible(status: number, body: unknown): boolean {
  return status === NOT_ELIGIBLE_STATUS && readErrorCode(body) === NOT_ELIGIBLE_CODE;
}

/** Whether an upstream failure says OpenAI revoked the delegated access token. */
export function isChatGptTokenRevoked(status: number, body: unknown): boolean {
  return status === TOKEN_REVOKED_STATUS && readErrorCode(body) === TOKEN_REVOKED_CODE;
}

/**
 * The model the connect probe asks for. OpenAI checks the model before the
 * account, so the probe must name a model the partner project serves; OpenAI's
 * own inference example uses this one.
 */
const PROBE_MODEL = 'gpt-6.1-sol';

/** A slow probe must not hold up the sign-in callback for long. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Asks OpenAI whether the freshly connected account may share its plan.
 * OpenAI documents no eligibility endpoint; the refusal arrives only on a
 * Responses request, so the probe sends the smallest one. Returns `false` only
 * for the documented refusal. Every other outcome, including a usage limit, an
 * outage, a timeout or a missing partner key, returns `true`: the request-time
 * check in the gateway still catches a refusal later.
 */
export async function probeOpenAiChatGptEligibility(accessToken: string): Promise<boolean> {
  const apiKey = await readOpenAiChatGptPartnerKey();
  if (apiKey === null) return true;

  try {
    if (!(await isOpenAiModelServed(PROBE_MODEL, { partnerKeyVerified: true }))) return true;

    const response = await fetch(`${OPENAI_CHATGPT_API_URL}/responses`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: providerApiKeyHeaderValue(apiKey, 'bearer'),
        [OPENAI_ON_BEHALF_OF_TOKEN_HEADER]: accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: PROBE_MODEL,
        input: 'Reply with OK.',
        max_output_tokens: 16,
        store: false,
        stream: true,
        metadata: withTraceabilityMetadata(null, null),
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });

    if (response.status !== NOT_ELIGIBLE_STATUS) {
      // Only the status matters; stop the stream instead of reading it.
      await response.body?.cancel();
      return true;
    }
    return !isChatGptUserNotEligible(response.status, await response.json());
  } catch {
    return true;
  }
}
