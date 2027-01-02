import { Buffer } from 'node:buffer';
import {
  type BotKeyList,
  CreateBotKeyRequestSchema,
  CreateOidcTrustPolicyRequestSchema,
  type CreatedBotKey,
  type CreatedPat,
  CreatePatRequestSchema,
  type PatList,
  UTS_BOT_KEYS_MANAGE_SCOPE,
  UTS_BOT_KEY_FLAGGED_GRACE_DAYS,
  UTS_CREDENTIAL_CREATES_PER_HOUR,
  UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
  UTS_CREDENTIAL_LIVE_LIMIT,
  UTS_ORGS_PATH,
  UTS_PATS_MANAGE_SCOPE,
  UTS_PATS_PATH,
  audienceOfScope,
  isSandboxV1Scope,
  requestedPatScopes,
  sandboxV1AllowlistAdmits,
} from '@kilocode/uts-contracts';
import type { z } from 'zod';
import type { WaitUntil } from '../db/client';
import type { UtsConfig } from '../env';
import { gateRequiredResponse } from '../gates/challenge';
import type { CredentialNotice, CredentialNotices } from '../notices/credential';
import { failureResponse } from '../oauth/errors';
import { createSecret, lastFour, secretHash, type SecretKind } from '../pat/format';
import { readBoundedJsonResult } from '../request-body';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import { credentialScopeCheck } from '../scopes/policy';

import { type AccessTokenKeys, type AccountCaller, checkAccountBearer } from './bearer';
import {
  accountError,
  credentialInvalid,
  credentialMissing,
  dependencyUnavailable,
  dpopCredentialInvalid,
  insufficientScope,
  methodNotAllowed,
} from './responses';
import { windowRetryAfter } from '../windows';
import type { AccountAccess, RevokeBotKeyResult } from './store';

/**
 * Bounded per-account request quota, charged after the bearer check and before any primary
 * database work: one leaked or looping token cannot flood the identity store (admissions and
 * transactions) faster than this per isolate. Real account UI traffic is a handful of calls.
 */
const ACCOUNT_ROUTE_LIMIT_PER_MINUTE = 120;
const accountRouteWindows = new Map<string, { startedAt: number; count: number }>();

/** Seconds until the account's next route call, or null when it may proceed now. Exported for tests. */
export function chargeAccountRouteQuota(accountId: string, now = Date.now()): number | null {
  return windowRetryAfter(accountRouteWindows, ACCOUNT_ROUTE_LIMIT_PER_MINUTE, accountId, now);
}

/**
 * The account API for PATs, org bot keys, and OIDC trust policies (design 5.3, 5.5, 5.8, 5.11).
 * Every route takes a UTS access token for the `uts` audience with the route's scope and a `sid`.
 * PAT routes (`uts:pats.manage`) accept a token from the CLI, backed by a CLI grant and its device
 * session, or from the web BFF `kilo-web`, backed by the BFF's browser session. Bot-key and OIDC
 * policy routes (`uts:bot-keys.manage`) require an organization-bound web BFF `kilo-web` token
 * backed by a browser session; a CLI device session cannot reach them. Each PAT and bot-key action
 * checks the session its `sid` names for the token's subject inside its read or write statement,
 * so an ended session fails there at once; its writes record the audit row with the credential,
 * and the tier B gate runs for PAT create, bot-key create, bot-key keep, and OIDC policy create.
 * OIDC policy create and revoke validate the session inside their write transaction and write
 * audit rows; the OIDC policy list validates the session with a separate read-only query after
 * the org-admin admission read.
 *
 * | Route | Scope |
 * |---|---|
 * | `POST /account/pats`, `GET /account/pats`, `DELETE /account/pats/<id>` | `uts:pats.manage` |
 * | `POST`/`GET /account/orgs/<org>/bot-keys`, `DELETE .../<id>`, `POST .../<id>/keep` | `uts:bot-keys.manage`, as an owner or admin of `<org>` |
 * | `POST`/`GET /account/orgs/<org>/oidc-policies`, `DELETE .../oidc-policies/<id>` | `uts:bot-keys.manage`, as an owner or admin of `<org>` |
 *
 * A PAT or bot key value appears once, in the create answer, and never in a log or an audit row.
 */

