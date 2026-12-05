import type { KiloNotification } from '@/lib/notifications';
import { generateUserNotifications, reauthenticateNotification } from '@/lib/notifications';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { isLegacyKiloExtensionNotificationsUserAgent } from '@kilocode/web-shared/lib/userAgent';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { type NextRequest, NextResponse } from 'next/server';

export async function GET(
  request: NextRequest
): Promise<NextResponse<{ error: string } | { notifications: KiloNotification[] }>> {
  const auth = await getUserFromAuth({
    adminOnly: false,
    uts: { scope: KILO_API_UTS_SCOPES.notificationsRead },
  });
  const { user, authFailedResponse, credentialsRejected, utsRefusal } = auth;

  if (authFailedResponse) {
    // Trusted shared code marks a genuinely anonymous, UTS-ready 401 so the client learns where
    // to get a token, and a selected UTS browser session's final refusal (`utsBrowserRefusal`:
    // its 503 with `Retry-After`, its rejected-cookie 401). Both go out unchanged, never as the
    // re-sign-in notice.
    if (auth.utsDiscoveryChallenge === true || auth.utsBrowserRefusal === true) {
      return authFailedResponse;
    }
    // The bearer gate's answers (`utsRefusal`), a verified token's missing account included, go
    // out unchanged with their challenge; the re-sign-in notice is for every other 401.
    if (authFailedResponse.status === 401 && !utsRefusal) {
      console.warn('[notifications] returning reauthenticate notification after auth failure', {
        credentialsRejected: credentialsRejected ?? false,
        userAgent: request.headers.get('user-agent'),
      });
      return NextResponse.json({ notifications: [reauthenticateNotification()] });
    }
    return authFailedResponse;
  }

  // The legacy extension calls this endpoint with axios (User-Agent: axios/<version>),
  // while the current extension/CLI use the shared Kilo gateway headers. Detecting the
  // axios User-Agent lets us target the legacy-extension end-of-life notice precisely.
  const isLegacyExtension = isLegacyKiloExtensionNotificationsUserAgent(
    request.headers.get('user-agent')
  );

  const notifications = await generateUserNotifications(user, {
    isLegacyExtension,
    organizationId: request.headers.get(ORGANIZATION_ID_HEADER),
  });

  return NextResponse.json({ notifications });
}
