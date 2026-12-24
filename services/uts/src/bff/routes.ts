import {
  BFF_ATTRIBUTION_RESOURCE_SCOPES,
  BFF_ORG_RESOURCE_SCOPES,
  BrowserInheritedMembershipSchema,
  type BrowserInheritedMembership,
  BrowserReadProxyMintTargetSchema,
  type BrowserReadProxyMintTarget,
  BrowserRecoveryClearTargetSchema,
  type BrowserRecoveryClearTarget,
  BrowserSecretCrudWriteTargetSchema,
  type BrowserSecretCrudWriteTarget,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  hasInteractiveBrowserSignIn,
  isPersonalRuntimeControlScope,
  type TicketResponse,
  STS_SECRET_CRUD_APPROVE_SCOPE,
  STS_SECRET_CRUD_SCOPE,
  UTS_BROWSER_CONFIRMATION_CODE_PARAM,
  UTS_BROWSER_DECISION_BINDING_PARAM,
  UTS_BROWSER_INHERITED_MEMBERSHIP_PARAM,
  UTS_BROWSER_READ_PROXY_MINT_PARAM,
  UTS_BROWSER_RECOVERY_CLEAR_PARAM,
  UTS_BROWSER_REVOKE_KID_PARAM,
  UTS_BROWSER_SECRET_CRUD_WRITE_PARAM,
  UTS_BROWSER_SESSION_DEADLINE_PARAM,
  UTS_BROWSER_SESSION_END_ALL_PATH,
  UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER,
  UTS_BROWSER_SESSION_END_PATH,
  UTS_BROWSER_METHOD_ADD_DEFAULT_RETURN_PATH,
  UTS_BROWSER_METHOD_ADD_PROVIDER_PARAM,
  UTS_BROWSER_METHOD_ADD_RETURN_PATH_PARAM,
  UTS_BROWSER_SESSION_METHOD_ADD_PATH,
  UTS_BROWSER_SESSION_READ_PATH,
  UTS_BROWSER_SESSION_TICKET_PATH,
  UTS_BROWSER_SESSION_TOKEN_PATH,
  UTS_DEVICE_REVOKE_PATH,
  UTS_DEVICE_LIST_PATH,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_LINK_HANDOFF_PARAM,
  UTS_RESOURCE_ORIGINS,
  UTS_TICKET_LIFETIME_SECONDS,
  UtsOAuthProviderSchema,
  UtsScopeSchema,
  UtsTicketPurposeSchema,
  UtsTicketResourceSchema,
  UtsSignerKidSchema,
  parsePreviewTicketResource,
  resourceOriginOf,
  ticketMappingOfScope,
  utsAppReturnPath,
  utsProviderStartPath,
} from '@kilocode/uts-contracts';

import { z } from 'zod';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { type Params, readForm } from '../oauth/params';
import { signMinted, type SignedMint } from '../oauth/token-endpoint';
import { jsonResponse } from '../responses';
import type { FeedEntry } from '../revocation/entries';
import { accountOnlyRefusal, clientScopeRefusal, orgScopeRefusal } from '../scopes/policy';
import { sealLinkHandoff } from '../signin/link-handoff';
import { randomCredential, sha256 } from '../token/credentials';
import { type JtiUse, authenticateBrowserSessionCall } from './client-auth';
import { type WebClientDeps, WEB_MINT_CLIENT } from './deps';

import {
  accountHeld,
  invalidClient,
  invalidSession,
  orgDenied,
  sessionFields,
  stepUpRequired,
} from './responses';
import type { HandleInput, MintInput } from './store';

/**
 * The browser-session API of the web BFF (design 5.3, 5.5): `read`, `token`, `tickets`,
 * `method-add`, `end` and `end-all` under `/account/browser-sessions/`, plus
 * `/account/devices/{list,revoke}`. Each is a form POST with the `kilo-web` client assertion for
 * the issuer and the session handle, and runs inside a bounded identity-store transaction. The
 * session snapshot statement records the assertion's `jti` for snapshot-based calls; revoking
 * calls record it with a separate insert. A handle is counted
 * against its per-isolate allowance before the store transaction (src/bff/limits.ts). The revoking
 * calls answer 200 only once a feed object that vouches for its list took the entries, else 503
 * with `Retry-After`; a repeat returns the entries still in the feed, so the retry publishes them.
 * An org-bound `token` needs a live membership whose effective role permits the scope and, where
 * the organization requires SSO, a stored session SSO proof matching the organization's live
 * authority.
 */

