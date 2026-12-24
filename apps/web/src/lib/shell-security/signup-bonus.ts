import 'server-only';

import { captureException } from '@sentry/nextjs';
import { and, eq, isNull, lt } from 'drizzle-orm';
import { device_auth_requests, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { handleSignupPromotion } from '@/lib/stytch';
import type { SourceMethod, SourcePlatform } from './schemas';

/**
 * Grants the OpenClaw signup bonus on the plugin's authenticated call. The
 * account must have passed signup validation, and must have approved a pairing
 * that was started before the account existed and that the device then redeemed.
 *
 * The plugin holds no secret of its own, so this shows a completed pairing, not
 * a genuine plugin. Signup validation and the once-per-account grant remain the
 * limit on repeated signups.
 *
 * A failure is reported and never fails the scan.
 */
export async function grantOpenclawSignupBonus(
  user: User,
  source: { platform: SourcePlatform; method: SourceMethod }
): Promise<void> {
  if (source.platform !== 'openclaw' || source.method !== 'plugin') return;
  if (user.has_validation_stytch !== true) return;

  let pairing: { id: string } | undefined;
  try {
    [pairing] = await db
      .select({ id: device_auth_requests.id })
      .from(device_auth_requests)
      .where(
        and(
          eq(device_auth_requests.kilo_user_id, user.id),
          eq(device_auth_requests.status, 'consumed'),
          // The plugin names no OAuth client; a pairing that names one is another product's.
          isNull(device_auth_requests.requesting_client_id),
          lt(device_auth_requests.created_at, user.created_at)
        )
      )
      .limit(1);
  } catch {
    // The database error carries the account id in its parameters.
    captureException(new Error('OpenClaw signup bonus pairing read failed'), {
      tags: { source: 'openclaw_signup_bonus' },
    });
    return;
  }

  if (pairing) await handleSignupPromotion(user, true, { kind: 'openclaw-security-advisor' });
}
