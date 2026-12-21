import { NextResponse } from 'next/server';
import { cookies, headers } from 'next/headers';
import type { UUID } from 'node:crypto';
import { z } from 'zod';
import { verifyPurposeJwt } from '@/lib/auth/purpose-jwt-secret';
import { getTrustedSignupClientIp } from '@/lib/auth/trusted-signup-ip';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { TURNSTILE_VERIFICATION_COOKIE_NAME } from '@/lib/auth/turnstile-verification';

const turnstileJwtPayloadSchema = z.object({
  /**
   * SECURITY: this guid MUST be generated server side!
   * It's used to ensure idempotency, but also to determine the user id.
   */
  guid: z.custom<UUID>(value => z.uuid().safeParse(value).success),
  ip: z.string(),
  iat: z.number(),
  exp: z.number(),
});

export type TurnstileJwtPayload = z.infer<typeof turnstileJwtPayloadSchema>;

export type TurnstileJwtVerification =
  | { ok: true; payload: TurnstileJwtPayload }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'invalid'; error: unknown }
  | { ok: false; reason: 'ip_mismatch'; tokenIp: string; clientIp: string | undefined };

/** Verifies a Turnstile JWT value: signature, payload shape, and bound trusted client address. */
export async function verifyTurnstileJwtValue(
  value: string | undefined,
  requestHeaders: Headers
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
  return { ok: true, payload: payload.data };
}

/**
 * Verify Turnstile JWT cookie and validate IP address.
 * @param context - Context string for logging (e.g., 'check-domain', 'sso-organizations')
 * @returns Verified token payload on success, or NextResponse with error on failure
 */
export async function verifyTurnstileJWT(
  context: string
): Promise<
  { success: true; token: TurnstileJwtPayload } | { success: false; response: NextResponse }
> {
  const warnInSentry = sentryLogger(context, 'warning');
  const verification = await verifyTurnstileJwtValue(
    (await cookies()).get(TURNSTILE_VERIFICATION_COOKIE_NAME)?.value,
    await headers()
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
  }
}