const BROWSER_SESSION_PATHS = [
  UTS_BROWSER_SESSION_READ_PATH,
  UTS_BROWSER_SESSION_TOKEN_PATH,
  UTS_BROWSER_SESSION_TICKET_PATH,
  UTS_BROWSER_SESSION_METHOD_ADD_PATH,
  UTS_BROWSER_SESSION_END_PATH,
  UTS_BROWSER_SESSION_END_ALL_PATH,
  UTS_DEVICE_REVOKE_PATH,
  UTS_DEVICE_LIST_PATH,
] as const;
type BrowserSessionPath = (typeof BROWSER_SESSION_PATHS)[number];

export function isBrowserSessionPath(pathname: string): pathname is BrowserSessionPath {
  return BROWSER_SESSION_PATHS.some(path => path === pathname);
}

/** A verified call: its handle's hash and the assertion the statement records. */
type Caller = { handleHash: Uint8Array; assertion: JtiUse };

/** Answers 200 with `body` once the entries are in a vouching feed object, else 503. */
async function afterPublish(
  deps: WebClientDeps,
  entries: readonly FeedEntry[],
  body: Record<string, unknown>,
  headers?: Record<string, string>
): Promise<Response> {
  const published = await deps.publish(entries);
  return published === 'published' ? jsonResponse(body, 200, headers) : temporarilyUnavailable();
}

const SidSchema = z.uuid();
const OrgSchema = z.uuid();

/** The one `org` parameter, or null; `repeated` and a malformed value are refused. */
function orgOf(params: Params): { ok: true; orgId: string | null } | { ok: false } {
  const param = params.one('org');
  if (param.status === 'absent') return { ok: true, orgId: null };
  if (param.status === 'repeated') return { ok: false };
  const parsed = OrgSchema.safeParse(param.value);
  return parsed.success ? { ok: true, orgId: parsed.data } : { ok: false };
}

const InheritedMembershipSchema = z
  .string()
  .transform((value, context): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      context.addIssue({ code: 'custom', message: 'invalid inherited membership' });
      return z.NEVER;
    }
  })
  .pipe(BrowserInheritedMembershipSchema);
const inheritedMembershipScopes = new Set<string>([
  ...BFF_ORG_RESOURCE_SCOPES,
  ...BFF_ATTRIBUTION_RESOURCE_SCOPES,
]);
const RecoveryClearTargetSchema = z
  .string()
  .transform((value, context): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      context.addIssue({ code: 'custom', message: 'invalid recovery clear target' });
      return z.NEVER;
    }
  })
  .pipe(BrowserRecoveryClearTargetSchema);
const SecretCrudWriteTargetSchema = z
  .string()
  .transform((value, context): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      context.addIssue({ code: 'custom', message: 'invalid secret crud write target' });
      return z.NEVER;
    }
  })
  .pipe(BrowserSecretCrudWriteTargetSchema);
const ReadProxyMintTargetSchema = z
  .string()
  .transform((value, context): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      context.addIssue({ code: 'custom', message: 'invalid read proxy mint target' });
      return z.NEVER;
    }
  })
  .pipe(BrowserReadProxyMintTargetSchema);

/**
 * The answer to a statement that refused the call. A prepared hold that masks an active account
 * answers its own 503 so a caller can tell a deliberate hold from a generic upstream outage and
 * never serve a stale cached `active` over it; a retry after the hold aborts succeeds.
 */
function refusal(
  outcome:
    | 'assertion_replay'
    | 'invalid_session'
    | 'org_denied'
    | 'step_up_required'
    | 'staff_required'
    | 'temporarily_unavailable'
): Response {
  if (outcome === 'assertion_replay') return invalidClient();
  if (outcome === 'invalid_session') return invalidSession();
  if (outcome === 'org_denied' || outcome === 'staff_required') return orgDenied();
  if (outcome === 'temporarily_unavailable') {
    return accountHeld();
  }
  return stepUpRequired();
}

/**
 * A confirmation-backed mint whose atomic redemption found the single-use confirmation already
 * taken by a concurrent request (or expired while signing): the signed token is discarded.
 */
