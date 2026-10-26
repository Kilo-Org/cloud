import 'server-only';
import { headers } from 'next/headers';
import { NextResponse } from 'next/server';
import { issueKiloChatEventServiceToken } from '@/lib/kilo-chat/token';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

/**
 * POST /api/kilo-chat/event-token
 *
 * With `KILO_CHAT_EVENT_TOKEN_ISSUER=uts`, mints a subscription-only credential from
 * the live browser session. Otherwise, the server keeps issuing the legacy credential.
 */
export async function POST() {
  const auth = await getUserFromAuth({ adminOnly: false });
  if (auth.authFailedResponse) return auth.authFailedResponse;
  if (!auth.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const issuance = await issueKiloChatEventServiceToken({
    user: auth.user,
    deviceSessionId: auth.deviceSessionId,
    browserSessionFamily: auth.browserSessionFamily,
    webSessionId: auth.webSessionId,
    webSessionPepper: auth.webSessionPepper,
    cookieHeader: (await headers()).get('cookie'),
  });
  if (issuance.kind === 'refused') {
    return NextResponse.json(
      { error: issuance.error },
      {
        status: issuance.status,
        ...(issuance.retryAfterSeconds === null
          ? {}
          : { headers: { 'Retry-After': String(issuance.retryAfterSeconds) } }),
      }
    );
  }
  return NextResponse.json(issuance.response);
}
