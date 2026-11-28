import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { timingSafeEqual } from 'crypto';

export function isCronAuthorizationValid(authHeader: string | null, cronSecret: string): boolean {
  if (!authHeader || !cronSecret) return false;
  const provided = Buffer.from(authHeader);
  const expected = Buffer.from(`Bearer ${cronSecret}`);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/**
 * `CRON_SECRET` for this request, for a route that refuses to serve without one: an unset secret
 * throws (a 500), as the module-load check it replaces did.
 */
export async function readConfiguredCronSecret(): Promise<string> {
  const cronSecret = await readServerSecret('CRON_SECRET');
  if (!cronSecret) throw new Error('CRON_SECRET is not configured');
  return cronSecret;
}