export type AccountDeps = {
  config: UtsConfig;
  account: AccountAccess;
  /**
   * Runs work in the request's identity-store reuse scope so the replay write and the route's
   * own statements share one connection.
   */
  withStoreScope: <Result>(work: () => Promise<Result>) => Promise<Result>;
  /** Ends the reuse scope's held connection before an outbound call or a request body read. */
  releaseStore?: () => void;
  keys: AccessTokenKeys;
  notices: CredentialNotices | null;
  /** Writes a committed revoke's feed entries to the feed objects (src/revocation/publish.ts). */
  publish: FeedPublish;
  context: WaitUntil;
  nowSeconds: () => number;
};

/** A create body holds a name and a few short fields; a larger body is refused unread. */
const MAX_BODY_BYTES = 4 * 1024;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PAT_ITEM = new RegExp(`^${UTS_PATS_PATH}/(${UUID})$`);
const BOT_KEYS = new RegExp(`^${UTS_ORGS_PATH}/(${UUID})/bot-keys$`);
const BOT_KEY_ITEM = new RegExp(`^${UTS_ORGS_PATH}/(${UUID})/bot-keys/(${UUID})$`);
const BOT_KEY_KEEP = new RegExp(`^${UTS_ORGS_PATH}/(${UUID})/bot-keys/(${UUID})/keep$`);
const OIDC_POLICIES = new RegExp(`^${UTS_ORGS_PATH}/(${UUID})/oidc-policies$`);
const OIDC_POLICY_ITEM = new RegExp(`^${UTS_ORGS_PATH}/(${UUID})/oidc-policies/(${UUID})$`);

type Route =
  | { kind: 'pats' }
  | { kind: 'pat'; patId: string }
  | { kind: 'bot_keys'; orgId: string }
  | { kind: 'bot_key'; orgId: string; keyId: string }
  | { kind: 'bot_key_keep'; orgId: string; keyId: string }
  | { kind: 'oidc_policies'; orgId: string }
  | { kind: 'oidc_policy'; orgId: string; policyId: string };

/** Whether `pathname` names an account route, by the same matching `routeOf` answers with. */
export function isAccountPath(pathname: string): boolean {
  return routeOf(pathname) !== null;
}

function routeOf(pathname: string): Route | null {
  if (pathname === UTS_PATS_PATH) return { kind: 'pats' };
  const pat = PAT_ITEM.exec(pathname);
  if (pat !== null) return { kind: 'pat', patId: pat[1] };
  const botKeys = BOT_KEYS.exec(pathname);
  if (botKeys !== null) return { kind: 'bot_keys', orgId: botKeys[1] };
  const botKey = BOT_KEY_ITEM.exec(pathname);
  if (botKey !== null) return { kind: 'bot_key', orgId: botKey[1], keyId: botKey[2] };
  const keep = BOT_KEY_KEEP.exec(pathname);
  if (keep !== null) return { kind: 'bot_key_keep', orgId: keep[1], keyId: keep[2] };
  const oidcPolicies = OIDC_POLICIES.exec(pathname);
  if (oidcPolicies !== null) return { kind: 'oidc_policies', orgId: oidcPolicies[1] };
  const oidcPolicy = OIDC_POLICY_ITEM.exec(pathname);
  if (oidcPolicy !== null)
    return { kind: 'oidc_policy', orgId: oidcPolicy[1], policyId: oidcPolicy[2] };
  return null;
}

type Body<Schema extends z.ZodType> =
  | { status: 'ok'; value: z.output<Schema> }
  | { status: 'invalid'; response: Response };