function confirmationUnavailable(): Response {
  return oauthError(
    'insufficient_user_authentication',
    403,
    'the approval confirmation is no longer available'
  );
}

/** The 200 token payload of a signed browser-session mint. */
function mintedTokenResponse(signed: SignedMint, deadlineSeconds?: number): Response {
  const [claims] = signed.claims;
  return jsonResponse(
    {
      access_token: signed.tokens[0],
      token_type: 'Bearer',
      expires_in: claims.exp - Math.ceil(signed.nowMs / 1000),
      ...(deadlineSeconds === undefined ? {} : { session_deadline: deadlineSeconds }),
      scope: claims.scope,
    },
    200,
    { Pragma: 'no-cache' }
  );
}

async function mintSessionToken(
  params: Params,
  deps: WebClientDeps,
  input: HandleInput
): Promise<Response> {
  const scopeParam = params.one('scope');
  const resourceParam = params.one('resource');
  if (scopeParam.status !== 'present' || resourceParam.status !== 'present') {
    return oauthError('invalid_request', 400, 'scope and resource are required once');
  }
  const deadlineParam = params.one(UTS_BROWSER_SESSION_DEADLINE_PARAM);
  if (
    deadlineParam.status === 'repeated' ||
    (deadlineParam.status === 'present' && deadlineParam.value !== 'true')
  ) {
    return oauthError('invalid_request', 400, 'include_session_deadline must be true once');
  }
  const org = orgOf(params);
  if (!org.ok) return oauthError('invalid_request', 400, 'org must be one organization id');
  const orgId = org.orgId;
  const scope = UtsScopeSchema.safeParse(scopeParam.value);
  const client = WEB_MINT_CLIENT;
  const entry = scope.success ? deps.scopes(scope.data) : null;
  if (
    !scope.success ||
    entry === null ||
    clientScopeRefusal([scope.data], client, deps.scopes) !== null
  ) {
    return oauthError('invalid_scope', 400, 'the scope is not registered for this client');
  }
  // An account-only scope acts for the account alone; an org-bound token would be unusable.
  if (accountOnlyRefusal([scope.data], orgId, deps.scopes) !== null) {
    return oauthError('invalid_scope', 400, 'this scope is account-only');
  }
  // Without an organization no scope that needs one can pass (design 5.8), and a personal-only
  // scope cannot be bound to one.
  if (orgScopeRefusal([scope.data], orgId, undefined, deps.scopes) !== null) {
    return oauthError(
      'invalid_scope',
      400,
      entry.requiresOrgClaim && orgId === null
        ? 'this scope needs an organization'
        : 'this scope is personal only'
    );
  }
  const control = isPersonalRuntimeControlScope(scope.data);
  const cloudSession = params.one('cloud_session');
  if (
    control
      ? cloudSession.status !== 'present' ||
        cloudSession.value.length === 0 ||
        cloudSession.value.length > 255
      : cloudSession.status !== 'absent'
  ) {
    return oauthError('invalid_request', 400, 'cloud_session must name the control target');
  }
  const origins = UTS_RESOURCE_ORIGINS[deps.config.environment];
  if (
    !Object.hasOwn(origins, resourceParam.value) ||
    origins[resourceParam.value] !== entry.audience
  ) {
    return oauthError('invalid_target', 400, "resource must be the scope's service origin");
  }
  let inheritedMembership: BrowserInheritedMembership | undefined;
  const membershipParam = params.one(UTS_BROWSER_INHERITED_MEMBERSHIP_PARAM);
  if (membershipParam.status !== 'absent') {
    const parsed =
      membershipParam.status === 'present'
        ? InheritedMembershipSchema.safeParse(membershipParam.value)
        : null;
    if (!parsed?.success || orgId === null || !inheritedMembershipScopes.has(scope.data)) {
      return oauthError(
        'invalid_request',
        400,
        'inherited membership needs an organization resource scope'
      );
    }
    inheritedMembership = parsed.data;
  }
  // The approve scope redeems a UTS-origin WebAuthn confirmation code instead: a
  // caller-supplied decision binding is never accepted at this endpoint.
  if (params.one(UTS_BROWSER_DECISION_BINDING_PARAM).status !== 'absent') {
    return oauthError('invalid_request', 400, 'a decision binding is never caller-supplied');
  }
  let confirmationCodeHash: Uint8Array | undefined;
  const codeParam = params.one(UTS_BROWSER_CONFIRMATION_CODE_PARAM);
  if (scope.data === STS_SECRET_CRUD_APPROVE_SCOPE) {
    if (
      codeParam.status !== 'present' ||
      typeof codeParam.value !== 'string' ||
      codeParam.value.length === 0 ||
      codeParam.value.length > 255
    ) {
      return oauthError(
        'invalid_request',
        400,
        'the secret-crud approve scope needs a confirmation code'
      );
    }
    confirmationCodeHash = await sha256(codeParam.value);
  } else if (codeParam.status !== 'absent') {
    return oauthError('invalid_request', 400, 'a confirmation code names no other scope');
  }
  let revokeKid: string | undefined;
  const revokeKidParam = params.one(UTS_BROWSER_REVOKE_KID_PARAM);
  if (scope.data === UTS_KEYS_REVOKE_KID_SCOPE) {
    if (revokeKidParam.status !== 'present' || typeof revokeKidParam.value !== 'string') {
      return oauthError('invalid_request', 400, 'revoke_kid must be one signing key id');
    }
    const parsedKid = UtsSignerKidSchema.safeParse(revokeKidParam.value);
    if (!parsedKid.success || parsedKid.data !== revokeKidParam.value.trim()) {
      return oauthError('invalid_request', 400, 'revoke_kid must be one signing key id');
    }
    revokeKid = parsedKid.data;
  } else if (revokeKidParam.status !== 'absent') {
    return oauthError('invalid_request', 400, 'revoke_kid names no other scope');
  }
  let recoveryClear: BrowserRecoveryClearTarget | undefined;
  const recoveryClearParam = params.one(UTS_BROWSER_RECOVERY_CLEAR_PARAM);
  if (scope.data === UTS_RECOVERY_CLEAR_SCOPE) {
    if (recoveryClearParam.status !== 'present' || typeof recoveryClearParam.value !== 'string') {
      return oauthError(
        'invalid_request',
        400,
        'recovery_clear must name one subject and operation id'
      );
    }
    const parsedTarget = RecoveryClearTargetSchema.safeParse(recoveryClearParam.value);
    if (!parsedTarget.success) {
      return oauthError(
        'invalid_request',
        400,
        'recovery_clear must name one subject and operation id'
      );
    }
    recoveryClear = parsedTarget.data;
  } else if (recoveryClearParam.status !== 'absent') {
    return oauthError('invalid_request', 400, 'recovery_clear names no other scope');
  }
  let readProxyMint: BrowserReadProxyMintTarget | undefined;
  const readProxyMintParam = params.one(UTS_BROWSER_READ_PROXY_MINT_PARAM);
  if (readProxyMintParam.status !== 'absent') {
    if (scope.data !== INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE) {
      return oauthError('invalid_request', 400, 'read_proxy_mint names no other scope');
    }
    if (readProxyMintParam.status !== 'present' || typeof readProxyMintParam.value !== 'string') {
      return oauthError(
        'invalid_request',
        400,
        'read_proxy_mint must name one service, ttl_days and params_hash'
      );
    }
    const parsedTarget = ReadProxyMintTargetSchema.safeParse(readProxyMintParam.value);
    if (!parsedTarget.success) {
      return oauthError(
        'invalid_request',
        400,
        'read_proxy_mint must name one service, ttl_days and params_hash'
      );
    }
    readProxyMint = parsedTarget.data;
  }
  let secretCrudWrite: BrowserSecretCrudWriteTarget | undefined;
  const secretCrudWriteParam = params.one(UTS_BROWSER_SECRET_CRUD_WRITE_PARAM);
  if (secretCrudWriteParam.status !== 'absent') {
    if (scope.data !== STS_SECRET_CRUD_SCOPE) {
      return oauthError('invalid_request', 400, 'secret_crud_write names no other scope');
    }
    if (
      secretCrudWriteParam.status !== 'present' ||
      typeof secretCrudWriteParam.value !== 'string'
    ) {
      return oauthError(
        'invalid_request',
        400,
        'secret_crud_write must name one request id and value sha256'
      );
    }
    const parsedTarget = SecretCrudWriteTargetSchema.safeParse(secretCrudWriteParam.value);
    if (!parsedTarget.success) {
      return oauthError(
        'invalid_request',
        400,
        'secret_crud_write must name one request id and value sha256'
      );
    }
    secretCrudWrite = parsedTarget.data;
  }
  const mintInput: MintInput = {
    ...input,
    scope: scope.data,
    stepUp: entry.stepUp,
    orgId,
    ...(inheritedMembership === undefined ? {} : { inheritedMembership }),
    ...(confirmationCodeHash === undefined ? {} : { confirmationCodeHash }),
    ...(revokeKid === undefined ? {} : { revokeKid }),
    ...(recoveryClear === undefined ? {} : { recoveryClear }),
    ...(secretCrudWrite === undefined ? {} : { secretCrudWrite }),
    ...(readProxyMint === undefined ? {} : { readProxyMint }),
    ...(entry.subjects.kind === 'staff'
      ? { staff: { accountIds: deps.config.staffAccountIds ?? new Set<string>() } }
      : {}),
  };
  if (confirmationCodeHash !== undefined) {
    // The approval mint signs before consuming the single-use confirmation: the read-only
    // preflight leaves the confirmation and client assertion reusable if the signer is down.
    const prepared = await deps.sessions(sessions => sessions.prepareMint(mintInput));
    if (prepared.outcome !== 'prepared') return refusal(prepared.outcome);
    if (control && !hasInteractiveBrowserSignIn(prepared.amr)) {
      return oauthError('invalid_grant', 400, 'runtime control needs interactive sign-in');
    }
    const deadlineSeconds = Math.floor(prepared.sessionDeadline.getTime() / 1000);
    const signed = await signMinted(deps, client, prepared.sessionId, prepared, {
      now: deps.now,
      issuedAtSeconds: Math.floor(prepared.mintTime.getTime() / 1000),
      deadlineSeconds,
      ended: invalidSession,
      ...(cloudSession.status === 'present' ? { cloudSession: cloudSession.value } : {}),
    });
    if (signed instanceof Response) return signed;
    // Only an atomic redemption after signing delivers a token; concurrent losers discard their
    // already-signed JWT and answer insufficient_user_authentication.
    const finalized = await deps.sessions(sessions =>
      sessions.mint({ ...mintInput, tokenId: prepared.tokenIds[0] })
    );
    if (finalized.outcome !== 'issued') {
      return finalized.outcome === 'step_up_required'
        ? confirmationUnavailable()
        : refusal(finalized.outcome);
    }
    return mintedTokenResponse(
      signed,
      deadlineParam.status === 'present' ? deadlineSeconds : undefined
    );
  }
  const result = await deps.sessions(sessions => sessions.mint(mintInput));
  if (result.outcome !== 'issued') return refusal(result.outcome);
  if (control && !hasInteractiveBrowserSignIn(result.amr)) {
    return oauthError('invalid_grant', 400, 'runtime control needs interactive sign-in');
  }
  const deadlineSeconds = Math.floor(result.sessionDeadline.getTime() / 1000);
  const signed = await signMinted(deps, client, result.sessionId, result, {
    now: deps.now,
    issuedAtSeconds: Math.floor(result.mintTime.getTime() / 1000),
    deadlineSeconds,
    ended: invalidSession,
    ...(cloudSession.status === 'present' ? { cloudSession: cloudSession.value } : {}),
  });
  if (signed instanceof Response) return signed;
  return mintedTokenResponse(
    signed,
    deadlineParam.status === 'present' ? deadlineSeconds : undefined
  );
}

