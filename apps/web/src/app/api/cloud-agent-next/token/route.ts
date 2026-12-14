import { NextResponse } from 'next/server';
import { z } from 'zod';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { isResourceTokenIssuanceEnabled } from '@kilocode/web-shared/lib/config.server';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { mintFromRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  createControlTokenForRequest,
  isModernResourceDelegationRequest,
  TypedResourceDelegationError,
} from '@/lib/auth/resource-delegation';

const operationSchema = z.literal('sessions.read');
/** A mixed-case organization id is canonicalized before it is validated. */
const canonicalOrganizationIdSchema = z
  .string()
  .transform(value => value.toLowerCase())
  .pipe(z.uuid());
const legacyRequestSchema = z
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

async function isLegacySource(request: Request): Promise<boolean> {
  try {
    return !(await isModernResourceDelegationRequest(request.headers));
  } catch {
    // An unverifiable bearer is not a legacy source; the issuer rejects it with 401.
    return false;
  }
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
    await getUserFromAuth({ adminOnly: false });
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
  const scope = 'cloud-agent-next:sessions.read';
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
  const canonicalHeaderOrganizationId = organizationId?.toLowerCase();
  if (
    canonicalHeaderOrganizationId &&
    input.data.organizationId &&
    input.data.organizationId !== canonicalHeaderOrganizationId
  ) {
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
      organizationId: input.data.organizationId ?? canonicalHeaderOrganizationId,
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

/**
 * A bearer caller — an installed CLI, a modern device credential or a personal API token — keeps
 * the exchange it has always used. A browser request mints its operation-scoped token from the
 * live UTS session instead.
 */
async function postTokenHandler(request: Request) {
  if (extractBearerToken(request.headers.get('authorization')))
    return postLegacyTokenHandler(request);
  return postUtsTokenHandler(request);
}

export const POST = withRestTiming('/api/cloud-agent-next/token', postTokenHandler);
