import 'server-only';
import {
  BotKeyListSchema,
  CreateBotKeyRequestSchema,
  CreatedBotKeySchema,
  CreatedPatSchema,
  CreatePatRequestSchema,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_WEB_CLIENT_ID,
  PatListSchema,
  SANDBOX_V1_SCOPES,
  readSandboxV1Allowlist,
  sandboxV1AllowlistAdmits,
  UTS_ACCOUNT_AUDIENCE,
  UTS_BOT_KEYS_MANAGE_SCOPE,
  UTS_ORGS_PATH,
  UTS_PATS_MANAGE_SCOPE,
  UTS_PATS_PATH,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { parseBotKey, parsePat } from '@kilocode/verify';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import { NEXTAUTH_URL, SANDBOX_V1_ENABLED_IDS } from '@kilocode/web-shared/lib/config.server';
import { loadEffectiveMembershipRowsWithOrganization } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { effectiveMembershipRole } from '@kilocode/web-shared/routers/organizations/utils';
import {
  type BrowserSessionSetup,
  browserSessionResponse,
  existingBrowserSessionSetup,
  isAppOriginRequest,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import {
  CREDENTIAL_SESSION_HEADER,
  CreateCredentialSchema,
  type CredentialRow,
} from '@kilocode/web-shared/lib/uts-bff/credential-wire';
import {
  browserReservationIsLive,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const RETRY_SECONDS = /^\d{1,7}$/;
const UUID = z.uuid().regex(/^[0-9a-f-]{36}$/);
const CREATE_BODY_BYTES = 4 * 1024;
const ACCOUNT_RESPONSE_BYTES = 128 * 1024;
const ACCOUNT_API_TIMEOUT_MS = 8_000;
const ORG_ROLES = ['owner', 'admin'] as const;
const ErrorSchema = z.object({ error: z.string() });
const SECURE_BROWSER = NEXTAUTH_URL.startsWith('https://');

type Target = { kind: 'pat' } | { kind: 'bot'; orgId: string };
type Operation = { action: 'list' | 'create' } | { action: 'revoke' | 'keep'; id: string };

const SANDBOX_V1_SCOPE_OPTIONS: ReadonlySet<string> = new Set(Object.values(SANDBOX_V1_SCOPES));

function isSandboxV1CredentialScope(scope: string): boolean {
  return SANDBOX_V1_SCOPE_OPTIONS.has(scope);
}

/**
 * `SANDBOX_V1_ENABLED_IDS`: a comma-separated list of Kilo user ids, or `*`. Empty or absent
 * admits nobody, so the sandbox capabilities stay off until an operator names callers.
 */
export function sandboxV1Enabled(userId: string): boolean {
  return sandboxV1AllowlistAdmits(readSandboxV1Allowlist(SANDBOX_V1_ENABLED_IDS), userId, null);
}

function credentialError(status: number, error: string, retryAfterSeconds?: number | null) {
  return browserSessionResponse({ status, json: { error }, retryAfterSeconds });
}

function staleSession() {
  return credentialError(401, 'uts_session_stale');
}

function unavailable(retryAfterSeconds?: number | null) {
  return credentialError(503, 'credentials_unavailable', retryAfterSeconds);
}

/** The resolved auth facts a credential card needs: the account and its scoped UTS session. */
type CredentialIssuanceAuth = {
  user: { id: string } | null;
  browserSessionFamily?: 'uts';
  utsBrowserSession?: RequestSessionMintSession;
};

/**
 * The generation reference a credential card posts back. A page that already resolved the
 * request's auth passes it here, so the same request makes no second UTS read and no second
 * authority read; the session's own generation and reservation state answer for it.
 */
export async function getCredentialCardReference(
  userId: string,
  auth?: CredentialIssuanceAuth
): Promise<string | null> {
  const resolved = auth ?? (await getUserFromSessionForCredentialIssuance());
  if (resolved.user?.id !== userId || resolved.browserSessionFamily !== 'uts') return null;
  const session = resolved.utsBrowserSession;
  return session !== undefined && session.generation !== null && !session.reservationLive
    ? credentialSessionRef(session.generation)
    : null;
}

function claimsOf(token: string) {
  try {
    // UTS returned this over its pinned transport. UTS verifies the signature on the account call.
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

async function boundedJson(
  body: ReadableStream<Uint8Array> | null,
  limit: number
): Promise<unknown> {
  if (body === null) return undefined;
  try {
    const read = await readBoundedStream(body, limit);
    if (read.ok) return JSON.parse(new TextDecoder().decode(read.bytes));
  } catch {
    // Unknown or unreadable bodies are refused without logging their content.
  }
  return undefined;
}

function rowOf(row: CredentialRow): CredentialRow {
  const { id, name, org, scope, last_four, expires_at, stops_at, last_used_at } = row;
  return {
    id,
    name,
    org,
    scope,
    last_four,
    expires_at,
    last_used_at,
    ...(stops_at === undefined ? {} : { stops_at }),
  };
}

async function accountAnswer(
  response: Response,
  target: Target,
  operation: Operation,
  expectedScope: string
) {
  if (response.status === 204 && (operation.action === 'revoke' || operation.action === 'keep')) {
    return browserSessionResponse({ status: 204 });
  }
  if (!response.ok) {
    const retry = response.headers.get('retry-after');
    const retryAfter = retry !== null && RETRY_SECONDS.test(retry) ? Number(retry) : null;
    if (response.status === 401) {
      const error = ErrorSchema.safeParse(await boundedJson(response.body, CREATE_BODY_BYTES)).data
        ?.error;
      return error === 'insufficient_user_authentication'
        ? credentialError(401, error)
        : staleSession();
    }
    void response.body?.cancel().catch(() => undefined);
    switch (response.status) {
      case 403:
        return credentialError(403, 'credential_access_denied');
      case 404:
        return credentialError(404, 'credential_not_found');
      case 409:
        return credentialError(409, 'credential_conflict');
      case 429:
        return credentialError(429, 'credential_rate_limited', retryAfter);
      default:
        return unavailable(retryAfter);
    }
  }
  const body = await boundedJson(response.body, ACCOUNT_RESPONSE_BYTES);
  if (operation.action === 'list' && response.status === 200) {
    if (target.kind === 'pat') {
      const parsed = PatListSchema.safeParse(body);
      return parsed.success
        ? browserSessionResponse({ status: 200, json: { keys: parsed.data.pats.map(rowOf) } })
        : unavailable();
    }
    const parsed = BotKeyListSchema.safeParse(body);
    return parsed.success && parsed.data.bot_keys.every(key => key.org === target.orgId)
      ? browserSessionResponse({ status: 200, json: { keys: parsed.data.bot_keys.map(rowOf) } })
      : unavailable();
  }
  if (operation.action === 'create' && response.status === 201) {
    const parsed = (target.kind === 'pat' ? CreatedPatSchema : CreatedBotKeySchema).safeParse(body);
    if (
      parsed.success &&
      parsed.data.scope === expectedScope &&
      parsed.data.org === (target.kind === 'pat' ? null : target.orgId) &&
      parsed.data.token.endsWith(parsed.data.last_four) &&
      (target.kind === 'pat' ? parsePat(parsed.data.token).ok : parseBotKey(parsed.data.token).ok)
    ) {
      // The only response that deliberately exposes a long-lived credential. No session bearer,
      // handle or upstream headers/body are ever forwarded to the browser.
      return browserSessionResponse({ status: 201, json: { token: parsed.data.token } });
    }
  }
  return unavailable();
}

type VerifiedCardSession = {
  setup: BrowserSessionSetup;
  handle: string;
  userId: string;
  webSessionId: string;
  cookieHeader: string | null;
  selectedGeneration: string;
};

async function verifiedCardSession(
  request: Request,
  mode: 'read' | 'write'
): Promise<{ ok: true; session: VerifiedCardSession } | { ok: false; response: Response }> {
  const setup = existingBrowserSessionSetup();
  if (setup === null) return { ok: false, response: unavailable() };
  const sameOrigin =
    mode === 'read'
      ? isAppOriginRequest(setup, request, new URL(request.url))
      : isAppOriginSubmission(setup, request);
  if (!sameOrigin) return { ok: false, response: credentialError(403, 'invalid_origin') };
  const reference = request.headers.get(CREDENTIAL_SESSION_HEADER);
  if (reference === null) return { ok: false, response: staleSession() };

  const auth = await getUserFromSessionForCredentialIssuance();
  if (!auth.user) {
    if (auth.sessionCheckUnavailable) {
      return { ok: false, response: unavailable(auth.sessionCheckUnavailable.retryAfterSeconds) };
    }
    return {
      ok: false,
      response:
        auth.authFailedResponse.status === 403
          ? credentialError(403, 'credential_access_denied')
          : staleSession(),
    };
  }
  // The auth read already proved the scoped authority, its family, its account and the pepper
  // binding, and it carries the row's own generation and reservation state.
  const session = auth.utsBrowserSession;
  if (
    auth.browserSessionFamily !== 'uts' ||
    auth.webSessionId === undefined ||
    session === undefined ||
    session.generation === null ||
    session.reservationLive ||
    reference !== credentialSessionRef(session.generation)
  ) {
    return { ok: false, response: staleSession() };
  }
  const verified: VerifiedCardSession = {
    setup,
    handle: session.handle,
    userId: auth.user.id,
    webSessionId: auth.webSessionId,
    cookieHeader: request.headers.get('cookie'),
    selectedGeneration: session.generation,
  };
  // The auth read resolved its authority row before the issuer authentication finished, so a
  // mutation for this generation (a sign-out, or a replacement sign-in) can commit while it runs.
  // Re-read the row before any caller acts on the handle, so no credential or device grant is
  // minted, revoked or listed for a session the browser has already retired.
  const changed = await stillCurrent(verified);
  return changed === null ? { ok: true, session: verified } : { ok: false, response: changed };
}

async function stillCurrent(session: VerifiedCardSession): Promise<Response | null> {
  const current = await readBrowserAuthority(session.cookieHeader, SECURE_BROWSER);
  if (current.kind === 'unavailable') return unavailable();
  if (
    current.kind !== 'current' ||
    current.authority.family !== 'uts' ||
    browserReservationIsLive(current.authority) ||
    current.authority.generation !== session.selectedGeneration
  ) {
    return staleSession();
  }
  return null;
}

export async function manageAccountCredential(
  request: Request,
  target: Target,
  operation: Operation
) {
  if (target.kind === 'bot' && !UUID.safeParse(target.orgId).success)
    return credentialError(404, 'not_found');
  if ('id' in operation && !UUID.safeParse(operation.id).success)
    return credentialError(404, 'not_found');

  const verified = await verifiedCardSession(
    request,
    operation.action === 'list' ? 'read' : 'write'
  );
  if (!verified.ok) return verified.response;
  const { session } = verified;

  if (target.kind === 'bot') {
    const rows = await loadEffectiveMembershipRowsWithOrganization(session.userId, target.orgId);
    if (!effectiveMembershipRole(rows, ORG_ROLES))
      return credentialError(403, 'credential_access_denied');
  }

  let body: string | undefined;
  let expectedScope = KILO_GATEWAY_INFERENCE_SCOPE;
  if (operation.action === 'create') {
    if (
      request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
    ) {
      return credentialError(415, 'invalid_credential');
    }
    const input = CreateCredentialSchema.safeParse(
      await boundedJson(request.body, CREATE_BODY_BYTES)
    );
    if (!input.success) return credentialError(400, 'invalid_credential');
    expectedScope = input.data.scope ?? KILO_GATEWAY_INFERENCE_SCOPE;
    // An organization bot key carries inference only. The three sandbox capabilities belong to a
    // person, and the ownership and runtime-admission contracts have no bot principal.
    if (target.kind === 'bot' && expectedScope !== KILO_GATEWAY_INFERENCE_SCOPE) {
      return credentialError(403, 'credential_access_denied');
    }
    // The `/v1` sandbox capabilities follow their own rollout allowlist. A caller outside it is
    // refused here, before UTS is called, so the browser cannot mint a credential the API would
    // not serve.
    if (
      target.kind === 'pat' &&
      isSandboxV1CredentialScope(expectedScope) &&
      !sandboxV1Enabled(session.userId)
    ) {
      console.error(
        JSON.stringify({
          event: 'web.uts_bff.sandbox_pat_refused',
          reason: 'sandbox_v1_not_enabled',
        })
      );
      return credentialError(403, 'credential_access_denied');
    }
    const schema = target.kind === 'pat' ? CreatePatRequestSchema : CreateBotKeyRequestSchema;
    const parsed = schema.safeParse({ ...input.data, scope: expectedScope });
    if (!parsed.success) return credentialError(400, 'invalid_credential');
    body = JSON.stringify(parsed.data);
  }

  const tokenTarget: Parameters<typeof session.setup.client.mintAccountToken>[1] =
    target.kind === 'pat'
      ? { scope: UTS_PATS_MANAGE_SCOPE }
      : { scope: UTS_BOT_KEYS_MANAGE_SCOPE, org: target.orgId };
  const mint = await session.setup.client.mintAccountToken(session.handle, tokenTarget);
  if (mint.kind === 'invalid_session') return staleSession();
  if (mint.kind === 'retryable') return unavailable(mint.retryAfterSeconds);
  if (mint.kind !== 'ok')
    return mint.httpStatus === 403
      ? credentialError(403, 'credential_access_denied')
      : unavailable();
  const claims = claimsOf(mint.value);
  if (
    claims?.iss !== session.setup.issuer ||
    claims.env !== session.setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== UTS_ACCOUNT_AUDIENCE ||
    claims.scope !== tokenTarget.scope ||
    claims.org !== tokenTarget.org ||
    claims.sid !== session.webSessionId ||
    claims.sub !== session.userId ||
    claims.act !== undefined ||
    claims.bot_user !== undefined ||
    claims.req !== undefined
  )
    return unavailable();

  const endpoint =
    target.kind === 'pat' ? UTS_PATS_PATH : `${UTS_ORGS_PATH}/${target.orgId}/bot-keys`;
  const suffix =
    'id' in operation ? `/${operation.id}${operation.action === 'keep' ? '/keep' : ''}` : '';
  try {
    const response = await fetch(`${session.setup.issuer}${endpoint}${suffix}`, {
      method:
        operation.action === 'list' ? 'GET' : operation.action === 'revoke' ? 'DELETE' : 'POST',
      headers: {
        authorization: `Bearer ${mint.value}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(ACCOUNT_API_TIMEOUT_MS),
    });
    const answer = await accountAnswer(response, target, operation, expectedScope);
    if (answer.ok && (operation.action === 'create' || operation.action === 'list')) {
      const changed = await stillCurrent(session);
      if (changed !== null) return changed;
    }
    return answer;
  } catch {
    return unavailable();
  }
}

type DeviceOperation = { action: 'list' } | { action: 'revoke'; id: string };

export async function manageDeviceGrants(
  request: Request,
  operation: DeviceOperation
): Promise<Response> {
  if (operation.action === 'revoke' && !UUID.safeParse(operation.id).success) {
    return credentialError(404, 'not_found');
  }
  const verified = await verifiedCardSession(
    request,
    operation.action === 'list' ? 'read' : 'write'
  );
  if (!verified.ok) return verified.response;
  const { session } = verified;

  if (operation.action === 'list') {
    const listed = await session.setup.client.listDevices(session.handle);
    if (listed.kind === 'invalid_session') return staleSession();
    if (listed.kind === 'retryable') return unavailable(listed.retryAfterSeconds);
    if (listed.kind !== 'ok') {
      return listed.httpStatus === 404
        ? unavailable()
        : credentialError(502, 'credentials_invalid_response');
    }
    // `listDevices` already parsed the issuer's answer against `DeviceListSchema`.
    const changed = await stillCurrent(session);
    if (changed !== null) return changed;
    return browserSessionResponse({ status: 200, json: { devices: listed.value } });
  }

  const revoked = await session.setup.client.revokeDevice(session.handle, operation.id);
  if (revoked.kind === 'invalid_session') return staleSession();
  if (revoked.kind === 'retryable') return unavailable(revoked.retryAfterSeconds);
  if (revoked.kind !== 'ok') {
    return revoked.httpStatus === 404
      ? unavailable()
      : credentialError(502, 'credentials_invalid_response');
  }
  return browserSessionResponse({ status: 204 });
}
