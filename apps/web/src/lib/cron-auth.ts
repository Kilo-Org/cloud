import { timingSafeEqual } from 'crypto';
import {
  isSecretUnavailableError,
  readServerSecret,
  secretUnavailableResponse,
} from '@kilocode/web-shared/lib/server-secret';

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
 */
export async function cronAuthorizationRefusal(request: Request): Promise<Response | null> {
  const cronSecret = await readServerSecret('CRON_SECRET').catch((error: unknown) =>
    isSecretUnavailableError(error) ? null : ''
  );
  if (cronSecret === null) return secretUnavailableResponse();
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return cronUnauthorizedResponse();
  }
  return null;
}
