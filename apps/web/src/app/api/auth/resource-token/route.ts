import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { PERSONAL_RESOURCE_SCOPES, isPersonalResourceScope } from '@/lib/auth/resource-delegation';
import { mintFromRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  readResourceTokenScope,
  resourceTokenAuthFailure,
  resourceTokenMintRefusal,
  resourceTokenRefusal as refusal,
  unsupportedResourceScope,
} from '@/lib/auth/browser-resource-token-response';

/**
 * Mint one exact personal UTS scope from the caller's live browser session. The legacy delegated
 * HS256 mint is retired; a refusal never falls back to it.
 */
export async function POST(request: NextRequest) {
  const admission = await readResourceTokenScope(request, PERSONAL_RESOURCE_SCOPES);
  if (!admission.ok) return admission.response;
  return issueUtsPersonalResourceToken(request, admission.scope);
}

/** One exact personal scope, never an organization claim, never a fallback. */
async function issueUtsPersonalResourceToken(request: NextRequest, scope: string) {
  // Pages has its own exchange; the retired resource name must not reach a legacy mint here.
  if (scope === 'pages' || scope === 'pages-dev') {
    return NextResponse.json(
      { error: 'Pages tokens are issued by /api/pages-auth/exchange' },
      { status: 403 }
    );
  }
  if (scope === 'attribution') {
    return NextResponse.json(
      { error: 'Attribution requires an organization resource token' },
      { status: 403 }
    );
  }
  if (!isPersonalResourceScope(scope)) return unsupportedResourceScope(PERSONAL_RESOURCE_SCOPES);

  const { user, authFailedResponse, organizationId, webSessionId, utsBrowserSession } =
    await getUserFromAuth({
      adminOnly: false,
    });
  if (authFailedResponse) return resourceTokenAuthFailure(authFailedResponse);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (organizationId) {
    return NextResponse.json(
      { error: 'Organization credentials are not supported' },
      { status: 403 }
    );
  }
  if (webSessionId === undefined) return refusal('uts_session_stale', 401);

  const minted = await mintFromRequestSession({
    session: utsBrowserSession,
    userId: user.id,
    webSessionId,
    target: { scope },
    requireSessionDeadline: true,
  });
  if (minted.kind !== 'issued') return resourceTokenMintRefusal(minted, 400);

  return NextResponse.json(
    { token: minted.token, expiresAt: minted.expiresAt, scope },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
