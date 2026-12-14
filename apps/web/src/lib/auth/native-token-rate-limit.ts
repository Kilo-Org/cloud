import 'server-only';
import { createHmac } from 'node:crypto';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { callerAddressFromHeaders } from './caller-address';
import { checkFirewallRateLimit, type FirewallRateLimitResult } from './firewall-rate-limit';

/**
 * Vercel Firewall rate limits for the native credential endpoints. The rules
 * live in the project's firewall configuration. Both checks go through the
 * shared check, which reports a rule that is not configured or an answer the
 * firewall blocked through the once-per-rule-per-minute throttle.
 *
 * The address rule guards both native credential endpoints, sign-in at
 * `POST /api/auth/native/token` and exchange at `POST /api/auth/native/exchange`,
 * and each route counts it before its own admission gate and proceeds only on
 * `allowed`. The account rule runs once the account is known and likewise
 * proceeds only on `allowed`: a limited account is refused as rate limited and
 * a limiter that cannot answer is refused as retryable, so an unconfigured rule
 * never lets credential issuance run unbounded per account. Both rules use
 * source `native_token_rate_limit`.
 */
const ADDRESS_RATE_LIMIT_ID = 'native-token-address';
const USER_RATE_LIMIT_ID = 'native-token-user';

/** The account key counts on an opaque digest, never on the address or id itself. */
async function accountRateLimitKey(kiloUserId: string): Promise<string> {
  const digest = createHmac('sha256', await readNextAuthSecret())
    .update(kiloUserId)
    .digest('base64url');
  return `${USER_RATE_LIMIT_ID}:${digest}`;
}

/**
 * True when one client address is exchanging device credentials too fast.
 * Refuses unless the limiter confirmed the exchange may proceed.
 */
export async function isNativeTokenAddressRateLimited(request: Request): Promise<boolean> {
  const address = callerAddressFromHeaders(request.headers);
  const limit = await checkFirewallRateLimit(ADDRESS_RATE_LIMIT_ID, {
    source: 'native_token_rate_limit',
    request,
    rateLimitKey: `${ADDRESS_RATE_LIMIT_ID}:${address}`,
    blockedMessage: `Firewall rate limit '${ADDRESS_RATE_LIMIT_ID}' did not permit the exchange`,
  });
  return limit !== 'allowed';
}

/**
 * The per-account verdict itself, so a route can answer a limited account with
 * 429 and a limiter that cannot answer with a retryable 503 instead of
 * collapsing both into one refusal.
 */
export async function checkNativeTokenUserRateLimit(
  request: Request,
  kiloUserId: string
): Promise<FirewallRateLimitResult> {
  return checkFirewallRateLimit(USER_RATE_LIMIT_ID, {
    source: 'native_token_rate_limit',
    request,
    rateLimitKey: await accountRateLimitKey(kiloUserId),
  });
}

export async function isNativeTokenUserRateLimited(
  request: Request,
  kiloUserId: string
): Promise<boolean> {
  return (await checkNativeTokenUserRateLimit(request, kiloUserId)) !== 'allowed';
}
