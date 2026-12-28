import 'server-only';
import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { encode } from 'next-auth/jwt';
import type { User } from '@kilocode/db/schema';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { browserSessionResponse } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  publishBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';
import { scheduleNewSignInCheck } from '@/lib/auth/new-sign-in-check';
import { readWebSignInDeviceCookie } from '@/lib/auth/web-sign-in-device';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { createAfterSignInAttributionProofCookie } from '@/lib/auth/after-sign-in-attribution-proof';

const MAX_LEGACY_SESSION_SECONDS = 30 * 24 * 60 * 60;

export async function publishLegacyBrowserSignIn(
  request: NextRequest,
  authority: BrowserAuthority,
  receipt: string,
  account: {
    user: User;
    method: string;
    isNewUser: boolean;
    ssoSourceOrganizationId?: string;
    returnPath?: string;
  },
  secure: boolean
): Promise<Response> {
  const now = Math.floor(Date.now() / 1000);
  const generation = randomUUID();
  const { user, method, isNewUser, ssoSourceOrganizationId } = account;
  const token = await encode({
    secret: await readNextAuthSecret(),
    maxAge: MAX_LEGACY_SESSION_SECONDS,
    token: {
      isNewUser,
      webBridgeGeneration: generation,
      webSessionId: randomUUID(),
      webBridgePepperBinding: browserSessionPepperBinding(user.web_session_pepper ?? null),
      authProvider: method,
      authenticatedAt: now,
      ssoSourceOrganizationId,
    },
  });
  const setCookies = await publishBrowserAuthority(
    authority,
    receipt,
    {
      generation,
      family: 'nextauth',
      userId: user.id,
      credential: token,
      expiresAt: new Date((now + MAX_LEGACY_SESSION_SECONDS) * 1000).toISOString(),
    },
    secure,
    request.headers.get('cookie')
  );
  if (setCookies === null)
    return browserSessionResponse({ status: 503, json: { error: 'browser_session_unavailable' } });

  await recordAuthEvent(authAuditRequestFromHeaders(request.headers, request.nextUrl.pathname), {
    action: 'auth.sign_in',
    outcome: 'success',
    method,
    userId: user.id,
    email: user.google_user_email,
  }).catch(() => warnExceptInTest('Could not schedule the Web bridge sign-in audit'));
  if (method !== 'fake-login') {
    const deviceSecret =
      readWebSignInDeviceCookie(request) ?? `web-authority:${authority.binding_hash}`;
    await scheduleNewSignInCheck({
      user,
      method,
      device: { kind: 'browser_cookie', secret: deviceSecret },
      headers: request.headers,
    }).catch(() => warnExceptInTest('Could not schedule the Web bridge sign-in posture check'));
  }
  const attributionProofCookie =
    account.returnPath !== undefined && !isBlockedAccount(user)
      ? await createAfterSignInAttributionProofCookie({
          userId: user.id,
          destination: account.returnPath,
          secure,
        }).catch(() => null)
      : null;
  return browserSessionResponse({
    status: 200,
    json: {
      outcome: 'browser_session_signed_in',
      location: account.returnPath,
      ...(method === 'openai' ? { offerChatGptConnection: true } : {}),
    },
    setCookies:
      attributionProofCookie === null ? setCookies : [...setCookies, attributionProofCookie],
  });
}
