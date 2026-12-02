import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  PERSONAL_RESOURCE_SCOPES,
  createDelegatedResourceToken,
  isDelegableResource,
  isPersonalResourceScope,
  TypedResourceDelegationError,
} from '@/lib/auth/resource-delegation';
import { mintBrowserResourceToken } from '@/lib/auth/browser-resource-token';

function isSameOriginRequest(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  return origin !== null && origin === request.nextUrl.origin;
}

const UtsPersonalResourceTokenBodySchema = z.strictObject({
  scope: z.string().min(1).max(128),
});

const DEFAULT_RETRY_AFTER_SECONDS = 5;

function refusal(
  error: string,
  status: 400 | 401 | 403 | 503,
  retryAfterSeconds: number | null = null
) {
  return NextResponse.json(
    { error },
    {
      status,
      ...(status === 503
        ? { headers: { 'Retry-After': String(retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS) } }
        : {}),
    }
  );
}

/**
 * `PERSONAL_RESOURCE_TOKEN_ISSUER=uts` replaces the resource name with one exact personal UTS
 * scope minted from the caller's live browser session (G4-07b). Every other value, unset
 * included, keeps the legacy HS256 delegated mint byte-identical.
 */
export async function POST(request: NextRequest) {
  let body: unknown = undefined;
  let parsedBody = true;
  try {
    body = await request.json();
  } catch {
    parsedBody = false;
  }

  if (process.env.PERSONAL_RESOURCE_TOKEN_ISSUER === 'uts') {
    return issueUtsPersonalResourceToken(request, body);
  }
  if (!parsedBody) {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const resource =
    body && typeof body === 'object' && 'resource' in body ? body.resource : undefined;
  if (!isDelegableResource(resource)) {
    return NextResponse.json({ error: 'Unsupported resource' }, { status: 400 });
  }
  if (!request.headers.has('authorization') && !isSameOriginRequest(request)) {
    return NextResponse.json({ error: 'Invalid request origin' }, { status: 403 });
  }
  const { user, authFailedResponse, organizationId, tokenSource } = await getUserFromAuth({
    adminOnly: false,
  });
  if (authFailedResponse) return authFailedResponse;
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (organizationId) {
    return NextResponse.json(
      { error: 'Organization credentials are not supported' },
      { status: 403 }
    );
  }
  if (resource === 'attribution') {
    return NextResponse.json(
      { error: 'Attribution requires an organization resource token' },
      { status: 403 }
    );
  }
  try {
    const result = await createDelegatedResourceToken(user, resource, {
      headers: request.headers,
      tokenSource,
    });
    return NextResponse.json({ token: result.token, expiresAt: result.expiresAt });
  } catch (error) {
    if (error instanceof TypedResourceDelegationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}

/** The switched arm: one exact personal scope, never an organization claim, never a fallback. */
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

  const { user, authFailedResponse, organizationId, webSessionId } = await getUserFromAuth({
    adminOnly: false,
  });
  if (authFailedResponse) {
    if (authFailedResponse.status === 401) return refusal('uts_session_stale', 401);
    if (authFailedResponse.status === 503) {
      authFailedResponse.headers.set('Retry-After', String(DEFAULT_RETRY_AFTER_SECONDS));
    }
    return authFailedResponse;
  }
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (organizationId) {
    return NextResponse.json(
      { error: 'Organization credentials are not supported' },
      { status: 403 }
    );
  }

  const minted = await mintBrowserResourceToken({
    user,
    webSessionId,
    scope,
    cookieHeader: request.headers.get('cookie'),
  });
  if (minted.kind === 'refused') {
    if (minted.reason === 'no_session') return refusal('uts_session_stale', 401);
    if (minted.reason === 'unavailable') {
      return refusal(minted.error, 503, minted.retryAfterSeconds);
    }
    return refusal(minted.error, minted.reason === 'denied' ? 403 : 400);
  }

  return NextResponse.json({ token: minted.token, expiresAt: minted.expiresAt, scope });
}
