import { fetchWithTimeout } from '@kilocode/worker-utils';
import { z } from 'zod';
import type { ClientGeoContext } from '@kilocode/worker-utils/client-geo';
import { readBoundedText } from '../../request-body';
import type { TurnstileSettings } from '../providers/config';

/**
 * The server-side Turnstile check of the email start form (design 5.3): a scripted flood cannot
 * make UTS fill an address's inbox. The widget on the sign-in page puts a token in the form's
 * `cf-turnstile-response` field; UTS sends it once to Cloudflare's siteverify API
 * (https://developers.cloudflare.com/turnstile/get-started/server-side-validation/) and accepts
 * it only when Cloudflare says it passed, for this form's action, on the issuer's own host.
 *
 * | Outcome | When | Page |
 * |---|---|---|
 * | `passed` | `success` true, action and hostname match | the start goes on |
 * | `refused` | no token, a forged, expired or reused token, another action or host | 400 |
 * | `retryable` | siteverify did not answer, answered 5xx or not JSON, or `internal-error` | 503 |
 * | `misconfigured` | Cloudflare refused the secret | 500 |
 *
 * The log line carries the outcome and Cloudflare's fixed error codes, never the token or secret.
 */

export const TURNSTILE_RESPONSE_FIELD = 'cf-turnstile-response';
/** The widget's `data-action`; siteverify echoes it, so a token from another form is refused. */
export const TURNSTILE_ACTION = 'email-sign-in';
/** The create card's action, so its token cannot pass another form's check. */
export const TURNSTILE_CREATE_ACTION = 'create-account';
/** The mobile browser admission confirmation action, so its token cannot pass another form's check. */
export const TURNSTILE_MOBILE_AUTHORIZE_ACTION = 'mobile-authorize';
const MAX_TOKEN_LENGTH = 2048;
/**
 * Siteverify answers in tens of milliseconds; the start waits for it and then for Mailgun (10 s,
 * `PROVIDER_TIMEOUT_MS`), so it gets 3 s of its own and counts as retryable after that.
 */
const TURNSTILE_TIMEOUT_MS = 3_000;
/** Siteverify answers a small document; a larger body is never held whole in memory. */
const SITEVERIFY_MAX_BYTES = 16 * 1024;

export type TurnstileOutcome = 'passed' | 'refused' | 'retryable' | 'misconfigured';
export type TurnstileCheck = (
  token: string | null,
  clientIp: string | null,
  /** The form's `data-action`; defaults to the email start's, so a token cannot cross forms. */
  action?: string,
  /** Where the request came from, already privacy-safe; logged with the outcome and nothing else. */
  geo?: ClientGeoContext
) => Promise<TurnstileOutcome>;

const SiteverifySchema = z.object({
  success: z.boolean(),
  'error-codes': z.array(z.string()).default([]),
  hostname: z.string().optional(),
  action: z.string().optional(),
});

const SECRET_ERRORS: readonly string[] = ['missing-input-secret', 'invalid-input-secret'];
const ERROR_CODE = /^[a-z-]{1,40}$/;

/**
 * The log line for one check, as a value so a test can assert its shape without the console. The
 * token, the secret, the address and the hostname never appear: only the fixed outcome, reason,
 * Cloudflare error codes and the privacy-safe client context.
 */
export function turnstileLogLine(
  outcome: TurnstileOutcome,
  reason: string,
  errorCodes: readonly string[] = [],
  geo?: ClientGeoContext
): Record<string, unknown> {
  return {
    event: 'uts.signin.turnstile',
    outcome,
    reason,
    errorCodes: errorCodes.filter(code => ERROR_CODE.test(code)).slice(0, 5),
    ...(geo ?? {}),
  };
}

function settle(
  outcome: TurnstileOutcome,
  reason: string,
  errorCodes: readonly string[] = [],
  geo?: ClientGeoContext
) {
  const line = JSON.stringify(turnstileLogLine(outcome, reason, errorCodes, geo));
  if (outcome === 'passed') console.log(line);
  else console.error(line);
  return outcome;
}

/** `fetcher` is the platform `fetch` in a Worker and a stand-in in tests. */
export function turnstileCheck(
  settings: TurnstileSettings,
  expectedHostname: string,
  fetcher: typeof fetch
): TurnstileCheck {
  return async (token, clientIp, action = TURNSTILE_ACTION, geo) => {
    if (token === null || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      return settle('refused', 'no_token', [], geo);
    }
    const body = new URLSearchParams({ secret: settings.secretKey, response: token });
    if (clientIp !== null) body.set('remoteip', clientIp);
    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetcher,
        settings.verifyUrl,
        {
          method: 'POST',
          body,
          // A redirect must never re-POST the secret to another origin. Workerd rejects the
          // error redirect mode before sending, so `manual` surfaces a redirect as a 3xx
          // answer, which fails the check below instead of being followed.
          redirect: 'manual',
        },
        TURNSTILE_TIMEOUT_MS
      );
    } catch {
      return settle('retryable', 'unreachable', [], geo);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return settle('retryable', `status_${response.status}`, [], geo);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return settle('retryable', `status_${response.status}`, [], geo);
    }
    const text = await readBoundedText(response.body, SITEVERIFY_MAX_BYTES).catch(() => null);
    let document: unknown;
    try {
      document = text === null ? undefined : JSON.parse(text);
    } catch {
      document = undefined;
    }
    const answer = SiteverifySchema.safeParse(document);
    if (!answer.success) return settle('retryable', 'invalid_answer', [], geo);
    const errorCodes = answer.data['error-codes'];
    if (!answer.data.success) {
      if (errorCodes.some(code => SECRET_ERRORS.includes(code))) {
        return settle('misconfigured', 'secret_refused', errorCodes, geo);
      }
      if (errorCodes.includes('internal-error')) {
        return settle('retryable', 'internal_error', errorCodes, geo);
      }
      return settle('refused', 'not_passed', errorCodes, geo);
    }
    if (answer.data.action !== action) return settle('refused', 'other_action', [], geo);
    if (answer.data.hostname !== expectedHostname)
      return settle('refused', 'other_hostname', [], geo);
    return settle('passed', 'passed', [], geo);
  };
}