async function readJson<Schema extends z.ZodType>(
  request: Request,
  schema: Schema
): Promise<Body<Schema>> {
  const invalid = (description: string): Body<Schema> => ({
    status: 'invalid',
    response: accountError('invalid_request', 400, description),
  });
  const body = await readBoundedJsonResult(request, MAX_BODY_BYTES, {
    requireJsonContentType: true,
  });
  if (body.status === 'wrong_type') return invalid('the body must be application/json');
  if (body.status === 'too_large') return invalid('the body is too large');
  if (body.status !== 'ok') return invalid('the body is not JSON');
  const parsed = schema.safeParse(body.value);
  return parsed.success
    ? { status: 'ok', value: parsed.data }
    : invalid('the body does not match the request schema');
}

function scopeRefusal(
  scope: string,
  orgId: string | null,
  kind: 'pat' | 'bot_key'
): Response | null {
  const check = credentialScopeCheck(scope, orgId, kind);
  switch (check.status) {
    case 'allowed':
      return null;
    case 'unknown_scope':
      return accountError('invalid_scope', 400, 'the scope registry does not list this scope');
    case 'not_pat_eligible':
      return accountError(
        'invalid_scope',
        400,
        'this scope cannot be held by a long-lived credential'
      );
    case 'not_bot_key_eligible':
      return accountError('invalid_scope', 400, 'an organization bot key cannot hold this scope');
    case 'org_required':
      return accountError(
        'invalid_request',
        400,
        'this scope needs the credential bound to an organization'
      );
    case 'org_forbidden':
      return accountError('invalid_request', 400, 'this scope cannot be bound to an organization');
  }
}

const invalidSession = (config: UtsConfig) =>
  credentialInvalid(config, 'the session of this token has ended');

const notOrgAdmin = () =>
  accountError('access_denied', 403, 'only an owner or admin of the organization can do this');

/** The organization's live policy requires SSO and this session carries no matching proof. */
const orgSsoRequired = () =>
  accountError(
    'access_denied',
    403,
    'the organization requires SSO and this session does not satisfy it'
  );

function notify(deps: AccountDeps, notice: CredentialNotice): void {
  const send = deps.notices;
  if (send === null) return;
  deps.context.waitUntil(
    send(notice).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          event: 'uts.account.notice_failed',
          kind: notice.kind,
          error: String(error),
        })
      );
    })
  );
}

/** A new credential value and what the identity store keeps of it. */
async function newCredential(kind: SecretKind) {
  const token = createSecret(kind);
  return { token, hash: await secretHash(token), lastFour: lastFour(token) };
}

