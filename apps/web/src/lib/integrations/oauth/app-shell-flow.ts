import 'server-only';
import crypto from 'node:crypto';
import type { NextRequest, NextResponse } from 'next/server';
import { IS_DEVELOPMENT } from '@kilocode/web-shared/lib/constants';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';
import { parseAppShellSession, type AppShellSession } from '@/lib/app-shell/session';

/**
 * Binds one app-shell OAuth attempt to the browser that started it.
 *
 * The callback runs under `/api/integrations`, where the shell session cookie
 * is absent, and it must not trust a bare `state` URL — a leaked callback URL
 * would then complete the connect as that user. This cookie is minted by the
 * shell's own connect route and scoped to `/api/integrations`, so only this
 * cookie plus the signed state identify an app-shell caller.
 */
export const APP_SHELL_FLOW_COOKIE = 'kilo_app_shell_flow';

/** `Path` covers the provider routines and nothing else. */
export const APP_SHELL_FLOW_COOKIE_PATH = '/api/integrations';

/** Provider round trips are capped by the 10-minute OAuth state; allow a margin. */
const APP_SHELL_FLOW_TTL_SECONDS = 15 * 60;

/**
 * Marks a signed token as an app-shell OAuth flow. Every signed token in this
 * app shares one key, so the marker keeps a flow cookie and a shell session
 * cookie from standing in for each other.
 */
const APP_SHELL_FLOW_PURPOSE = 'app-shell-flow';

function stateFingerprint(state: string): string {
  return crypto.createHash('sha256').update(state).digest('hex');
}

/**
 * The flow carries the shell session that started it, pepper binding included,
 * so a session revocation during the provider round trip also ends the flow.
 */
export async function createAppShellFlowToken(input: {
  session: AppShellSession;
  state: string;
}): Promise<string> {
  const { utsSessionId, ...binding } = input.session;
  return await createSignedToken({
    purpose: APP_SHELL_FLOW_PURPOSE,
    ...binding,
    ...(utsSessionId === null ? {} : { utsSessionId }),
    stateHash: stateFingerprint(input.state),
  });
}

function appShellFlowCookieOptions(): {
  path: string;
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
  maxAge: number;
} {
  return {
    path: APP_SHELL_FLOW_COOKIE_PATH,
    httpOnly: true,
    sameSite: 'lax',
    secure: !IS_DEVELOPMENT,
    maxAge: APP_SHELL_FLOW_TTL_SECONDS,
  };
}

/** Mints the flow token for a start attempt and attaches it to the response. */
export async function attachAppShellFlowCookie(
  response: NextResponse,
  input: { session: AppShellSession; state: string }
): Promise<void> {
  const token = await createAppShellFlowToken(input);
  response.cookies.set(APP_SHELL_FLOW_COOKIE, token, appShellFlowCookieOptions());
}

/**
 * The shell session the flow cookie binds to this exact state, or null when the
 * cookie is missing, forged, expired, not a flow token, or minted for another
 * attempt.
 */
export async function verifyAppShellFlowToken(
  request: NextRequest,
  state: string
): Promise<AppShellSession | null> {
  const token = request.cookies.get(APP_SHELL_FLOW_COOKIE)?.value ?? null;
  return await verifySignedToken(token, {
    ttlSeconds: APP_SHELL_FLOW_TTL_SECONDS,
    parse: payload => {
      if (payload.purpose !== APP_SHELL_FLOW_PURPOSE) return null;
      if (payload.stateHash !== stateFingerprint(state)) return null;
      return parseAppShellSession(payload);
    },
  });
}
