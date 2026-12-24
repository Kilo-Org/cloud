import { timingSafeEqual } from 'crypto';
import {
  isSecretUnavailableError,
  readServerSecret,
  secretUnavailableResponse,
} from '@kilocode/web-shared/lib/server-secret';
import { callerAddressOrNull } from '@/lib/auth/caller-address';
import {
  consumeFixedWindowRateLimit,
  peekFixedWindowRateLimit,
  type FixedWindowRateLimit,
} from '@/lib/fixed-window-rate-limit';

const FAILED_AUTH_LIMIT = 10;
const FAILED_AUTH_WINDOW_SECONDS = 60;

/**
 * The failed-attempt budget of one caller, or null when the platform named no address. A shared
 * bucket for unnamed callers would let one of them lock the scheduler out.
 */
function failedAuthBudget(request: Request): FixedWindowRateLimit | null {
  const address = callerAddressOrNull(request.headers);
  if (address === null) return null;
  return {
    name: 'cron-auth-failure',
    subject: address,
    limit: FAILED_AUTH_LIMIT,
    windowSeconds: FAILED_AUTH_WINDOW_SECONDS,
  };
}

function cronRateLimitedResponse(): Response {
  return Response.json(
    { error: 'Too many failed attempts' },
    {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': String(FAILED_AUTH_WINDOW_SECONDS),
      },
    }
  );
}

/**
 * RFC 9110 §15.5.2 requires a WWW-Authenticate challenge on every 401, and unauthorized
 * responses must never be cached.
 */
export function cronUnauthorizedResponse(): Response {
  return Response.json(
    { error: 'Unauthorized' },
    {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' },
    }
  );
}

export function isCronAuthorizationValid(authHeader: string | null, cronSecret: string): boolean {
  if (!authHeader || !cronSecret) return false;
  const provided = Buffer.from(authHeader);
  const expected = Buffer.from(`Bearer ${cronSecret}`);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/**
 * The refusal for a cron request, or null when it carries the exact `CRON_SECRET` bearer. A secret
 * the server could not read answers a retryable 503: the scheduler is not at fault, so it is never
 * reported as an unauthorized call. Any other read failure refuses as unauthorized.
 *
 * Only failed attempts are counted, per platform-observed address. An address that spent its budget
 * gets a 429 before the secret is read, whatever bearer it presents, so guesses cannot be confirmed.
 * A limiter that cannot answer does not stop the scheduled jobs.
 */
export async function cronAuthorizationRefusal(request: Request): Promise<Response | null> {
  const budget = failedAuthBudget(request);
  if (budget !== null && (await peekFixedWindowRateLimit(budget)) === 'limited') {
    return cronRateLimitedResponse();
  }
  const cronSecret = await readServerSecret('CRON_SECRET').catch((error: unknown) =>
    isSecretUnavailableError(error) ? null : ''
  );
  if (cronSecret === null) return secretUnavailableResponse();
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    if (budget !== null) await consumeFixedWindowRateLimit(budget);
    return cronUnauthorizedResponse();
  }
  return null;
}