/**
 * A one-time ticket from the live browser session (contract C3). `UTS_TICKET_SCOPE_MAPPING` alone
 * admits the scope and picks the purpose and audience; the scope registry is not consulted, so no
 * bearer scope mints a ticket and no ticket scope mints a bearer. The resource must be that
 * audience and the scope's service must run in this environment. The organization, SSO and role
 * checks are the statement's. The ticket names the session, so ending it fails the redemption.
 */
async function mintSessionTicket(
  params: Params,
  deps: WebClientDeps,
  input: HandleInput
): Promise<Response> {
  const scopeParam = params.one('scope');
  const resourceParam = params.one('resource');
  const purposeParam = params.one('purpose');
  if (
    scopeParam.status !== 'present' ||
    resourceParam.status !== 'present' ||
    purposeParam.status !== 'present'
  ) {
    return oauthError('invalid_request', 400, 'scope, resource and purpose are required once');
  }
  const mapping = UtsScopeSchema.safeParse(scopeParam.value).success
    ? ticketMappingOfScope(scopeParam.value)
    : null;
  if (mapping === null) return oauthError('invalid_scope', 400, 'the scope mints no ticket');
  const purpose = UtsTicketPurposeSchema.safeParse(purposeParam.value);
  if (!purpose.success || purpose.data !== mapping.purpose) {
    return oauthError('invalid_request', 400, "purpose is not the scope's ticket purpose");
  }
  if (resourceParam.value !== mapping.audience) {
    return oauthError('invalid_target', 400, "resource is not the scope's ticket audience");
  }
  if (resourceOriginOf(deps.config.environment, mapping.service) === null) {
    return oauthError('invalid_target', 400, "the scope's service is not in this environment");
  }
  const org = orgOf(params);
  if (!org.ok) return oauthError('invalid_request', 400, 'org must be one organization id');
  const resourceIdParam = params.one('resource_id');
  if (resourceIdParam.status === 'repeated') {
    return oauthError('invalid_request', 400, 'resource_id repeats');
  }
  const resource =
    resourceIdParam.status === 'present'
      ? UtsTicketResourceSchema.safeParse(resourceIdParam.value)
      : null;
  if (resource !== null && !resource.success) {
    return oauthError('invalid_request', 400, 'resource_id is malformed');
  }
  if (
    mapping.purpose === 'preview' &&
    (!resource?.success || parsePreviewTicketResource(resource.data) === null)
  ) {
    return oauthError('invalid_request', 400, 'the preview target and port are required');
  }
  const ticket = randomCredential();
  const ticketHash = await sha256(ticket);
  const result = await deps.sessions(sessions =>
    sessions.issueTicket({
      ...input,
      ticketHash,
      purpose: mapping.purpose,
      audience: mapping.audience,
      resource: resource?.data ?? null,
      scope: scopeParam.value,
      orgId: org.orgId,
    })
  );
  if (result.outcome !== 'issued') return refusal(result.outcome);
  // The stored expiry may be shorter than 60 seconds when the session ends sooner.
  const expiresIn = Math.floor((result.expiresAt.getTime() - deps.now()) / 1000);
  // No full second remains: the stored ticket is unusable, and a retry mints a fresh one.
  if (expiresIn < 1) return temporarilyUnavailable();
  const body: TicketResponse = {
    ticket,
    expires_in: Math.min(UTS_TICKET_LIFETIME_SECONDS, expiresIn),
    purpose: mapping.purpose,
    audience: mapping.audience,
  };
  return jsonResponse(body, 200, { Pragma: 'no-cache' });
}