async function createPat(request: Request, caller: AccountCaller, deps: AccountDeps) {
  deps.releaseStore?.();
  const body = await readJson(request, CreatePatRequestSchema);
  if (body.status === 'invalid') return body.response;
  const { name } = body.value;
  const scopes = requestedPatScopes(body.value);
  const primaryScope = scopes[0];
  const orgId = body.value.org?.toLowerCase() ?? null;
  if (orgId !== (caller.orgId?.toLowerCase() ?? null)) {
    return accountError('org_mismatch', 403, 'the token is bound to another organization');
  }
  for (const s of scopes) {
    const refusal = scopeRefusal(s, orgId, 'pat');
    if (refusal !== null) return refusal;
  }
  // The `/v1` sandbox credentials are handed out only to a caller the rollout names, so a direct
  // UTS or CLI mint cannot open sandbox compute before the Worker serves it.
  if (
    scopes.some(isSandboxV1Scope) &&
    (deps.config.sandboxV1EnabledIds === undefined ||
      !sandboxV1AllowlistAdmits(deps.config.sandboxV1EnabledIds, caller.accountId, orgId))
  ) {
    console.error(
      JSON.stringify({
        event: 'uts.account.sandbox_pat_refused',
        reason: 'sandbox_v1_not_enabled',
      })
    );
    return accountError('access_denied', 403, 'the sandbox API is not enabled for this account');
  }
  const credential = await newCredential('pat');
  const result = await deps.account(store =>
    store.createPat({
      environment: deps.config.environment,
      accountId: caller.accountId,
      grantId: caller.grantId,
      kid: caller.kid,
      name,
      tokenHash: credential.hash,
      lastFour: credential.lastFour,
      scope: primaryScope,
      scopes,
      orgId,
      lifetimeDays: body.value.expires_in_days ?? UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
    })
  );
  switch (result.outcome) {
    case 'invalid_session':
      return invalidSession(deps.config);
    case 'gate_required':
      return gateRequiredResponse();
    case 'org_denied':
      return accountError('access_denied', 403, 'the account cannot act in this organization');
    case 'org_sso_required':
      return orgSsoRequired();
    case 'unavailable':
      return dependencyUnavailable(2);
    case 'limit_reached':
      return accountError(
        'limit_reached',
        409,
        `the account holds ${UTS_CREDENTIAL_LIVE_LIMIT} live PATs`
      );
    case 'rate_limited':
      return createRateLimited(
        `the account created ${UTS_CREDENTIAL_CREATES_PER_HOUR} PATs in the last hour`
      );
    case 'created': {
      notify(deps, { kind: 'pat_created', accountId: caller.accountId, credentialId: result.id });
      const created: CreatedPat = {
        id: result.id,
        token: credential.token,
        name,
        audience: audienceOfScope(primaryScope),
        scope: primaryScope,
        scopes: [...scopes],
        org: orgId,
        sso_org: result.ssoOrg ?? null,
        last_four: credential.lastFour,
        created_at: result.createdAt.toISOString(),
        expires_at: result.expiresAt.toISOString(),
      };
      return jsonResponse(created, 201);
    }
  }
}

async function createBotKey(
  request: Request,
  caller: AccountCaller,
  orgId: string,
  deps: AccountDeps
) {
  deps.releaseStore?.();
  const body = await readJson(request, CreateBotKeyRequestSchema);
  if (body.status === 'invalid') return body.response;
  const { name, scope } = body.value;
  const refusal = scopeRefusal(scope, orgId, 'bot_key');
  if (refusal !== null) return refusal;
  const credential = await newCredential('bot_key');
  const result = await deps.account(store =>
    store.createBotKey({
      environment: deps.config.environment,
      accountId: caller.accountId,
      grantId: caller.grantId,
      kid: caller.kid,
      orgId,
      name,
      tokenHash: credential.hash,
      lastFour: credential.lastFour,
      scope,
      lifetimeDays: body.value.expires_in_days ?? UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
      ...(body.value.bot_user_id ? { botUserId: body.value.bot_user_id } : {}),
    })
  );
  switch (result.outcome) {
    case 'invalid_session':
      return invalidSession(deps.config);
    case 'gate_required':
      return gateRequiredResponse();
    case 'not_org_admin':
      return notOrgAdmin();
    case 'bot_user_not_found':
      return accountError(
        'bot_user_not_found',
        404,
        'the bot user is not an active member of the organization'
      );
    case 'org_sso_required':
      return orgSsoRequired();
    case 'unavailable':
      return dependencyUnavailable(2);
    case 'limit_reached':
      return accountError(
        'limit_reached',
        409,
        `the organization holds ${UTS_CREDENTIAL_LIVE_LIMIT} live bot keys`
      );
    case 'rate_limited':
      return createRateLimited(
        `the organization got ${UTS_CREDENTIAL_CREATES_PER_HOUR} bot keys in the last hour`
      );
    case 'created': {
      notify(deps, {
        kind: 'bot_key_created',
        accountId: caller.accountId,
        credentialId: result.id,
      });
      const created: CreatedBotKey = {
        id: result.id,
        token: credential.token,
        org: orgId,
        ...(body.value.bot_user_id ? { bot_user_id: body.value.bot_user_id } : {}),
        name,
        audience: audienceOfScope(scope),
        scope,
        last_four: credential.lastFour,
        created_by: caller.accountId,
        created_at: result.createdAt.toISOString(),
        expires_at: result.expiresAt.toISOString(),
      };
      return jsonResponse(created, 201);
    }
  }
}

