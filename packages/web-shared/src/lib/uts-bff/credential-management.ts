import 'server-only';
import {
  BotKeyListSchema,
  CreateBotKeyRequestSchema,
  CreatedBotKeySchema,
  CreatedPatSchema,
  CreateOidcTrustPolicyRequestSchema,
  CreatePatRequestSchema,
  KILO_GATEWAY_INFERENCE_SCOPE,
  OidcTrustPolicyListSchema,
  OidcTrustPolicySummarySchema,
  PatListSchema,
  StoredServiceAccountUserIdSchema,
  isSandboxV1Scope,
  readSandboxV1Allowlist,
  sandboxV1AllowlistAdmits,
  UTS_BOT_KEYS_MANAGE_SCOPE,
  UTS_ORGS_PATH,
  UTS_PATS_MANAGE_SCOPE,
  UTS_PATS_PATH,
  type DeviceGrant,
} from '@kilocode/uts-contracts';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { parseBotKey, parsePat } from '@kilocode/verify';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { findEffectiveOrganizationSsoStatus } from '@kilocode/worker-utils/organization-sso';
import { z } from 'zod';
import { SANDBOX_V1_ENABLED_IDS } from '@kilocode/web-shared/lib/config.server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  loadEffectiveMembershipNames,
  loadEffectiveMembershipRowsWithOrganization,
} from '@kilocode/web-shared/lib/organizations/effective-membership';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { effectiveMembershipRole } from '@kilocode/web-shared/routers/organizations/utils';
import {
  type BrowserSessionSetup,
  browserSessionResponse,
  existingBrowserSessionSetup,
  isAppOriginRequest,
  isAppOriginSubmission,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  isLiveRequestSession,
  isSecureBrowserAuthority,
  type RequestSessionMintSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import type { AccountTokenTarget } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import {
  CREDENTIAL_SESSION_HEADER,
  CreateCredentialSchema,
  type CredentialRow,
  type SandboxCredentialAccess,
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
const ErrorSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});

type Target = { kind: 'pat' } | { kind: 'bot'; orgId: string };
type Operation = { action: 'list' | 'create' } | { action: 'revoke' | 'keep'; id: string };

/**
 * Whether the sandbox rollout independently admits this user, without an organization.
 */
export function sandboxV1Enabled(userId: string): boolean {
  return sandboxV1AllowlistAdmits(readSandboxV1Allowlist(SANDBOX_V1_ENABLED_IDS), userId, null);
}

