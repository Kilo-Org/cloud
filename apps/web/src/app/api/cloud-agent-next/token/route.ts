import { NextResponse } from 'next/server';
import { z } from 'zod';
import { decodeJwt } from 'jose';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { KILO_WEB_CLIENT_ID, UtsAccessTokenClaimsSchema } from '@kilocode/uts-contracts';
import {
  NEXTAUTH_URL,
  isResourceTokenIssuanceEnabled,
} from '@kilocode/web-shared/lib/config.server';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { CloudAgentControlScope } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  createControlTokenForRequest,
  isModernResourceDelegationRequest,
  TypedResourceDelegationError,
} from '@/lib/auth/resource-delegation';

/** One operation of the Cloud Agent API and the exact UTS scope it is served with. */
export const OPERATION_SCOPES = {
  'sessions.read': 'cloud-agent-next:sessions.read',
  'sessions.write': 'cloud-agent-next:sessions.write',
  'sessions.terminal': 'cloud-agent-next:sessions.terminal',
  'sessions.preview': 'cloud-agent-next:sessions.preview',
  'sessions.delete': 'cloud-agent-next:sessions.delete',
} as const satisfies Record<string, CloudAgentControlScope>;

export type CloudAgentControlOperation = keyof typeof OPERATION_SCOPES;

const operationSchema = z.enum([
  'sessions.read',
  'sessions.write',
  'sessions.terminal',
  'sessions.preview',
  'sessions.delete',
]);
const legacyRequestSchema = z.object({ organizationId: z.uuid().optional() }).strict();
const utsRequestSchema = z
  .object({ organizationId: z.uuid().optional(), operation: operationSchema })
  .strict();
const responseHeaders = { 'Cache-Control': 'no-store' };

/**
 * `uts`: a browser request mints one operation-scoped UTS token from its live `kilo-web` browser
 * session, and a bearer caller is retired. Unset or any other value keeps the generic token.
 */
export function cloudAgentControlTokenIssuer(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): 'legacy' | 'uts' {
  return runtime.CLOUD_AGENT_CONTROL_TOKEN_ISSUER === 'uts' ? 'uts' : 'legacy';
}

function errorResponse(status: number, error: string, headers: Record<string, string> = {}) {
  return NextResponse.json(failureResult(error), {
    status,
    headers: { ...responseHeaders, ...headers },
  });
}

async function isLegacySource(request: Request): Promise<boolean> {
  try {
    return !(await isModernResourceDelegationRequest(request.headers));
  } catch {
    // An unverifiable bearer is not a legacy source; the issuer rejects it with 401.
    return false;
  }
}

/** The minted token's claims, read without verifying the signature: only the mint's binding is
 * checked here, and the Worker verifies the signature. */
function mintedClaims(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

/**
 * Exchange a browser request for one operation-scoped Cloud Agent control token.
 * POST JSON: { operation } for a personal token, or { operation, organizationId } for one bound
 * to an organization the account is an active member of.
 *
 * The browser must carry the account's live `kilo-web` browser session; the token is minted from
 * that session alone and has exactly the operation's scope. A request that carries an
 * `Authorization` bearer is refused with 410: the client obtains the UTS scope itself (CLI device
 * flow) or mints it from a durable workflow grant.
 *
 * 200 { token, expiresAt, scope }; errors are { success: false, error }:
 * - 400 invalid JSON, unknown fields, a missing or unknown operation, or a body/header
 *   organization mismatch
 * - 401 no live browser session, a stale or foreign one, or an ended UTS session
 * - 403 the account cannot act in the requested organization
 * - 410 the request carries a bearer; this route serves browser sessions only
 * - 503 UTS is unavailable or this deployment has no browser-session setup
 */
async function postUtsTokenHandler(request: Request) {
  if (extractBearerToken(request.headers.get('authorization'))) {
    return errorResponse(410, 'use_uts_direct');
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'Invalid JSON body');
  }
  const input = utsRequestSchema.safeParse(body);
  if (!input.success) {
    return errorResponse(400, 'Expected an operation and an optional organizationId');
  }

  const {
    user,
    authFailedResponse,
    organizationId,
    scopedUtsBrowserSession,
    webSessionId,
    webSessionPepper,
  } = await getUserFromAuth({ adminOnly: false });
  if (authFailedResponse) {
    authFailedResponse.headers.set('Cache-Control', 'no-store');
    return authFailedResponse;
  }
  if (
    scopedUtsBrowserSession !== true ||
    webSessionId === undefined ||
    webSessionPepper === undefined
  ) {
    return errorResponse(401, 'A live browser session is required');
  }
  if (input.data.organizationId && organizationId && organizationId !== input.data.organizationId) {
    return errorResponse(400, 'organizationId does not match the organization header');
  }

  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup === null) {
    return errorResponse(503, 'Cloud Agent token issuance is unavailable');
  }
  const authority = await readBrowserAuthority(
    request.headers.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (authority.kind === 'unavailable') {
    return errorResponse(503, 'Cloud Agent token issuance is unavailable');
  }
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== user.id
  ) {
    return errorResponse(401, 'A live browser session is required');
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)) {
    return errorResponse(401, 'A live browser session is required');
  }

  const scope = OPERATION_SCOPES[input.data.operation];
  const org = input.data.organizationId ?? organizationId;
  const minted = await setup.client.mintAccountToken(credential.handle, {
    scope,
    ...(org === undefined ? {} : { org }),
  });
  if (minted.kind === 'invalid_session') {
    return errorResponse(401, 'A live browser session is required');
  }
  if (minted.kind === 'retryable') {
    return errorResponse(
      503,
      'Cloud Agent token issuance is unavailable',
      minted.retryAfterSeconds === null
        ? {}
        : { 'Retry-After': String(minted.retryAfterSeconds) }
    );
  }
  if (minted.kind !== 'ok') {
    if (minted.httpStatus === 403) {
      return errorResponse(403, 'The account cannot act in this organization');
    }
    if (minted.httpStatus === 401) {
      return errorResponse(401, 'A live browser session is required');
    }
    return errorResponse(503, 'Cloud Agent token issuance is unavailable');
  }

  const claims = mintedClaims(minted.value);
  const now = Math.floor(Date.now() / 1000);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.scope !== scope ||
    claims.sid !== webSessionId ||
    claims.sub !== user.id ||
    claims.org !== org ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined ||
    claims.exp <= now
  ) {
    return errorResponse(503, 'Cloud Agent token issuance is unavailable');
  }

  return NextResponse.json(
    {
      token: minted.value,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
      scope,
    },
    { headers: responseHeaders }
  );
}