/**
 * 429 for a create past the hourly create count (migration 0019). The count is over the last hour,
 * so a client that waits an hour is sure to fit; an earlier retry may fit too.
 */
function createRateLimited(description: string): Response {
  return accountError('too_many_requests', 429, description, { 'Retry-After': '3600' });
}

/** Seconds a client waits before it retries a revoke whose feed entry no feed object took. */
const UNPUBLISHED_RETRY_SECONDS = 2;

/**
 * The answer to a credential revoke. A revoke publishes the feed entry its statement wrote, as
 * `/revoke` does (design 5.6): it answers 204 once one feed object confirms, and 503 when neither
 * does; the revocation stands, the backfill adds the entry, and the retry finds it revoked.
 */
async function revokeResponse(result: RevokeBotKeyResult, deps: AccountDeps): Promise<Response> {
  switch (result.outcome) {
    case 'revoked':
    case 'already_revoked':
      deps.releaseStore?.();
      if ((await deps.publish(result.feedEntries)) === 'unpublished') {
        return dependencyUnavailable(UNPUBLISHED_RETRY_SECONDS);
      }
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    case 'not_found':
      return accountError('not_found', 404, 'no such credential');
    case 'invalid_session':
      return invalidSession(deps.config);
    case 'not_org_admin':
      return notOrgAdmin();
    case 'org_sso_required':
      return orgSsoRequired();
    case 'unavailable':
      return dependencyUnavailable(2);
  }
}

async function patRoute(
  request: Request,
  route: Extract<Route, { kind: 'pats' | 'pat' }>,
  caller: AccountCaller,
  deps: AccountDeps
) {
  if (route.kind === 'pats') {
    if (request.method === 'POST') return await createPat(request, caller, deps);
    if (request.method !== 'GET') return methodNotAllowed('GET, POST');
    const result = await deps.account(store => store.listPats(caller));
    if (result.outcome === 'invalid_session') return invalidSession(deps.config);
    const body: PatList = { pats: result.pats };
    return jsonResponse(body, 200);
  }
  if (request.method !== 'DELETE') return methodNotAllowed('DELETE');
  const result = await deps.account(store =>
    store.revokePat({ environment: deps.config.environment, ...caller, patId: route.patId })
  );
  return await revokeResponse(result, deps);
}

