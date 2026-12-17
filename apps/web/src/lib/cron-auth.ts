import { timingSafeEqual } from 'crypto';
import {
  isSecretUnavailableError,
  readServerSecret,
  secretUnavailableResponse,
} from '@kilocode/web-shared/lib/server-secret';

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
    return Response.json(
      { error: 'Unauthorized' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  return null;
}
