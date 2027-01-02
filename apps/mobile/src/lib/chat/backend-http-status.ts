import { z } from 'zod';

/** The HTTP failure classes a backend request or provider failure copy distinguishes. */
export type BackendHttpStatusClass = 'unauthorized' | 'notFound' | 'rateLimited' | 'unavailable';

/** The 401 and 403 a credential refusal answers with. */
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
/** The 404 and 405 an absent endpoint or model answers with. */
const NOT_FOUND = 404;
const METHOD_NOT_ALLOWED = 405;
const TOO_MANY_REQUESTS = 429;
/** The first status that says the endpoint itself failed, not the request. */
const SERVER_ERROR = 500;
/** The status the Kilo gateway answers a paid request with when the account cannot pay. */
const PAYMENT_REQUIRED = 402;
/** The error types the gateway names when it blocks a request for lack of account credits. */
const gatewayCreditsRefusalSchema = z.object({
  error_type: z.enum(['usage_limit_exceeded', 'insufficient_credits']),
});

/** A refusal body carried as raw JSON text rather than an already-parsed object. */
const refusalBodyTextSchema = z.string();

/**
 * The shared failure class a status names, or null when no class covers it.
 * Both request errors and provider failure copy read this, so a status boundary
 * never drifts between the two paths.
 */
export function classifyBackendHttpStatus(
  status: number | undefined
): BackendHttpStatusClass | null {
  if (status === UNAUTHORIZED || status === FORBIDDEN) {
    return 'unauthorized';
  }
  if (status === NOT_FOUND || status === METHOD_NOT_ALLOWED) {
    return 'notFound';
  }
  if (status === TOO_MANY_REQUESTS) {
    return 'rateLimited';
  }
  if (status !== undefined && status >= SERVER_ERROR) {
    return 'unavailable';
  }
  return null;
}

/**
 * Whether a response is the gateway's own block on the account's credits.
 *
 * A 402 alone does not say whose bill it is: an upstream provider's payment
 * refusal can pass through the gateway with the same status. Only a body naming
 * one of the gateway's credit error types qualifies. The body may be raw JSON
 * text or an already-parsed object; provider text is never surfaced.
 */
export function isGatewayCreditsRefusal(status: number | undefined, body: unknown): boolean {
  if (status !== PAYMENT_REQUIRED || body === undefined) {
    return false;
  }
  let payload: unknown = body;
  const asText = refusalBodyTextSchema.safeParse(body);
  if (asText.success) {
    try {
      payload = JSON.parse(asText.data);
    } catch {
      return false;
    }
  }
  return gatewayCreditsRefusalSchema.safeParse(payload).success;
}