async function botKeyRoute(
  request: Request,
  route: Exclude<Route, { kind: 'pats' | 'pat' }>,
  caller: AccountCaller,
  deps: AccountDeps
) {
  if (caller.orgId !== null && route.orgId !== caller.orgId) {
    return accountError('org_mismatch', 403, 'the token is bound to another organization');
  }
  const session = { ...caller, orgId: route.orgId };
  switch (route.kind) {
    case 'bot_keys': {
      if (request.method === 'POST') return await createBotKey(request, caller, route.orgId, deps);
      if (request.method !== 'GET') return methodNotAllowed('GET, POST');
      const botUserId = new URL(request.url).searchParams.get('bot_user_id') ?? undefined;
      const result = await deps.account(store => store.listBotKeys(session, botUserId));
      if (result.outcome !== 'listed') {
        if (result.outcome === 'invalid_session') return invalidSession(deps.config);
        if (result.outcome === 'org_sso_required') return orgSsoRequired();
        if (result.outcome === 'unavailable') return dependencyUnavailable(2);
        return notOrgAdmin();
      }
      const body: BotKeyList = { bot_keys: result.botKeys };
      return jsonResponse(body, 200);
    }
    case 'bot_key': {
      if (request.method !== 'DELETE') return methodNotAllowed('DELETE');
      const result = await deps.account(store =>
        store.revokeBotKey({ environment: deps.config.environment, ...session, keyId: route.keyId })
      );
      return await revokeResponse(result, deps);
    }
    case 'bot_key_keep': {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const outcome = await deps.account(store =>
        store.keepBotKey({ environment: deps.config.environment, ...session, keyId: route.keyId })
      );
      switch (outcome) {
        case 'kept':
          return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
        case 'not_flagged':
          return accountError('not_flagged', 409, 'the key is not flagged');
        case 'lapsed':
          return accountError(
            'lapsed',
            409,
            `the key stopped ${UTS_BOT_KEY_FLAGGED_GRACE_DAYS} days after it was flagged`
          );
        case 'not_found':
          return accountError('not_found', 404, 'no such credential');
        case 'invalid_session':
          return invalidSession(deps.config);
        case 'not_org_admin':
          return notOrgAdmin();
        case 'org_sso_required':
          return orgSsoRequired();
        case 'unavailable':
          return dependencyUnavailable(2);
        case 'gate_required':
          return gateRequiredResponse();
        default:
          return dependencyUnavailable(2);
      }
    }
    case 'oidc_policies': {
      if (request.method === 'GET') {
        const botUserId = new URL(request.url).searchParams.get('bot_user_id') ?? undefined;
        const result = await deps.account(store => store.listOidcPolicies(session, botUserId));
        if (result.outcome !== 'listed') {
          if (result.outcome === 'invalid_session') return invalidSession(deps.config);
          if (result.outcome === 'org_sso_required') return orgSsoRequired();
          if (result.outcome === 'unavailable') return dependencyUnavailable(2);
          return notOrgAdmin();
        }
        return jsonResponse(
          {
            policies: result.policies.map(p => ({
              id: p.id,
              org: p.orgId,
              bot_user_id: p.botUserId,
              name: p.name,
              issuer: p.issuer,
              audience: p.audience ?? deps.config.endpoints.issuer,
              subject_pattern: p.subjectPattern,
              extra_claims: p.extraClaims,
              max_ttl_seconds: p.maxTtlSeconds,
              created_by: p.createdBy,
              created_at: new Date(p.createdAt).toISOString(),
              last_used_at: p.lastUsedAt ? new Date(p.lastUsedAt).toISOString() : null,
            })),
          },
          200
        );
      }
      if (request.method !== 'POST') return methodNotAllowed('GET, POST');
      deps.releaseStore?.();
      const body = await readJson(request, CreateOidcTrustPolicyRequestSchema);
      if (body.status === 'invalid') return body.response;
      const result = await deps.account(store =>
        store.createOidcPolicy({
          ...session,
          environment: deps.config.environment,
          botUserId: body.value.bot_user_id,
          name: body.value.name,
          issuer: body.value.issuer,
          audience: body.value.audience,
          subjectPattern: body.value.subject_pattern,
          extraClaims: body.value.extra_claims,
          maxTtlSeconds: body.value.max_ttl_seconds,
        })
      );
      if (result.outcome !== 'created') {
        if (result.outcome === 'invalid_session') return invalidSession(deps.config);
        if (result.outcome === 'gate_required') return gateRequiredResponse();
        if (result.outcome === 'invalid_request') {
          return accountError('invalid_request', 400, result.message ?? 'invalid OIDC policy');
        }
        if (result.outcome === 'bot_user_not_found') {
          return accountError(
            'bot_user_not_found',
            404,
            'the bot user is not an active member of the organization'
          );
        }
        if (result.outcome === 'org_sso_required') return orgSsoRequired();
        if (result.outcome === 'unavailable') return dependencyUnavailable(2);
        if (result.outcome === 'rate_limited') {
          return createRateLimited(
            `the organization got ${UTS_CREDENTIAL_CREATES_PER_HOUR} OIDC trust policies in the last hour`
          );
        }
        return notOrgAdmin();
      }
      notify(deps, {
        kind: 'oidc_policy_created',
        accountId: caller.accountId,
        credentialId: result.policy.id,
      });
      const p = result.policy;
      return jsonResponse(
        {
          id: p.id,
          org: p.orgId,
          bot_user_id: p.botUserId,
          name: p.name,
          issuer: p.issuer,
          audience: p.audience ?? deps.config.endpoints.issuer,
          subject_pattern: p.subjectPattern,
          extra_claims: p.extraClaims,
          max_ttl_seconds: p.maxTtlSeconds,
          created_by: p.createdBy,
          created_at: new Date(p.createdAt).toISOString(),
          last_used_at: p.lastUsedAt ? new Date(p.lastUsedAt).toISOString() : null,
        },
        201
      );
    }
    case 'oidc_policy': {
      if (request.method !== 'DELETE') return methodNotAllowed('DELETE');
      const result = await deps.account(store =>
        store.revokeOidcPolicy({
          ...session,
          environment: deps.config.environment,
          policyId: route.policyId,
        })
      );
      return await revokeResponse(result, deps);
    }
  }
}

