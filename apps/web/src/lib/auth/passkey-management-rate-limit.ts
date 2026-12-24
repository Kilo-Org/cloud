import 'server-only';
import type { NextResponse } from 'next/server';
import { firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';
import { consumeFixedWindowRateLimit } from '@/lib/fixed-window-rate-limit';

const PASSKEY_MANAGEMENT_LIMIT = 20;
const PASSKEY_MANAGEMENT_WINDOW_SECONDS = 600;

/**
 * Counts one passkey-management device proof against its account, shared by every route that
 * verifies one. Call it before the proof is verified: a verification can spend the project-wide
 * Play Integrity budget, and the per-address cap there does not stop one account that rotates
 * addresses. A limiter that cannot answer refuses with a retryable 503.
 */
export async function passkeyManagementRateLimitRefusal(
  userId: string
): Promise<NextResponse | null> {
  return firewallRateLimitRefusal(
    await consumeFixedWindowRateLimit({
      name: 'passkey-management-proof',
      subject: userId,
      limit: PASSKEY_MANAGEMENT_LIMIT,
      windowSeconds: PASSKEY_MANAGEMENT_WINDOW_SECONDS,
    }),
    { retryAfterSeconds: PASSKEY_MANAGEMENT_WINDOW_SECONDS }
  );
}
