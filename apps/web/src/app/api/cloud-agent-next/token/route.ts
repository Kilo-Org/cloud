import { NextResponse } from 'next/server';
import { z } from 'zod';
import { CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE } from '@kilocode/uts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  canonicalOrganizationIdSchema,
  normalizeOrganizationId,
} from '@kilocode/app-shared/organizations';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { mintFromRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  createControlTokenForRequest,
  TypedResourceDelegationError,
} from '@/lib/auth/resource-delegation';

const operationSchema = z.literal('sessions.read');
const bearerRequestSchema = z
  .object({ organizationId: canonicalOrganizationIdSchema.optional() })
  .strict();
const utsRequestSchema = z
  .object({ organizationId: canonicalOrganizationIdSchema.optional(), operation: operationSchema })
  .strict();
const responseHeaders = { 'Cache-Control': 'no-store' };

function errorResponse(status: number, error: string, headers: Record<string, string> = {}) {
  return NextResponse.json(failureResult(error), {
    status,
    headers: { ...responseHeaders, ...headers },
  });
}

/**
 * Exchange a browser request for one operation-scoped Cloud Agent control token.
 * POST JSON: { operation } for a personal token, or { operation, organizationId } for one bound
 * to an organization the account is an active member of.
 *
 * The browser must carry the account's live `kilo-web` browser session; the token is minted from
 * that session alone and has exactly the operation's scope. A request that carries an
 * `Authorization` bearer keeps the exchange below, which the installed CLI and the modern device
 * and API credentials still use.
 *
 * 200 { token, expiresAt, scope }; errors are { success: false, error }:
 * - 400 invalid JSON, unknown fields, a missing or unknown operation, or a body/header
 *   organization mismatch
 * - 401 no live browser session, a stale or foreign one, or an ended UTS session
 * - 403 the account cannot act in the requested organization
 * - 503 UTS is unavailable or this deployment has no browser-session setup
 */
async function postUtsTokenHandler(request: Request) {
  // Authentication comes first: an unauthenticated caller learns nothing about the body contract,
  // and the installed clients' 401 expectation survives the browser arm.
  const { user, authFailedResponse, scopedUtsBrowserSession, webSessionId, utsBrowserSession } =
    await getUserFromAuth({ adminOnly: false, requestHeaders: request.headers });
  if (authFailedResponse) {
    authFailedResponse.headers.set('Cache-Control', 'no-store');
    return authFailedResponse;
  }
  if (
    scopedUtsBrowserSession !== true ||
    webSessionId === undefined ||
    utsBrowserSession === undefined
  ) {
    return errorResponse(401, 'A live browser session is required');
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

  const rawHeaderOrg = request.headers.get(ORGANIZATION_ID_HEADER);
  const headerOrg =
    rawHeaderOrg === null ? undefined : canonicalOrganizationIdSchema.safeParse(rawHeaderOrg);
  if (headerOrg !== undefined && !headerOrg.success) {
    return errorResponse(400, 'Expected a valid organization id in the organization header');
  }
  if (
    input.data.organizationId !== undefined &&
    headerOrg?.success === true &&
    input.data.organizationId !== headerOrg.data
  ) {
    return errorResponse(400, 'organizationId does not match the organization header');
  }
  const org = input.data.organizationId ?? headerOrg?.data;
  const scope = CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE;
  const minted = await mintFromRequestSession({
    session: utsBrowserSession,
    userId: user.id,
    webSessionId,
    target: { scope, ...(org === undefined ? {} : { org }) },
  });
  if (minted.kind === 'invalid_session') {
    return errorResponse(401, 'A live browser session is required');
  }
  if (minted.kind === 'retryable') {
    return errorResponse(
      503,
      'Cloud Agent token issuance is unavailable',
      minted.retryAfterSeconds === null ? {} : { 'Retry-After': String(minted.retryAfterSeconds) }
    );
  }
  if (minted.kind === 'refused') {
    return minted.reason === 'denied'
      ? errorResponse(403, 'The account cannot act in this organization')
      : errorResponse(503, 'Cloud Agent token issuance is unavailable');
  }

  return NextResponse.json(
    {
      token: minted.token,
      expiresAt: minted.expiresAt,
      scope,
    },
    { headers: responseHeaders }
  );
}

type ParsedJsonBody = { ok: true; body: unknown } | { ok: false };

async function parseJsonBody(request: Request): Promise<ParsedJsonBody> {
  try {
    return { ok: true, body: await request.json() };
  } catch {
    return { ok: false };
  }
}

async function postBearerTokenHandler(request: Request) {
  // Parse the body after stateless bearer verification and before the primary auth read so an
  // unauthenticated caller never gets its body read, while a block, pepper rotation or
  // device-session revocation during parsing is observed by that single read. Authentication
  // still answers before any body-validation error.
  let parsedBody: ParsedJsonBody | undefined;
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    requestPathname: '/api/cloud-agent-next/token',
    verifyBearerForPolicy: true,
    beforeVerifiedBearerPolicyRead: async () => {
      parsedBody = await parseJsonBody(request);
    },
  });
  if (auth.authFailedResponse) {
    auth.authFailedResponse.headers.set('Cache-Control', 'no-store');
    return auth.authFailedResponse;
  }
  const { user, organizationId } = auth;
  const preverified = auth.verifiedBearer;

  const bodyResult = parsedBody ?? (await parseJsonBody(request));
  if (!bodyResult.ok) {
    return errorResponse(400, 'Invalid JSON body');
  }
  const input = bearerRequestSchema.safeParse(bodyResult.body);
  if (!input.success) {
    return errorResponse(400, 'Expected an object with an optional organizationId');
  }
  const canonicalHeaderOrganizationId =
    organizationId === undefined ? undefined : normalizeOrganizationId(organizationId);
  if (
    canonicalHeaderOrganizationId &&
    input.data.organizationId &&
    input.data.organizationId !== canonicalHeaderOrganizationId
  ) {
    return errorResponse(400, 'organizationId does not match the organization header');
  }

  try {
    const { token, expiresAt } = await createControlTokenForRequest(user, 'cloud-agent-next', {
      headers: request.headers,
      organizationId: input.data.organizationId ?? canonicalHeaderOrganizationId,
      tokenSource: 'cloud-agent',
      expiresIn: 15 * 60,
      verifiedBearer: preverified,
      verifiedCloudAgentAuth: auth.verifiedCloudAgentAuth,
    });
    return NextResponse.json({ token, expiresAt }, { headers: responseHeaders });
  } catch (error) {
    if (error instanceof TypedResourceDelegationError) {
      return errorResponse(error.status, error.message);
    }
    throw error;
  }
}

/**
 * A bearer caller — an installed CLI, a modern device credential or a personal API token — keeps
 * the exchange it has always used. A browser request mints its operation-scoped token from the
 * live UTS session instead.
 */
async function postTokenHandler(request: Request) {
  if (extractBearerToken(request.headers.get('authorization')))
    return postBearerTokenHandler(request);
  return postUtsTokenHandler(request);
}

export const POST = withRestTiming('/api/cloud-agent-next/token', postTokenHandler);