/**
 * A `kilo-web` link start: opens the Tier A `method_add` pass of the live session the handle names
 * and answers the issuer's provider start URL with a 120-second sealed handoff bound to that pass,
 * session, account, provider and app return page. The seal key is read before the statement, so a
 * missing key never spends the assertion or leaves an unusable pass.
 */
async function startMethodAdd(
  params: Params,
  deps: WebClientDeps,
  input: HandleInput
): Promise<Response> {
  const providerParam = params.one(UTS_BROWSER_METHOD_ADD_PROVIDER_PARAM);
  const provider =
    providerParam.status === 'present'
      ? UtsOAuthProviderSchema.safeParse(providerParam.value)
      : null;
  if (provider === null || !provider.success) {
    return oauthError('invalid_request', 400, 'provider must name one OAuth provider');
  }
  const returnParam = params.one(UTS_BROWSER_METHOD_ADD_RETURN_PATH_PARAM);
  if (returnParam.status === 'repeated') {
    return oauthError('invalid_request', 400, 'return_path repeats');
  }
  const returnPath =
    returnParam.status === 'present'
      ? utsAppReturnPath(returnParam.value)
      : UTS_BROWSER_METHOD_ADD_DEFAULT_RETURN_PATH;
  if (returnPath === null) {
    return oauthError('invalid_request', 400, 'return_path must be a relative app page');
  }
  const sealKey = await deps.sealKey?.();
  if (sealKey === undefined) {
    return oauthError('invalid_request', 404, 'method add is not served here');
  }
  if (sealKey.status === 'unavailable') return temporarilyUnavailable();
  const result = await deps.sessions(sessions =>
    sessions.openMethodAdd({ ...input, provider: provider.data })
  );
  if (result.outcome !== 'opened') return refusal(result.outcome);
  const handoff = await sealLinkHandoff(
    sealKey.key,
    {
      gatePassId: result.gatePassId,
      sessionId: result.sessionId,
      accountId: result.accountId,
      provider: provider.data,
      returnPath,
    },
    deps.now()
  );
  const start = new URL(utsProviderStartPath(provider.data), deps.config.endpoints.issuer);
  start.searchParams.set('intent', 'link');
  start.searchParams.set(UTS_LINK_HANDOFF_PARAM, handoff.sealed);
  start.searchParams.set('return_to', returnPath);
  const expiresAtMs = Math.min(handoff.expiresAtMs, result.expiresAt.getTime());
  return jsonResponse(
    {
      gate_pass: result.gatePassId,
      link_start_url: start.toString(),
      expires_at: Math.floor(expiresAtMs / 1000),
    },
    200,
    { Pragma: 'no-cache' }
  );
}