export async function getSandboxCredentialAccess(userId: string): Promise<SandboxCredentialAccess> {
  const allowlist = readSandboxV1Allowlist(SANDBOX_V1_ENABLED_IDS);
  const personal = sandboxV1AllowlistAdmits(allowlist, userId, null);
  let rows: { organizationId: string; name: string }[];
  try {
    rows = await loadEffectiveMembershipNames(userId);
  } catch {
    console.error(JSON.stringify({ event: 'web.uts_bff.sandbox_memberships_unavailable' }));
    return { personal, organizations: [], organizationsUnavailable: true };
  }
  const organizations = new Map<string, { id: string; name: string; sandboxEnabled: boolean }>();
  for (const row of rows) {
    organizations.set(row.organizationId, {
      id: row.organizationId,
      name: row.name,
      sandboxEnabled: sandboxV1AllowlistAdmits(allowlist, userId, row.organizationId),
    });
  }
  return { personal, organizations: Array.from(organizations.values()) };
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
export type CredentialIssuanceAuth = {
  user: { id: string } | null;
  browserSessionFamily?: 'uts';
  utsBrowserSession?: RequestSessionMintSession;
  webSessionId?: string;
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
  return isLiveRequestSession(session) ? credentialSessionRef(session.generation) : null;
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
  const {
    id,
    name,
    org,
    scope,
    scopes,
    sso_org,
    last_four,
    expires_at,
    stops_at,
    last_used_at,
    bot_user_id,
  } = row;
  return {
    id,
    name,
    org,
    scope,
    ...(scopes === undefined ? {} : { scopes }),
    ...(sso_org === undefined ? {} : { sso_org }),
    last_four,
    expires_at,
    last_used_at,
    ...(stops_at === undefined ? {} : { stops_at }),
    ...(bot_user_id === undefined ? {} : { bot_user_id }),
  };
}

function patListRows(body: unknown): CredentialRow[] | null {
  const parsed = PatListSchema.safeParse(body);
  return parsed.success ? parsed.data.pats.map(rowOf) : null;
}

function accountApiRequest(
  issuer: string,
  path: string,
  token: string,
  {
    method,
    body,
    signal,
  }: { method: 'GET' | 'POST' | 'DELETE'; body?: string; signal?: AbortSignal }
): Promise<Response> {
  const timeout = AbortSignal.timeout(ACCOUNT_API_TIMEOUT_MS);
  return fetch(`${issuer}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body,
    cache: 'no-store',
    redirect: 'error',
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
  });
}

async function serviceErrorAnswer(
  response: Response,
  endpointSpecific: (status: number) => Response | null
): Promise<Response> {
  try {
    if (response.status === 401) {
      const error = ErrorSchema.safeParse(await boundedJson(response.body, CREATE_BODY_BYTES)).data
        ?.error;
      return error === 'insufficient_user_authentication'
        ? credentialError(401, error)
        : staleSession();
    }
    if (response.status === 403) {
      const parsedError = ErrorSchema.safeParse(
        await boundedJson(response.body, CREATE_BODY_BYTES)
      ).data;
      if (
        parsedError?.error === 'org_sso_required' ||
        parsedError?.error_description?.toLowerCase().includes('requires sso') === true
      ) {
        return credentialError(403, 'org_sso_required');
      }
      return credentialError(403, 'credential_access_denied');
    }
    if (response.status === 404) {
      const parsedError = ErrorSchema.safeParse(
        await boundedJson(response.body, CREATE_BODY_BYTES)
      ).data;
      if (parsedError?.error === 'bot_user_not_found') {
        return credentialError(404, 'bot_user_not_found');
      }
      return credentialError(404, 'credential_not_found');
    }
    const retry = response.headers.get('retry-after');
    const retryAfter = retry !== null && RETRY_SECONDS.test(retry) ? Number(retry) : null;
    const specific = endpointSpecific(response.status);
    if (specific !== null) return specific;
    if (response.status === 429) {
      return credentialError(429, 'credential_rate_limited', retryAfter);
    }
    return unavailable(retryAfter);
  } finally {
    void response.body?.cancel().catch(() => undefined);
  }
}

async function accountAnswer(
  response: Response,
  target: Target,
  operation: Operation,
  expectedScopes: readonly string[],
  expectedOrg: string | null
) {
  if (response.status === 204 && (operation.action === 'revoke' || operation.action === 'keep')) {
    return browserSessionResponse({ status: 204 });
  }
  if (!response.ok) {
    return serviceErrorAnswer(response, status =>
      status === 409 ? credentialError(409, 'credential_conflict') : null
    );
  }
  const body = await boundedJson(response.body, ACCOUNT_RESPONSE_BYTES);
  if (operation.action === 'list' && response.status === 200) {
    if (target.kind === 'pat') {
      const keys = patListRows(body);
      return keys === null
        ? unavailable()
        : browserSessionResponse({ status: 200, json: { keys } });
    }
    const parsed = BotKeyListSchema.safeParse(body);
    return parsed.success && parsed.data.bot_keys.every(key => key.org === target.orgId)
      ? browserSessionResponse({ status: 200, json: { keys: parsed.data.bot_keys.map(rowOf) } })
      : unavailable();
  }
  if (operation.action === 'create' && response.status === 201) {
    if (target.kind === 'pat') {
      const parsed = CreatedPatSchema.safeParse(body);
      const returnedScopes = parsed.success ? (parsed.data.scopes ?? [parsed.data.scope]) : [];
      const sortedExpected = [...expectedScopes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const sortedReturned = [...returnedScopes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const scopesMatch =
        sortedExpected.length === sortedReturned.length &&
        sortedExpected.every((s, i) => s === sortedReturned[i]);
      if (
        parsed.success &&
        scopesMatch &&
        parsed.data.org === expectedOrg &&
        parsed.data.token.endsWith(parsed.data.last_four) &&
        parsePat(parsed.data.token).ok
      ) {
        return browserSessionResponse({ status: 201, json: { token: parsed.data.token } });
      }
      return unavailable();
    }
    const parsed = CreatedBotKeySchema.safeParse(body);
    if (
      parsed.success &&
      parsed.data.scope === expectedScopes[0] &&
      parsed.data.org === expectedOrg &&
      parsed.data.token.endsWith(parsed.data.last_four) &&
      parseBotKey(parsed.data.token).ok
    ) {
      return browserSessionResponse({ status: 201, json: { token: parsed.data.token } });
    }
  }
  return unavailable();
}

type VerifiedCardSession = {
  setup: BrowserSessionSetup;
  /** The resolved scoped session: handle, generation, reservation state and hard expiry. */
  session: RequestSessionMintSession;
  userId: string;
  personalAccountDisabled?: boolean;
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
    !isLiveRequestSession(session) ||
    reference !== credentialSessionRef(session.generation)
  ) {
    return { ok: false, response: staleSession() };
  }
  const verified: VerifiedCardSession = {
    setup,
    session,
    userId: auth.user.id,
    personalAccountDisabled: auth.user.personal_account_disabled === true,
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
  const current = await readBrowserAuthority(
    session.cookieHeader,
    isSecureBrowserAuthority(session.setup)
  );
  if (current.kind === 'unavailable') return unavailable();
  if (!isLiveRequestSession(session.session)) return staleSession();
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

async function mintCredentialToken(
  session: VerifiedCardSession,
  target: AccountTokenTarget,
  orgId: string | null,
  signal?: AbortSignal
): Promise<{ ok: true; token: string } | { ok: false; response: Response }> {
  const mint = await mintFromRequestSession({
    session: session.session,
    userId: session.userId,
    webSessionId: session.webSessionId,
    target,
    setup: session.setup,
    signal,
  });
  if (mint.kind === 'invalid_session') return { ok: false, response: staleSession() };
  if (mint.kind === 'retryable') {
    return { ok: false, response: unavailable(mint.retryAfterSeconds) };
  }
  if (mint.kind === 'issued') return { ok: true, token: mint.token };
  if (mint.reason !== 'denied') return { ok: false, response: unavailable() };
  if (mint.error === 'org_sso_required' || mint.error === 'sso_required') {
    return { ok: false, response: credentialError(403, 'org_sso_required') };
  }
  // UTS `/token` maps its internal `org_denied` outcome to HTTP 403 `access_denied` on the wire.
  // Live membership already passed above, so if the bound organization requires SSO we surface
  // `org_sso_required` for the card's SSO re-authentication CTA (covers both org PATs and org
  // bot keys).
  if (orgId !== null && (mint.error === 'access_denied' || mint.error === 'org_denied')) {
    const ssoStatus = await findEffectiveOrganizationSsoStatus(readDb, orgId).catch(() => null);
    if (ssoStatus === 'required') {
      return { ok: false, response: credentialError(403, 'org_sso_required') };
    }
  }
  return { ok: false, response: credentialError(403, 'credential_access_denied') };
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

  let botUserId: string | undefined;
  if (target.kind === 'bot' && operation.action === 'list') {
    const raw = new URL(request.url).searchParams.get('bot_user_id');
    if (raw !== null) {
      const parsed = StoredServiceAccountUserIdSchema.safeParse(raw);
      if (!parsed.success) return credentialError(400, 'invalid_credential');
      botUserId = parsed.data;
    }
  }

  const verified = await verifiedCardSession(
    request,
    operation.action === 'list' ? 'read' : 'write'
  );
  if (!verified.ok) return verified.response;
  const { session } = verified;

  if (target.kind === 'bot') {
    const rows = await loadEffectiveMembershipRowsWithOrganization(session.userId, target.orgId);
    if (!canManageOrganization(effectiveMembershipRole(rows) ?? undefined))
      return credentialError(403, 'credential_access_denied');
  }

  let body: string | undefined;
  let expectedScopes: string[] = [KILO_GATEWAY_INFERENCE_SCOPE];
  let expectedOrg: string | null = target.kind === 'bot' ? target.orgId : null;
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
    const requestedOrg = input.data.org?.toLowerCase();
    const rawScopes =
      input.data.scopes !== undefined
        ? input.data.scopes
        : [input.data.scope ?? KILO_GATEWAY_INFERENCE_SCOPE];
    expectedScopes = [...new Set(rawScopes)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const hasSandboxScope = expectedScopes.some(isSandboxV1Scope);
    // An organization bot key carries inference only. The three sandbox capabilities belong to a
    // person, and the ownership and runtime-admission contracts have no bot principal.
    if (
      target.kind === 'bot' &&
      (expectedScopes.length !== 1 || expectedScopes[0] !== KILO_GATEWAY_INFERENCE_SCOPE)
    ) {
      return credentialError(403, 'credential_access_denied');
    }
    if (requestedOrg !== undefined) {
      if (target.kind !== 'pat') {
        return credentialError(403, 'credential_access_denied');
      }
      if (hasSandboxScope) {
        const allowlist = readSandboxV1Allowlist(SANDBOX_V1_ENABLED_IDS);
        if (!sandboxV1AllowlistAdmits(allowlist, session.userId, requestedOrg)) {
          return credentialError(403, 'credential_access_denied');
        }
      }
      const rows = await loadEffectiveMembershipRowsWithOrganization(session.userId, requestedOrg);
      if (rows.length === 0) return credentialError(403, 'credential_access_denied');
      expectedOrg = requestedOrg;
    } else if (target.kind === 'pat') {
      if (session.personalAccountDisabled) {
        return credentialError(403, 'credential_access_denied');
      }
      if (hasSandboxScope && !sandboxV1Enabled(session.userId)) {
        console.error(
          JSON.stringify({
            event: 'web.uts_bff.sandbox_pat_refused',
            reason: 'sandbox_v1_not_enabled',
          })
        );
        return credentialError(403, 'credential_access_denied');
      }
    }
    const { scope: _s, scopes: _ss, org: _org, ...baseInput } = input.data;
    const orgField = requestedOrg === undefined ? {} : { org: requestedOrg };
    const payload =
      target.kind === 'pat'
        ? expectedScopes.length === 1
          ? { ...baseInput, ...orgField, scope: expectedScopes[0] }
          : { ...baseInput, ...orgField, scopes: expectedScopes }
        : { ...baseInput, ...orgField, scope: expectedScopes[0] };
    const schema =
      target.kind === 'pat'
        ? CreatePatRequestSchema
        : CreateBotKeyRequestSchema.extend({
            bot_user_id: CreateBotKeyRequestSchema.shape.bot_user_id.unwrap(),
          });
    const parsed = schema.safeParse(payload);
    if (!parsed.success) return credentialError(400, 'invalid_credential');
    body = JSON.stringify(parsed.data);
  }

  const tokenTarget: AccountTokenTarget =
    target.kind === 'pat'
      ? { scope: UTS_PATS_MANAGE_SCOPE, ...(expectedOrg === null ? {} : { org: expectedOrg }) }
      : { scope: UTS_BOT_KEYS_MANAGE_SCOPE, org: target.orgId };
  const minted = await mintCredentialToken(session, tokenTarget, expectedOrg);
  if (!minted.ok) return minted.response;

  const endpoint =
    target.kind === 'pat' ? UTS_PATS_PATH : `${UTS_ORGS_PATH}/${target.orgId}/bot-keys`;
  const suffix =
    'id' in operation
      ? `/${operation.id}${operation.action === 'keep' ? '/keep' : ''}`
      : botUserId === undefined
        ? ''
        : `?bot_user_id=${encodeURIComponent(botUserId)}`;
  try {
    const response = await accountApiRequest(
      session.setup.issuer,
      `${endpoint}${suffix}`,
      minted.token,
      {
        method:
          operation.action === 'list' ? 'GET' : operation.action === 'revoke' ? 'DELETE' : 'POST',
        body,
      }
    );
    const answer = await accountAnswer(response, target, operation, expectedScopes, expectedOrg);
    if (answer.ok && (operation.action === 'create' || operation.action === 'list')) {
      const changed = await stillCurrent(session);
      if (changed !== null) return changed;
    }
    return answer;
  } catch {
    return unavailable();
  }
}

type OidcPolicyOperation = { action: 'list' | 'create' } | { action: 'revoke'; id: string };

export async function manageOrgOidcPolicies(
  request: Request,
  orgId: string,
  operation: OidcPolicyOperation
): Promise<Response> {
  if (!UUID.safeParse(orgId).success) {
    return credentialError(404, 'not_found');
  }
  if (operation.action === 'revoke' && !UUID.safeParse(operation.id).success) {
    return credentialError(404, 'not_found');
  }
  let botUserId: string | undefined;
  if (operation.action === 'list') {
    const raw = new URL(request.url).searchParams.get('bot_user_id');
    if (raw !== null) {
      const parsed = StoredServiceAccountUserIdSchema.safeParse(raw);
      if (!parsed.success) return credentialError(400, 'invalid_credential');
      botUserId = parsed.data;
    }
  }
  const verified = await verifiedCardSession(
    request,
    operation.action === 'list' ? 'read' : 'write'
  );
  if (!verified.ok) return verified.response;
  const { session } = verified;

  const memberships = await loadEffectiveMembershipRowsWithOrganization(session.userId, orgId);
  if (!canManageOrganization(effectiveMembershipRole(memberships) ?? undefined)) {
    return credentialError(403, 'credential_access_denied');
  }

  let body: string | undefined;
  if (operation.action === 'create') {
    const raw = await boundedJson(request.body, CREATE_BODY_BYTES);
    const parsed = CreateOidcTrustPolicyRequestSchema.safeParse(raw);
    if (!parsed.success) return credentialError(400, 'invalid_credential');
    body = JSON.stringify(parsed.data);
  }

  const minted = await mintCredentialToken(
    session,
    { scope: UTS_BOT_KEYS_MANAGE_SCOPE, org: orgId },
    orgId
  );
  if (!minted.ok) return minted.response;

  const suffix =
    operation.action === 'revoke'
      ? `/${operation.id}`
      : botUserId === undefined
        ? ''
        : `?bot_user_id=${encodeURIComponent(botUserId)}`;
  try {
    const response = await fetch(
      `${session.setup.issuer}${UTS_ORGS_PATH}/${orgId}/oidc-policies${suffix}`,
      {
        method:
          operation.action === 'list' ? 'GET' : operation.action === 'revoke' ? 'DELETE' : 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body,
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(ACCOUNT_API_TIMEOUT_MS),
      }
    );
    if (operation.action === 'revoke' && response.status === 204) {
      void response.body?.cancel().catch(() => undefined);
      return browserSessionResponse({ status: 204 });
    }
    if (!response.ok) {
      return serviceErrorAnswer(response, status =>
        status === 400 ? credentialError(400, 'invalid_credential') : null
      );
    }
    const json = await boundedJson(response.body, ACCOUNT_RESPONSE_BYTES);
    if (operation.action === 'list' && response.status === 200) {
      const parsed = OidcTrustPolicyListSchema.safeParse(json);
      if (!parsed.success) return unavailable();
      const changed = await stillCurrent(session);
      if (changed !== null) return changed;
      return browserSessionResponse({ status: 200, json: parsed.data });
    }
    if (operation.action === 'create' && response.status === 201) {
      const parsed = OidcTrustPolicySummarySchema.safeParse(json);
      if (!parsed.success) return unavailable();
      const changed = await stillCurrent(session);
      if (changed !== null) return changed;
      return browserSessionResponse({ status: 201, json: parsed.data });
    }
    return unavailable();
  } catch {
    return unavailable();
  }
}

type DeviceOperation = { action: 'list' } | { action: 'revoke'; id: string };

type RenderListOptions = {
  userId: string;
  auth: CredentialIssuanceAuth;
  sessionRef: string | null;
  cookieHeader: string | null;
  signal?: AbortSignal;
};

/**
 * The render-time twin of `verifiedCardSession`: the request's already-resolved auth must be the
 * account's live UTS session for `sessionRef`, and its browser authority must still be current.
 */
async function renderCardSession({
  userId,
  auth,
  sessionRef,
  cookieHeader,
  signal,
}: RenderListOptions): Promise<VerifiedCardSession | null> {
  if (signal?.aborted) return null;
  if (sessionRef === null) return null;
  const setup = existingBrowserSessionSetup();
  if (setup === null) return null;
  if (
    auth.user?.id !== userId ||
    auth.browserSessionFamily !== 'uts' ||
    auth.webSessionId === undefined
  ) {
    return null;
  }
  const session = auth.utsBrowserSession;
  if (!isLiveRequestSession(session)) return null;
  if (sessionRef !== credentialSessionRef(session.generation)) return null;

  const verified: VerifiedCardSession = {
    setup,
    session,
    userId,
    webSessionId: auth.webSessionId,
    cookieHeader,
    selectedGeneration: session.generation,
  };
  if ((await stillCurrent(verified)) !== null) return null;
  return signal?.aborted ? null : verified;
}

async function stillCurrentForRender(
  verified: VerifiedCardSession,
  signal: AbortSignal | undefined
): Promise<boolean> {
  if (signal?.aborted) return false;
  if ((await stillCurrent(verified)) !== null) return false;
  return signal?.aborted !== true;
}

export type SignedInDeviceListForRender =
  | { status: 'empty' }
  | { status: 'ready'; devices: DeviceGrant[] };

/**
 * Lists the signed-in devices for server rendering, using the request's already-resolved auth.
 * It enforces the same session liveness and pre/post browser-authority generation checks as
 * `manageDeviceGrants`, and returns null for any refusal or failure so only successful lists are
 * ever seeded into the query cache.
 */
export async function listSignedInDevicesForRender({
  userId,
  auth,
  sessionRef,
  cookieHeader,
  signal,
}: RenderListOptions): Promise<SignedInDeviceListForRender | null> {
  const verified = await renderCardSession({ userId, auth, sessionRef, cookieHeader, signal });
  if (verified === null) return null;

  const { setup, session } = verified;
  const listed =
    signal === undefined
      ? await setup.client.listDevices(session.handle)
      : await setup.client.listDevices(session.handle, signal);
  if (signal?.aborted || listed.kind !== 'ok') return null;
  if (!(await stillCurrentForRender(verified, signal))) return null;

  return listed.value.length === 0
    ? { status: 'empty' }
    : { status: 'ready', devices: listed.value };
}

/**
 * Lists the personal access tokens for server rendering, using the request's already-resolved
 * auth. It enforces the same session liveness, pre-mint and post-list browser-authority checks as
 * the `/api/account/pats` list, and returns null for any refusal or failure so the card only ever
 * starts from a successful list.
 */
export async function listPatsForRender(
  options: RenderListOptions
): Promise<CredentialRow[] | null> {
  const { signal } = options;
  const verified = await renderCardSession(options);
  if (verified === null) return null;

  const minted = await mintCredentialToken(
    verified,
    { scope: UTS_PATS_MANAGE_SCOPE },
    null,
    signal
  );
  if (!minted.ok || signal?.aborted) return null;

  let keys: CredentialRow[] | null;
  try {
    const response = await accountApiRequest(verified.setup.issuer, UTS_PATS_PATH, minted.token, {
      method: 'GET',
      signal,
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    keys = patListRows(await boundedJson(response.body, ACCOUNT_RESPONSE_BYTES));
  } catch {
    return null;
  }
  if (keys === null || signal?.aborted) return null;
  return (await stillCurrentForRender(verified, signal)) ? keys : null;
}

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
    const listed = await session.setup.client.listDevices(session.session.handle);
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

  const revoked = await session.setup.client.revokeDevice(session.session.handle, operation.id);
  if (revoked.kind === 'invalid_session') return staleSession();
  if (revoked.kind === 'retryable') return unavailable(revoked.retryAfterSeconds);
  if (revoked.kind !== 'ok') {
    return revoked.httpStatus === 404
      ? unavailable()
      : credentialError(502, 'credentials_invalid_response');
  }
  return browserSessionResponse({ status: 204 });
}
