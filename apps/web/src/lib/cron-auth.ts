import { timingSafeEqual } from 'crypto';
import {
  isSecretUnavailableError,
  readServerSecret,
  secretUnavailableResponse,
} from '@kilocode/web-shared/lib/server-secret';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { callerAddressOrNull } from '@/lib/auth/caller-address';
import {
  consumeDistinctFixedWindowRateLimit,
  type FixedWindowRateLimit,
} from '@/lib/fixed-window-rate-limit';

const GUESS_LIMIT = 10;
const GUESS_WINDOW_SECONDS = 60;

/**
 * The guess budget of one caller, or null when the platform named no address. A shared
 * bucket for unnamed callers would let one of them lock the scheduler out.
 */
function guessBudget(request: Request): FixedWindowRateLimit | null {
  const address = callerAddressOrNull(request.headers);
  if (address === null) return null;
  return {
    name: 'cron-auth-guess',
    subject: address,
    limit: GUESS_LIMIT,
    windowSeconds: GUESS_WINDOW_SECONDS,
  };
}

function cronRateLimitedResponse(): Response {
  return Response.json(
    { error: 'Too many failed attempts' },
    {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': String(GUESS_WINDOW_SECONDS),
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
 * Distinct bearers are counted per platform-observed address, atomically and before the comparison,
 * so parallel guesses share one budget. The scheduler repeats one bearer and uses one slot, however
 * many jobs start together. An address that spent its budget gets a 429 whatever bearer it presents,
 * so guesses cannot be confirmed. A limiter that cannot answer does not stop the scheduled jobs.
 */
export async function cronAuthorizationRefusal(request: Request): Promise<Response | null> {
  const authorization = request.headers.get('authorization');
  const budget = guessBudget(request);
  if (
    budget !== null &&
    (await consumeDistinctFixedWindowRateLimit(budget, authorization ?? '')) === 'limited'
  ) {
    return cronRateLimitedResponse();
  }
  const cronSecret = await readServerSecret('CRON_SECRET').catch((error: unknown) =>
    isSecretUnavailableError(error) ? null : ''
  );
  if (cronSecret === null) return secretUnavailableResponse();
  return isCronAuthorizationValid(authorization, cronSecret) ? null : cronUnauthorizedResponse();
}

/**
 * Warns about a refused cron authorization attempt. Only unauthorized responses are reported;
 * rate-limited and temporarily unavailable refusals stay silent.
 */
export function logCronAuthorizationRefusal(
  request: Request,
  refusal: Response,
  jobName?: string
): void {
  if (refusal.status !== 401) return;
  const authHeader = request.headers.get('authorization');
  const prefix = jobName
    ? `SECURITY: Invalid ${jobName} CRON authorization attempt: `
    : 'SECURITY: Invalid CRON job authorization attempt: ';
  sentryLogger(
    'cron',
    'warning'
  )(prefix + (authHeader ? 'Invalid authorization header' : 'Missing authorization header'));
}
