import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { requireEnv } from '@kilocode/web-shared/lib/dotenvx';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import type { TurnstileJwtPayload } from '@/lib/auth/verify-turnstile-jwt';
import { signPurposeJwt } from '@/lib/auth/purpose-jwt-secret';
import {
  TURNSTILE_MINT_ACTIONS,
  TURNSTILE_VERIFICATION_TTL_SECONDS,
} from '@/lib/auth/turnstile-verification';
import { getTrustedSignupClientIp } from '@/lib/auth/trusted-signup-ip';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { setTurnstileCookie, useSecureTurnstileCookies } from '@/lib/auth/turnstile-cookie';
import * as z from 'zod';

const requestSchema = z.object({
  token: z.string().min(1).max(2048),
  action: z.enum(TURNSTILE_MINT_ACTIONS),
});
const verificationSchema = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true), hostname: z.string().min(1) }),
  z.object({ success: z.literal(false), 'error-codes': z.array(z.string()).optional() }),
]);

// Cloudflare's public always-pass test key reports example.com, even on loopback.
const LOCAL_TEST_SECRET = '1x0000000000000000000000000000000AA';

export async function POST(request: NextRequest) {
  if (!isSameOriginSubmission(request)) {
    return NextResponse.json({ error: 'INVALID_ORIGIN' }, { status: 403 });
  }

  const body = requestSchema.safeParse(await request.json().catch(() => undefined));
  if (!body.success) {
    return NextResponse.json({ error: 'Token is required' }, { status: 400 });
  }

  // The verification token binds the sign-in to the address the platform
  // observed, so the turnstile check and the token use one resolved value.
  const clientIP = getTrustedSignupClientIp(request.headers);
  if (!clientIP) {
    sentryLogger(
      'turnstile-auth',
      'warning'
    )('SECURITY: Unable to resolve the client address for Turnstile verification');
    return NextResponse.json({ error: 'Client address unavailable' }, { status: 500 });
  }

  const turnstileSecret = requireEnv(
    'TURNSTILE_SECRET_KEY',
    await readServerSecret('TURNSTILE_SECRET_KEY')
  );
  const verification: unknown = await fetch(
    'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        secret: turnstileSecret,
        response: body.data.token,
        remoteip: clientIP,
      }),
      signal: AbortSignal.timeout(10_000),
    }
  )
    .then(response => (response.ok ? response.json() : undefined))
    .catch(() => undefined);

  const result = verificationSchema.safeParse(verification);
  if (!result.success) {
    return NextResponse.json({ error: 'Turnstile verification unavailable' }, { status: 503 });
  }
  if (!result.data.success) {
    return NextResponse.json(
      { error: 'Invalid turnstile token', details: result.data['error-codes'] },
      { status: 400 }
    );
  }
  const appHostname = new URL(NEXTAUTH_URL).hostname;
  const localDummyHostname =
    result.data.hostname === 'example.com' &&
    turnstileSecret === LOCAL_TEST_SECRET &&
    ['localhost', '127.0.0.1', '[::1]'].includes(appHostname);
  if (result.data.hostname !== appHostname && !localDummyHostname) {
    return NextResponse.json({ error: 'Invalid turnstile token' }, { status: 400 });
  }
  const issuedAt = Math.floor(Date.now() / 1000);
  const jwtPayload: TurnstileJwtPayload = {
    guid: randomUUID(), // Unique identifier to prevent reuse, will be used as user id
    ip: clientIP,
    action: body.data.action,
    iat: issuedAt,
    exp: issuedAt + TURNSTILE_VERIFICATION_TTL_SECONDS,
  };

  const verificationJWT = await signPurposeJwt('turnstile-jwt', jwtPayload);

  const res = NextResponse.json({ success: true });
  setTurnstileCookie(
    res,
    verificationJWT,
    body.data.action,
    TURNSTILE_VERIFICATION_TTL_SECONDS,
    useSecureTurnstileCookies()
  );
  return res;
}