/** The response for an account route, or null when `pathname` names none. */
export async function handleAccountRequest(
  request: Request,
  pathname: string,
  deps: AccountDeps
): Promise<Response | null> {
  const route = routeOf(pathname);
  if (route === null) return null;
  return await deps.withStoreScope(async () => {
    const scope =
      route.kind === 'pats' || route.kind === 'pat'
        ? UTS_PATS_MANAGE_SCOPE
        : UTS_BOT_KEYS_MANAGE_SCOPE;
    const auth = await checkAccountBearer(
      request.headers.get('Authorization'),
      scope,
      deps.config,
      deps.keys,
      deps.nowSeconds(),
      {
        proof: request.headers.get('DPoP'),
        method: request.method,
        url: `${deps.config.endpoints.issuer}${new URL(request.url).pathname}`,
      }
    );
    switch (auth.status) {
      case 'missing':
        return credentialMissing(deps.config);
      case 'invalid':
        return credentialInvalid(deps.config, 'the access token is not valid for this route');
      case 'invalid_dpop':
        return dpopCredentialInvalid(deps.config, 'a valid DPoP proof is required for this token');
      case 'client_not_allowed':
        return accountError('access_denied', 403, 'this client may not use this route');
      case 'insufficient_scope':
        return insufficientScope(deps.config, scope);
      case 'invalid_scope':
        return accountError(
          'invalid_scope',
          403,
          'this route acts for the organization the token names'
        );
      case 'unavailable':
        return dependencyUnavailable(2);
      case 'ok':
        break;
    }
    const accountWait = chargeAccountRouteQuota(auth.caller.accountId);
    if (accountWait !== null) {
      return accountError('too_many_requests', 429, 'too many account requests', {
        'Retry-After': String(accountWait),
      });
    }
    if (auth.dpop !== undefined) {
      const dpop = auth.dpop;
      let fresh: boolean;
      try {
        fresh = await deps.account(store =>
          store.consumeDpopProof({
            jkt: Buffer.from(dpop.jkt, 'base64url'),
            jti: dpop.jti,
            iat: dpop.iat,
          })
        );
      } catch {
        return dependencyUnavailable(2);
      }
      if (!fresh) {
        return dpopCredentialInvalid(deps.config, 'a valid DPoP proof is required for this token');
      }
    }
    try {
      return route.kind === 'pats' || route.kind === 'pat'
        ? await patRoute(request, route, auth.caller, deps)
        : await botKeyRoute(request, route, auth.caller, deps);
    } catch (error) {
      return failureResponse(error, `account.${route.kind}`);
    }
  });
}
