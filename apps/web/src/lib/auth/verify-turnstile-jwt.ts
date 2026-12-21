import { NextResponse } from 'next/server';
import { cookies, headers } from 'next/headers';
import type { UUID } from 'node:crypto';
import { z } from 'zod';
import { verifyPurposeJwt } from '@/lib/auth/purpose-jwt-secret';
import { getTrustedSignupClientIp } from '@/lib/auth/trusted-signup-ip';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import {
  TURNSTILE_VERIFICATION_TTL_SECONDS,
  type TurnstileAction,
} from '@/lib/auth/turnstile-verification';

const turnstileJwtPayloadSchema = z.object({
  /**
   * SECURITY: this guid MUST be generated server side!
   * It's used to ensure idempotency, but also to determine the user id.
   */
  guid: z.custom<UUID>(value => z.uuid().safeParse(value).success),
  ip: z.string(),
  /**
   * Tokens minted before action binding carry no action claim and remain
   * accepted for any auth step until they expire.
   */
  action: z.enum(['sso-discovery', 'magic-link', 'oauth', 'post-discovery']).optional(),
  iat: z.number(),
  exp: z.number(),
});

export type TurnstileJwtPayload = z.infer<typeof turnstileJwtPayloadSchema>;

export type TurnstileJwtVerification =
  | { ok: true; payload: TurnstileJwtPayload }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'invalid'; error: unknown }
  | { ok: false; reason: 'ip_mismatch'; tokenIp: string; clientIp: string | undefined }
  | { ok: false; reason: 'action_mismatch' }
  | { ok: false; reason: 'replayed' }
  | { ok: false; reason: 'store_unavailable' };

/** Extra retention on the used-record beyond the token's own remaining lifetime. */
const USED_TOKEN_RETENTION_SKEW_SECONDS = 60;

function actionMatches(
  tokenAction: TurnstileAction | undefined,
  expectedAction: TurnstileAction
): boolean {
  if (tokenAction === undefined) return true;
  if (tokenAction === expectedAction) return true;
  return (
    tokenAction === 'post-discovery' &&
    (expectedAction === 'magic-link' || expectedAction === 'oauth')
  );
}

/**
 * Verifies a `turnstile_jwt` value: an HS256 signature under its purpose key
 * (`purpose-jwt-secret.ts`), the token shape, its lifetime, the action the
 * request requires, the trusted client address the token binds, and single-use
 * consumption of its guid in Redis. A token is accepted at most once.
 */
export async function verifyTurnstileJwtValue(
  value: string | undefined,
  requestHeaders: Headers,
  expectedAction: TurnstileAction
): Promise<TurnstileJwtVerification> {
  if (!value) return { ok: false, reason: 'missing' };
  let claim: unknown;
  try {
    claim = await verifyPurposeJwt('turnstile-jwt', value);
  } catch (error) {
    return { ok: false, reason: 'invalid', error };
  }
  const payload = turnstileJwtPayloadSchema.safeParse(claim);
  if (!payload.success) return { ok: false, reason: 'invalid', error: payload.error };
  if (payload.data.exp - payload.data.iat > TURNSTILE_VERIFICATION_TTL_SECONDS) {
    return {
      ok: false,
      reason: 'invalid',
      error: new Error('Turnstile JWT lifetime exceeds the verification window'),
    };
  }
  if (!actionMatches(payload.data.action, expectedAction)) {
    return { ok: false, reason: 'action_mismatch' };
  }
  const clientIp = getTrustedSignupClientIp(requestHeaders);
  if (!clientIp || payload.data.ip !== clientIp) {
    return { ok: false, reason: 'ip_mismatch', tokenIp: payload.data.ip, clientIp };
  }
  const remainingSeconds = payload.data.exp - Math.floor(Date.now() / 1000);
  if (remainingSeconds <= 0) {
    return { ok: false, reason: 'invalid', error: new Error('Turnstile JWT expired') };
  }
  try {
    const redis = await getRedisClient();
    const result = await redis.set(`auth:turnstile-jwt:used:${payload.data.guid}`, '1', {
      nx: true,
      ex: remainingSeconds + USED_TOKEN_RETENTION_SKEW_SECONDS,
    });
    if (result !== 'OK') return { ok: false, reason: 'replayed' };
  } catch {
    return { ok: false, reason: 'store_unavailable' };
  }
  return { ok: true, payload: payload.data };
}

/**
 * Verify Turnstile JWT cookie and validate IP address.
 * Returns the verified token payload or an error response.
 *
 * @param context - Context string for logging (e.g., 'check-domain', 'sso-organizations')
 * @returns Verified token payload on success, or NextResponse with error on failure
 */
export async function verifyTurnstileJWT(
  context: string,
  expectedAction: TurnstileAction
): Promise<
  { success: true; token: TurnstileJwtPayload } | { success: false; response: NextResponse }
> {
  const warnInSentry = sentryLogger(context, 'warning');
  const verification = await verifyTurnstileJwtValue(
    (await cookies()).get('turnstile_jwt')?.value,
    await headers(),
    expectedAction
  );
  if (verification.ok) return { success: true, token: verification.payload };

  switch (verification.reason) {
    case 'missing':
      warnInSentry('SECURITY: Missing Turnstile verification token');
      return {
        success: false,
        response: NextResponse.json({ error: 'Security verification required' }, { status: 401 }),
      };
    case 'invalid':
      warnInSentry(
        'SECURITY: Invalid Turnstile JWT: ' +
          (verification.error instanceof Error
            ? verification.error.message
            : String(verification.error))
      );
      return {
        success: false,
        response: NextResponse.json({ error: 'Invalid security verification' }, { status: 401 }),
      };
    case 'ip_mismatch':
      warnInSentry(
        `SECURITY: IP mismatch - JWT: ${verification.tokenIp}, Current: ${verification.clientIp ?? 'unresolved'}`
      );
      return {
        success: false,
        response: NextResponse.json({ error: 'Security verification failed' }, { status: 401 }),
      };
    case 'action_mismatch':
      warnInSentry('SECURITY: Turnstile JWT action does not match this request');
      return {
        success: false,
        response: NextResponse.json({ error: 'Invalid security verification' }, { status: 401 }),
      };
    case 'replayed':
      warnInSentry('SECURITY: Turnstile JWT replay refused');
      return {
        success: false,
        response: NextResponse.json(
          { error: 'Security verification already used' },
          { status: 401 }
        ),
      };
    case 'store_unavailable':
      warnInSentry('SECURITY: Turnstile replay store unavailable');
      return {
        success: false,
        response: NextResponse.json(
          { error: 'Security verification unavailable' },
          { status: 503 }
        ),
      };
  }
}
