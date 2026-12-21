import { randomUUID } from 'node:crypto';
import type { NextResponse } from 'next/server';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { signPurposeJwt } from '@/lib/auth/purpose-jwt-secret';
import type { TurnstileJwtPayload } from '@/lib/auth/verify-turnstile-jwt';
import type { TurnstileAction } from '@/lib/auth/turnstile-verification';

export function useSecureTurnstileCookies(): boolean {
  return NEXTAUTH_URL?.startsWith('https://') ?? false;
}

/**
 * OAuth-capable cookies are `SameSite=None` on HTTPS so Apple's `form_post`
 * callback can return the cookie. Discovery and magic-link cookies stay `Lax`.
 */
export function turnstileCookieSameSite(action: TurnstileAction, secure: boolean): 'lax' | 'none' {
  return secure && (action === 'oauth' || action === 'post-discovery') ? 'none' : 'lax';
}

export function setTurnstileCookie(
  response: NextResponse,
  token: string,
  action: TurnstileAction,
  maxAge: number,
  secure: boolean
): void {
  response.cookies.set('turnstile_jwt', token, {
    httpOnly: true,
    sameSite: turnstileCookieSameSite(action, secure),
    secure,
    path: '/',
    maxAge,
  });
}

export function clearTurnstileCookie(response: NextResponse, secure: boolean): void {
  response.cookies.set('turnstile_jwt', '', {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: 0,
  });
}

/**
 * Replaces a consumed `turnstile_jwt` with a fresh single-use token for the
 * next auth step, keeping the original expiration so rotation never extends
 * the verification lifetime.
 */
export async function rotateTurnstileJwtCookie(
  response: NextResponse,
  original: TurnstileJwtPayload,
  nextAction: TurnstileAction,
  secure: boolean
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const maxAge = original.exp - now;
  if (maxAge <= 0) {
    clearTurnstileCookie(response, secure);
    return;
  }
  const token = await signPurposeJwt('turnstile-jwt', {
    guid: randomUUID(),
    ip: original.ip,
    action: nextAction,
    iat: original.iat,
    exp: original.exp,
  } satisfies TurnstileJwtPayload);
  setTurnstileCookie(response, token, nextAction, maxAge, secure);
}
