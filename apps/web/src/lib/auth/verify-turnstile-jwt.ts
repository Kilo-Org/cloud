import { NextResponse } from 'next/server';
import { cookies, headers } from 'next/headers';
import type { UUID } from 'node:crypto';
import { z } from 'zod';
import { verifyPurposeJwt } from '@/lib/auth/purpose-jwt-secret';
import { getTrustedSignupClientIp } from '@/lib/auth/trusted-signup-ip';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { turnstileJwtConsumptionRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { TURNSTILE_VERIFICATION_COOKIE_NAME } from '@/lib/auth/turnstile-verification';

const turnstileJwtPayloadSchema = z.object({
  /**
   * SECURITY: this guid MUST be generated server side!
   * It's used to ensure idempotency, but also to determine the user id.
   */
  guid: z.custom<UUID>(value => z.uuid().safeParse(value).success),
  ip: z.string(),
  iat: z.number().int().nonnegative(),
  exp: z.number(),
});

export type TurnstileJwtPayload = z.infer<typeof turnstileJwtPayloadSchema>;

export type TurnstileJwtScope = 'discovery' | 'auth';

export type TurnstileJwtVerification =
  | { ok: true; payload: TurnstileJwtPayload }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'invalid'; error: unknown }
  | { ok: false; reason: 'ip_mismatch'; tokenIp: string; clientIp: string | undefined }
  | { ok: false; reason: 'replayed' }
  | { ok: false; reason: 'unavailable'; error: unknown };

type TurnstileConsumption =
  | { ok: true }
  | { ok: false; reason: 'replayed' }
  | { ok: false; reason: 'unavailable'; error: unknown };

/**
 * Atomically record consumption of one verified `turnstile_jwt` guid for its remaining lifetime.
 * `discovery` is single-use; `auth` is single-use and also marks `discovery` spent, while still
 * allowing the normal discovery-then-auth sequence.
 */
async function consumeTurnstileJwt(
  payload: TurnstileJwtPayload,
  scope: TurnstileJwtScope
): Promise<TurnstileConsumption> {
  const ttlSeconds = Math.max(1, payload.exp - Math.floor(Date.now() / 1000));
  try {
    const redis = await getRedisClient();
    const discoveryKey = turnstileJwtConsumptionRedisKey(payload.guid, 'discovery');
    if (scope === 'discovery') {
      const result = await redis.set(discoveryKey, '1', { nx: true, ex: ttlSeconds });
      if (result === 'OK') return { ok: true };
      if (result === null) return { ok: false, reason: 'replayed' };
      return {
        ok: false,
        reason: 'unavailable',
        error: new Error(`Unexpected Redis SET response: ${String(result)}`),
      };
    }

    const authKey = turnstileJwtConsumptionRedisKey(payload.guid, 'auth');
    const multi = redis.multi();
    multi.set(authKey, '1', { nx: true, ex: ttlSeconds });
    multi.set(discoveryKey, '1', { ex: ttlSeconds });
    const results = (await multi.exec<Array<string | null>>()) ?? [];
    const authResult = results[0];
    if (authResult === 'OK') return { ok: true };
    if (authResult === null) return { ok: false, reason: 'replayed' };
    return {
      ok: false,
      reason: 'unavailable',
      error: new Error(`Unexpected Redis SET response: ${String(authResult)}`),
    };
  } catch (error) {
    return { ok: false, reason: 'unavailable', error };
  }
}

/** Verifies a Turnstile JWT: signature, claims shape, bound address, and single-use consumption. */
export async function verifyTurnstileJwtValue(
  value: string | undefined,
  requestHeaders: Headers,
  scope: TurnstileJwtScope = 'auth'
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
  const clientIp = getTrustedSignupClientIp(requestHeaders);
  if (!clientIp || payload.data.ip !== clientIp) {
    return { ok: false, reason: 'ip_mismatch', tokenIp: payload.data.ip, clientIp };
  }
  const consumption = await consumeTurnstileJwt(payload.data, scope);
  if (!consumption.ok) return consumption;
  return { ok: true, payload: payload.data };
}

/**
 * Verify Turnstile JWT cookie and validate IP address.
 * @param context - Context string for logging (e.g., 'check-domain', 'sso-organizations')
 * @returns Verified token claims on success, or NextResponse with error on failure
 */
export async function verifyTurnstileJWT(
  context: string,
  scope: TurnstileJwtScope = 'auth'
): Promise<
  { success: true; token: TurnstileJwtPayload } | { success: false; response: NextResponse }
> {
  const warnInSentry = sentryLogger(context, 'warning');
  const cookieStore = await cookies();
  const verification = await verifyTurnstileJwtValue(
    cookieStore.get(TURNSTILE_VERIFICATION_COOKIE_NAME)?.value,
    await headers(),
    scope
  );
  if (verification.ok) {
    if (scope === 'auth') {
      cookieStore.delete?.(TURNSTILE_VERIFICATION_COOKIE_NAME);
    }
    return { success: true, token: verification.payload };
  }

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
      warnInSentry('SECURITY: IP mismatch', {
        scope,
        outcome: verification.clientIp ? 'address_mismatch' : 'address_unresolved',
      });
      return {
        success: false,
        response: NextResponse.json({ error: 'Security verification failed' }, { status: 401 }),
      };
    case 'replayed':
      warnInSentry('SECURITY: Replayed Turnstile verification token');
      return {
        success: false,
        response: NextResponse.json(
          { error: 'Security verification already used' },
          { status: 401 }
        ),
      };
    case 'unavailable':
      warnInSentry(
        'SECURITY: Turnstile verification unavailable: ' +
          (verification.error instanceof Error
            ? verification.error.message
            : String(verification.error))
      );
      return {
        success: false,
        response: NextResponse.json(
          { error: 'Security verification unavailable' },
          { status: 503 }
        ),
      };
  }
}
