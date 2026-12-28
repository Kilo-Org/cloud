import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { PERSONAL_RESOURCE_SCOPES, isPersonalResourceScope } from '@/lib/auth/resource-delegation';
import { mintFromRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import {
  isSameOriginRequest,
  resourceTokenRefusal as refusal,
  withResourceTokenRetryAfter,
} from '@/lib/auth/browser-resource-token-response';

const UtsPersonalResourceTokenBodySchema = z.strictObject({
  scope: z.string().min(1).max(128),
});

/**
 * Mint one exact personal UTS scope from the caller's live browser session. The legacy delegated
 * HS256 mint is retired; a refusal never falls back to it.
 */
export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await readBoundedJson(request, 1024);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
    }
    throw error;
  }
  return issueUtsPersonalResourceToken(request, body);
}

/** One exact personal scope, never an organization claim, never a fallback. */
async function issueUtsPersonalResourceToken(request: NextRequest, body: unknown) {
  const parsed = UtsPersonalResourceTokenBodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'scope_required', scopes: PERSONAL_RESOURCE_SCOPES },
      { status: 400 }
    );
  }
  const scope = parsed.data.scope;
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
  if (!isPersonalResourceScope(scope)) {
    return NextResponse.json(
      { error: 'unsupported_scope', scopes: PERSONAL_RESOURCE_SCOPES },
      { status: 400 }
    );
  }
  if (request.headers.has('authorization')) {
    return NextResponse.json({ error: 'bearer_not_supported' }, { status: 403 });
  }
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: 'Invalid request origin' }, { status: 403 });
  }

  const { user, authFailedResponse, organizationId, webSessionId, utsBrowserSession } =
    await getUserFromAuth({
      adminOnly: false,
    });
  if (authFailedResponse) {
    if (authFailedResponse.status === 401) return refusal('uts_session_stale', 401);
    return withResourceTokenRetryAfter(authFailedResponse);
  }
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
  if (minted.kind === 'invalid_session') return refusal('uts_session_stale', 401);
  if (minted.kind === 'retryable') {
    return refusal('resource_token_unavailable', 503, minted.retryAfterSeconds);
  }
  if (minted.kind === 'refused') {
    if (minted.rejectedClaim === 'sid') return refusal('uts_session_stale', 401);
    if (minted.reason === 'unavailable') {
      return refusal('resource_token_unavailable', 503);
    }
    if (minted.reason === 'denied') {
      return refusal(minted.error ?? 'resource_token_denied', 403);
    }
    return refusal(minted.error ?? 'invalid_scope', 400);
  }

  return NextResponse.json(
    { token: minted.token, expiresAt: minted.expiresAt, scope },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