/**
 * Exchange a personal CLI/API bearer for a Cloud Agent control token.
 * POST JSON: {} for personal scope, or { organizationId } for organization scope.
 * Without a body organizationId, the x-kilocode-organizationid header selects the scope.
 *
 * The token has the cloud-agent-next audience and lasts at most 15 minutes, capped by the
 * source credential's expiry. The Cloud Agent Worker and /api/cloud-agent-next/balance accept
 * it; /api/trpc/* and /api/cloud-agent-next/sessions/stream-ticket do not, so the client keeps
 * the source credential for those. Organization-bound source credentials are rejected.
 *
 * 200 { token, expiresAt }; errors are { success: false, error }:
 * - 400 invalid JSON, unknown fields, or body/header organization mismatch
 * - 401 missing, invalid, expired, revoked, exchanged, or modern org-bound bearer; body
 *   organization non-member
 * - 403 delegated or restricted legacy (including org-bound) credential; header organization
 *   non-member
 * - 503 issuance disabled for this credential (rollout gate off)
 */
async function postLegacyTokenHandler(request: Request) {
  if (!extractBearerToken(request.headers.get('authorization'))) {
    return errorResponse(401, 'Bearer authentication is required');
  }

  const { user, authFailedResponse, organizationId } = await getUserFromAuth({
    adminOnly: false,
  });
  if (authFailedResponse) {
    authFailedResponse.headers.set('Cache-Control', 'no-store');
    return authFailedResponse;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'Invalid JSON body');
  }
  const input = legacyRequestSchema.safeParse(body);
  if (!input.success) {
    return errorResponse(400, 'Expected an object with an optional organizationId');
  }
  if (organizationId && input.data.organizationId && input.data.organizationId !== organizationId) {
    return errorResponse(400, 'organizationId does not match the organization header');
  }

  // This endpoint must never return the control issuer's legacy compatibility token.
  // Modern sources reach the issuer, which keeps its rollback rules for them.
  if (!isResourceTokenIssuanceEnabled('cloud-agent-next') && (await isLegacySource(request))) {
    return errorResponse(503, 'Cloud Agent token issuance is unavailable');
  }

  try {
    const { token, expiresAt } = await createControlTokenForRequest(user, 'cloud-agent-next', {
      headers: request.headers,
      organizationId: input.data.organizationId ?? organizationId,
      tokenSource: 'cloud-agent',
      expiresIn: 15 * 60,
    });
    return NextResponse.json({ token, expiresAt }, { headers: responseHeaders });
  } catch (error) {
    if (error instanceof TypedResourceDelegationError) {
      return errorResponse(error.status, error.message);
    }
    throw error;
  }
}

async function postTokenHandler(request: Request) {
  if (cloudAgentControlTokenIssuer() === 'uts') {
    return postUtsTokenHandler(request);
  }
  return postLegacyTokenHandler(request);
}

export const POST = withRestTiming('/api/cloud-agent-next/token', postTokenHandler);
