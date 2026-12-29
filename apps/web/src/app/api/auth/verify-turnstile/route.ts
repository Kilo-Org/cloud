import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { requireEnv } from '@kilocode/web-shared/lib/dotenvx';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import type { TurnstileJwtPayload } from '@/lib/auth/verify-turnstile-jwt';
import { signPurposeJwt } from '@/lib/auth/purpose-jwt-secret';
import * as turnstile from '@/lib/auth/turnstile-verification';
import { getTrustedSignupClientIp } from '@/lib/auth/trusted-signup-ip';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';
import { consumeFixedWindowRateLimit } from '@/lib/fixed-window-rate-limit';
import * as z from 'zod';

const ROUTE = '/api/auth/verify-turnstile';
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

type SiteverifyErrorOperation = 'siteverify_fetch' | 'siteverify_parse_json';

function sanitizedErrorName(error: unknown): string {
  // DOMException can come from another realm (for example AbortSignal.timeout in tests).
  const isDomException =
    typeof error === 'object' &&
    error !== null &&
    Object.prototype.toString.call(error) === '[object DOMException]';
  if (!(error instanceof Error) && !isDomException) return 'NonError';
  const name = (error as { name: unknown }).name;
  return typeof name === 'string' && ERROR_NAME_PATTERN.test(name) ? name : 'Error';
}

/** One structured line per failed Siteverify HTTP response: bounded route, operation and status. */
function reportSiteverifyHttpError(status: number): void {
  console.error(
    JSON.stringify({
      event: 'turnstile.siteverify.error',
      route: ROUTE,
      operation: 'siteverify_http',
      status,
    })
  );
  captureMessage('turnstile.siteverify.http_error', {
    level: 'error',
    tags: { route: ROUTE, operation: 'siteverify_http', status },
  });
}

/** One structured line per Siteverify fetch/parse exception: bounded route, operation and name. */
function reportSiteverifyError(
  operation: SiteverifyErrorOperation,
  error: unknown,
  secrets: readonly string[]
): void {
  console.error(
    JSON.stringify({
      event: 'turnstile.siteverify.error',
      route: ROUTE,
      operation,
      errorName: sanitizedErrorName(error),
    })
  );
  captureException(sanitizeErrorForTelemetry(error, secrets), {
    tags: { route: ROUTE, operation },
  });
}

const requestSchema = z.object({ token: z.string().min(1).max(2048) });
const verificationSchema = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true), hostname: z.string().min(1) }),
  z.object({ success: z.literal(false), 'error-codes': z.array(z.string()).optional() }),
]);

// Cloudflare's public always-pass test key reports example.com, even on loopback.
const LOCAL_TEST_SECRET = '1x0000000000000000000000000000000AA';

/** Verifications one address may ask for in a minute; offices and carriers share addresses. */
const VERIFY_LIMIT = 60;
const VERIFY_WINDOW_SECONDS = 60;

export async function POST(request: NextRequest) {
  let payload: unknown;
  try {
    payload = await readBoundedJson(request, 8 * 1024);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
    }
    throw error;
  }
  const body = requestSchema.safeParse(payload);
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

  // Sign-in already needs Redis to spend the token this route mints, so a limiter that cannot
  // answer refuses here instead of opening an uncapped path to Siteverify.
  const limitRefusal = firewallRateLimitRefusal(
    await consumeFixedWindowRateLimit({
      name: 'turnstile-verify',
      subject: clientIP,
      limit: VERIFY_LIMIT,
      windowSeconds: VERIFY_WINDOW_SECONDS,
    }),
    { retryAfterSeconds: VERIFY_WINDOW_SECONDS }
  );
  if (limitRefusal) return limitRefusal;

  const turnstileSecret = requireEnv(
    'TURNSTILE_SECRET_KEY',
    await readServerSecret('TURNSTILE_SECRET_KEY')
  );
  let response: Response;
  try {
    response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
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
    });
  } catch (error) {
    reportSiteverifyError('siteverify_fetch', error, [turnstileSecret, body.data.token, clientIP]);
    return NextResponse.json({ error: 'Turnstile verification unavailable' }, { status: 503 });
  }
  if (!response.ok) {
    reportSiteverifyHttpError(response.status);
    return NextResponse.json({ error: 'Turnstile verification unavailable' }, { status: 503 });
  }
  let verification: unknown;
  try {
    verification = await response.json();
  } catch (error) {
    reportSiteverifyError('siteverify_parse_json', error, [
      turnstileSecret,
      body.data.token,
      clientIP,
    ]);
    return NextResponse.json({ error: 'Turnstile verification unavailable' }, { status: 503 });
  }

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
    iat: issuedAt,
    exp: issuedAt + turnstile.TURNSTILE_VERIFICATION_TTL_SECONDS,
  };

  const verificationJWT = await signPurposeJwt('turnstile-jwt', jwtPayload);

  const res = NextResponse.json({ success: true });
  const useSecureCookies = NEXTAUTH_URL?.startsWith('https://') ?? false;
  res.cookies.set(turnstile.TURNSTILE_VERIFICATION_COOKIE_NAME, verificationJWT, {
    httpOnly: true,
    sameSite: useSecureCookies ? 'none' : 'lax',
    secure: useSecureCookies,
    path: '/',
    maxAge: turnstile.TURNSTILE_VERIFICATION_TTL_SECONDS,
  });
  return res;
}
