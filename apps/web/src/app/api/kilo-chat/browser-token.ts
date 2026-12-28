import 'server-only';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  resourceTokenRefusal,
  withResourceTokenRetryAfter,
} from '@/lib/auth/browser-resource-token-response';
import {
  issueKiloChatEventServiceToken,
  issueKiloChatToken,
  type KiloChatTokenIssuance,
} from '@/lib/kilo-chat/token';

type RefusalReason =
  | 'bearer_not_supported'
  | 'unauthenticated'
  | 'auth_refused'
  | Extract<KiloChatTokenIssuance, { kind: 'refused' }>['error'];

/** Only cookies can authorize these browser mints. Never log the auth response or request. */
export async function browserTokenResponse(request: Request, service: 'chat' | 'event') {
  function logRefusal(reason: RefusalReason, status: number) {
    console.warn(JSON.stringify({ event: 'kilo_chat.token_refused', service, status, reason }));
  }

  if (request.headers.has('authorization')) {
    logRefusal('bearer_not_supported', 403);
    return resourceTokenRefusal('bearer_not_supported', 403);
  }
  const auth = await getUserFromAuth({ adminOnly: false, requestHeaders: request.headers });
  if (auth.authFailedResponse) {
    const { status } = auth.authFailedResponse;
    logRefusal(status === 401 ? 'unauthenticated' : 'auth_refused', status);
    return withResourceTokenRetryAfter(auth.authFailedResponse);
  }
  if (!auth.user) {
    logRefusal('unauthenticated', 401);
    return resourceTokenRefusal('unauthenticated', 401);
  }

  const issue = service === 'chat' ? issueKiloChatToken : issueKiloChatEventServiceToken;
  const issuance = await issue(auth);
  if (issuance.kind === 'refused') {
    logRefusal(issuance.error, issuance.status);
    return resourceTokenRefusal(issuance.error, issuance.status, issuance.retryAfterSeconds);
  }
  return NextResponse.json(issuance.response, { headers: { 'Cache-Control': 'no-store' } });
}