async function serve(
  path: BrowserSessionPath,
  params: Params,
  deps: WebClientDeps,
  caller: Caller
): Promise<Response> {
  const input: HandleInput = { environment: deps.config.environment, ...caller };
  switch (path) {
    case UTS_BROWSER_SESSION_READ_PATH: {
      const result = await deps.sessions(sessions => sessions.read(caller));
      if (result.outcome !== 'active') return refusal(result.outcome);
      return jsonResponse({ status: 'active', ...sessionFields(result.session) }, 200);
    }
    case UTS_BROWSER_SESSION_TOKEN_PATH:
      return await mintSessionToken(params, deps, input);
    case UTS_BROWSER_SESSION_TICKET_PATH:
      return await mintSessionTicket(params, deps, input);
    case UTS_BROWSER_SESSION_METHOD_ADD_PATH:
      return await startMethodAdd(params, deps, input);
    case UTS_BROWSER_SESSION_END_PATH: {
      const result = await deps.sessions(sessions => sessions.end(input));
      if (result.outcome !== 'ended' && result.outcome !== 'already_ended') {
        return refusal(result.outcome);
      }
      return await afterPublish(
        deps,
        result.feedEntries,
        result.outcome === 'ended'
          ? { status: 'ended', session_id: result.sessionId }
          : { status: 'ended' }
      );
    }
    case UTS_BROWSER_SESSION_END_ALL_PATH: {
      const result = await deps.sessions(sessions => sessions.endAll(input));
      if (result.outcome !== 'ended') return refusal(result.outcome);
      return await afterPublish(
        deps,
        result.feedEntries,
        { status: 'ended', ended: result.ended },
        result.replayed ? { [UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER]: '1' } : undefined
      );
    }
    case UTS_DEVICE_REVOKE_PATH: {
      const sidParam = params.one('sid');
      const sid = sidParam.status === 'present' ? SidSchema.safeParse(sidParam.value) : null;
      if (sid === null || !sid.success) {
        return oauthError('invalid_request', 400, 'sid must name one device session or grant');
      }
      const result = await deps.sessions(sessions =>
        sessions.revokeDevice({ ...input, sid: sid.data })
      );
      if (result.outcome !== 'ended') return refusal(result.outcome);
      return await afterPublish(deps, result.feedEntries, { status: 'ended' });
    }
    case UTS_DEVICE_LIST_PATH: {
      const result = await deps.sessions(sessions => sessions.listDevices(input));
      if (result.outcome !== 'listed') return refusal(result.outcome);
      return jsonResponse({ devices: result.devices }, 200);
    }
  }
}

/** The response for a browser-session path, or null when `pathname` is not one. */
export async function handleBrowserSessionRequest(
  request: Request,
  pathname: string,
  deps: WebClientDeps
): Promise<Response | null> {
  if (!isBrowserSessionPath(pathname)) return null;
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  try {
    const form = await readForm(request);
    if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
    const nowMs = deps.now();
    const caller = await authenticateBrowserSessionCall(
      form.params,
      await deps.keys(),
      deps.config.endpoints.issuer,
      nowMs,
      deps.windows
    );
    if (caller instanceof Response) return caller;
    return await serve(pathname, form.params, deps, caller);
  } catch (error) {
    return failureResponse(error, 'browser_sessions');
  }
}
