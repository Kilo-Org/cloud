import {
  BitbucketWorkspaceAccessTokenGrantRevokeRequestSchema,
  BITBUCKET_CODE_REVIEW_SCOPES,
  BitbucketCodeReviewGrantRevokeRequestSchema,
  SessionHandleSchema,
  UTS_WORKFLOW_GRANT_MAX_SCOPES,
  UTS_WORKFLOW_PURPOSES,
  UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  UtsAccessTokenClaimsSchema,
  UtsScopeSchema,
  UtsWorkflowPurposeSchema,
  UtsWorkGrantTargetSchema,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  WorkflowGrantMigrateGitForgeRequestSchema,
  WorkflowGrantMigrateGitForgeResponseSchema,
  WorkflowGrantMigrateGitForgeRevokeRequestSchema,
  WorkflowGrantMigrateGitForgeRevokeResponseSchema,
  WorkflowGrantResponseSchema,
  WorkflowTokenRequestSchema,
  WorkflowTokenResponseSchema,
  audienceOfScope,
  bitbucketCodeReviewerSubject,
  isCanonicalGitForgeGrantScopeSet,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import type { UtsConfig } from '../env';
import { type Params, readForm } from '../oauth/params';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import type { FeedPublish } from '../revocation/publish';
import { jsonResponse } from '../responses';
import { type WebClientKeys, authenticateWebClient } from '../bff/client-auth';
import {
  invalidClient,
  invalidSession,
  orgDenied,
  slowDown,
  webClientUnavailable,
} from '../bff/responses';
import { handleRetryAfter, type HandleWindows } from '../bff/limits';
import {
  accountOnlyRefusal,
  workflowGrantScopeRefusal,
  type ScopeRegistry,
} from '../scopes/policy';
import { NO_VERIFIER_RETRY_SECONDS, type ServiceTokenVerifier } from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import { sha256 } from '../token/credentials';
import type { WorkflowGrantAccess } from './store';
import { isWorkGrantScope, workSourceEnrollment } from './work-source';
import type { WorkSources } from './work-source-store';
import {
  type WorkflowTokenPolicies,
  workflowTokenLifetimeSeconds,
  workflowTokenPoliciesFor,
} from './policy';

/**
 * The durable workflow grant API (`workflow-grants.ts`, design 5.3).
 *
 * * `POST /account/workflow-grants` is the consent: a `kilo-web` client assertion, the browser
 *   session handle, the automation's purpose, its exact scopes and an optional organization. The
 *   purpose fixes the requesting workload (`UTS_WORKFLOW_PURPOSES`), so a browser never chooses
 *   it. The answer is the grant id the web app stores on the automation's row.
 * * `POST /internal/workflow-tokens` is the unattended mint: an STS workload with
 *   `uts:workflow-token.mint`, and a policy in `WORKFLOW_TOKEN_POLICIES` for the grant's purpose
 *   and scope. The 5-minute token acts as the grant's user except for Bitbucket Code Reviewer,
 *   which acts as the organization's built-in bot.
 */

/** The create route's dependency: the BFF objects and the workflow-grant store. */
export type WorkflowGrantDeps = {
  config: UtsConfig;
  keys: () => Promise<WebClientKeys>;
  grants: WorkflowGrantAccess | null;
  workSources?: WorkSources | null;
  scopes: ScopeRegistry;
  policies: WorkflowTokenPolicies;
  windows: HandleWindows;
  now: () => number;
};

/** The mint route's dependency. */
export type WorkflowTokenDeps = {
  config: UtsConfig;
  /** The STS token check; it admits any service workload, and the policies narrow it. */
  callers: ServiceTokenVerifier;
  scopes: ScopeRegistry;
  sign: SignerAccess;
  grants: WorkflowGrantAccess | null;
  policies: WorkflowTokenPolicies;
  nowSeconds: () => number;
};

/** The audited migration route's dependency: the STS check and the workflow-grant store. */
export type WorkflowGrantMigrationDeps = {
  config: UtsConfig;
  callers: ServiceTokenVerifier;
  scopes: ScopeRegistry;
  grants: WorkflowGrantAccess | null;
  policies: WorkflowTokenPolicies;
};

const OrgSchema = z.uuid();
const BITBUCKET_SCOPES = new Set<string>(Object.values(BITBUCKET_CODE_REVIEW_SCOPES));
const BITBUCKET_WORKLOAD = UTS_WORKFLOW_PURPOSES['git-forge'];

function policiesOff(policies: WorkflowTokenPolicies): Response | null {
  if (policies.status === 'misconfigured') {
    console.error(
      JSON.stringify({ event: 'uts.workflow.misconfigured', problems: policies.problems })
    );
  }
  return policies.status === 'on' ? null : jsonResponse({ error: 'not_found' }, 404);
}

async function createGrant(
  params: Params,
  deps: WorkflowGrantDeps,
  handleHash: Uint8Array,
  assertion: { jkt: Uint8Array; jti: string; expiresAt: Date }
): Promise<Response> {
  const purposeParam = params.one('purpose');
  const purpose =
    purposeParam.status === 'present'
      ? UtsWorkflowPurposeSchema.safeParse(purposeParam.value)
      : null;
  const rawScopes = params.all('scope');
  const scopes = rawScopes.every(scope => UtsScopeSchema.safeParse(scope).success)
    ? rawScopes
    : null;
  const orgParam = params.one('org');
  const org = orgParam.status === 'present' ? OrgSchema.safeParse(orgParam.value) : null;
  const targetParam = params.one('target');
  const target =
    targetParam.status === 'present' ? UtsWorkGrantTargetSchema.safeParse(targetParam.value) : null;
  if (
    purpose === null ||
    !purpose.success ||
    scopes === null ||
    scopes.length === 0 ||
    scopes.length > UTS_WORKFLOW_GRANT_MAX_SCOPES ||
    new Set(scopes).size !== scopes.length ||
    orgParam.status === 'repeated' ||
    (org !== null && !org.success) ||
    targetParam.status === 'repeated' ||
    (target !== null && !target.success)
  ) {
    return oauthError(
      'invalid_request',
      400,
      'purpose, one to eight distinct scopes and one optional organization are required'
    );
  }
  const orgId = org?.data ?? null;
  if (
    scopes.some(scope => BITBUCKET_SCOPES.has(scope)) &&
    (purpose.data !== 'git-forge' ||
      orgId === null ||
      scopes.length !== BITBUCKET_SCOPES.size ||
      scopes.some(scope => !BITBUCKET_SCOPES.has(scope)))
  ) {
    return oauthError('invalid_scope', 400, 'Bitbucket Code Reviewer needs an organization grant');
  }
  const binding =
    target?.data === undefined
      ? null
      : workSourceEnrollment({
          environment: deps.config.environment,
          purpose: purpose.data,
          scopes,
          orgId,
          target: target.data,
        });
  if (target?.data === undefined ? scopes.some(isWorkGrantScope) : binding === null) {
    return oauthError('invalid_scope', 400, 'the target and scopes do not name one work source');
  }
  const refusal = workflowGrantScopeRefusal(scopes, orgId, deps.scopes);
  if (refusal !== null) {
    return oauthError('invalid_scope', 400, 'a scope cannot be held by a workflow grant');
  }
  const input = {
    environment: deps.config.environment,
    handleHash,
    assertion,
    purpose: purpose.data,
    requestingWorkload: binding?.actor ?? UTS_WORKFLOW_PURPOSES[purpose.data],
    scopes: [...scopes].sort(),
    orgId,
  };
  let result;
  try {
    if (binding !== null && target?.data !== undefined) {
      if (deps.workSources === undefined) return jsonResponse({ error: 'not_found' }, 404);
      if (deps.workSources === null) return temporarilyUnavailable();
      const { source, subjectAudience, principal } = binding.rule;
      result = await deps.workSources.create({
        ...input,
        source: binding.root ? 'root' : source,
        subjectAudience,
        principal,
        target: target.data,
      });
    } else {
      if (deps.grants === null) return temporarilyUnavailable();
      result = await deps.grants(store => store.create(input));
    }
  } catch (error) {
    return failureResponse(error, 'workflow_grants');
  }
  switch (result.outcome) {
    case 'created':
      return jsonResponse(WorkflowGrantResponseSchema.parse({ grant_id: result.grantId }), 200, {
        Pragma: 'no-cache',
      });
    case 'invalid_session':
      return invalidSession();
    case 'org_denied':
      return orgDenied();
    case 'assertion_replay':
      return invalidClient();
  }
}

/** Answers `POST /account/workflow-grants`. */
export async function handleWorkflowGrantRequest(
  request: Request,
  pathname: string,
  deps: WorkflowGrantDeps
): Promise<Response> {
  const off = policiesOff(deps.policies);
  if (off !== null && deps.workSources === undefined) return off;
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  try {
    const form = await readForm(request);
    if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
    if (off !== null && form.params.one('target').status === 'absent') return off;
    const nowMs = deps.now();
    const keys = await deps.keys();
    const auth = await authenticateWebClient(
      form.params,
      keys,
      `${deps.config.endpoints.issuer}${pathname}`,
      Math.floor(nowMs / 1000)
    );
    if (auth.status === 'unavailable') return webClientUnavailable();
    if (auth.status !== 'authenticated') return invalidClient();
    const handleParam = form.params.one('session_handle');
    const handle =
      handleParam.status === 'present' ? SessionHandleSchema.safeParse(handleParam.value) : null;
    if (handle === null || !handle.success) {
      return oauthError('invalid_request', 400, 'session_handle is required once');
    }
    const handleHash = await sha256(handle.data);
    const retryAfter = handleRetryAfter(
      deps.windows,
      Buffer.from(handleHash).toString('base64url'),
      nowMs
    );
    if (retryAfter !== null) return slowDown(retryAfter);
    return await createGrant(form.params, deps, handleHash, auth.assertion);
  } catch (error) {
    return failureResponse(error, 'workflow_grants');
  }
}

/** Answers `POST /internal/workflow-tokens`. */
export async function handleWorkflowTokenRequest(
  request: Request,
  deps: WorkflowTokenDeps
): Promise<Response> {
  const off = policiesOff(deps.policies);
  if (off !== null) return off;
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const check = await deps.callers(
    request.headers.get('Authorization'),
    UTS_WORKFLOW_TOKEN_MINT_SCOPE
  );
  switch (check.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
    case 'insufficient_scope':
      return jsonResponse({ error: 'insufficient_scope' }, 403, {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${UTS_WORKFLOW_TOKEN_MINT_SCOPE}"`,
      });
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        'Retry-After': String(check.retryAfterSeconds),
      });
    case 'workload_refused':
    case 'verified':
      break;
  }
  const workload = check.workload;
  if (workload === null || deps.policies.status !== 'on') {
    console.warn(
      JSON.stringify({
        event: 'uts.internal.workload_refused',
        scope: UTS_WORKFLOW_TOKEN_MINT_SCOPE,
        workload,
      })
    );
    return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
  const body = WorkflowTokenRequestSchema.safeParse(await request.json().catch(() => undefined));
  if (!body.success) {
    return oauthError('invalid_request', 400, 'the body names a grant and a scope');
  }
  const { grant_id: grantId, scope } = body.data;
  const entry = deps.scopes(scope);
  if (entry === null) {
    return oauthError('invalid_scope', 400, 'the scope is not registered');
  }
  if (deps.grants === null) {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(NO_VERIFIER_RETRY_SECONDS),
    });
  }
  const purposes = workflowTokenPoliciesFor(deps.policies.policies, workload, scope);
  if (purposes.length === 0) {
    console.warn(
      JSON.stringify({ event: 'uts.workflow_token.refused', reason: 'scope_not_granted', workload })
    );
    return oauthError('invalid_scope', 400, 'the policy does not grant this scope');
  }
  const lifetimeSeconds = workflowTokenLifetimeSeconds(entry);
  const nowSeconds = deps.nowSeconds();
  let stored;
  try {
    stored = await deps.grants(store =>
      store.mint({
        environment: deps.config.environment,
        workload,
        grantId,
        scope,
        purposes,
        lifetimeSeconds,
      })
    );
  } catch (error) {
    return failureResponse(error, 'workflow_tokens');
  }
  if (stored.outcome !== 'issued') {
    console.warn(
      JSON.stringify({ event: 'uts.workflow_token.refused', reason: stored.outcome, workload })
    );
    if (stored.outcome === 'scope_not_granted' || stored.outcome === 'purpose_not_allowed') {
      return oauthError('invalid_scope', 400, stored.outcome);
    }
    return oauthError('access_denied', 403, stored.outcome);
  }
  // A stored grant may predate the consent check, so refuse an account-only scope bound to an
  // organization before signing, as the ordinary token endpoint does.
  if (accountOnlyRefusal([scope], stored.orgId, deps.scopes) !== null) {
    return oauthError('invalid_scope', 400, 'the scope is account-only');
  }
  let subject = stored.subjectId;
  if (BITBUCKET_SCOPES.has(scope)) {
    if (
      stored.purpose !== 'git-forge' ||
      stored.orgId === null ||
      workload !== BITBUCKET_WORKLOAD
    ) {
      return oauthError('access_denied', 403, 'grant_inactive');
    }
    subject = bitbucketCodeReviewerSubject(stored.orgId);
  }
  const audience = audienceOfScope(scope);
  const claims = UtsAccessTokenClaimsSchema.parse({
    iss: deps.config.endpoints.issuer,
    exp: nowSeconds + lifetimeSeconds,
    aud: audience,
    sub: subject,
    client_id: 'kilo-web',
    iat: nowSeconds,
    jti: stored.tokenId,
    scope,
    org: stored.orgId ?? undefined,
    act: { sub: workload },
    req: workload,
    sid: stored.grantId,
    env: deps.config.environment,
    workflow_grant: true,
  });
  const signed = await deps.sign(stored.tokenId, [claims]);
  if (signed.status === 'unavailable') return temporarilyUnavailable();
  if (signed.status === 'misconfigured') return oauthError('server_error', 500);
  const answer = WorkflowTokenResponseSchema.parse({
    access_token: signed.tokens[0],
    token_type: 'Bearer',
    expires_in: lifetimeSeconds,
    audience,
    scope,
  });
  return jsonResponse(answer, 200, { Pragma: 'no-cache' });
}

/** The one workload that consents to and mints from a `git-forge` grant: the web app. */
const FORGE_WORKLOAD = 'web';

/**
 * Answers `POST /internal/workflow-grants/migrate-git-forge`: the audited mint the flag-gated
 * Web backfill calls for a connection that predates the cutover. The caller presents the one
 * production Web STS scope and the workload it names; the request body names the existing
 * connection's owner, its exact `git-forge` scopes, its optional organization and the backfill
 * checkpoint's key, from which the grant id is derived so a replay mints no second grant.
 */
export async function handleWorkflowGrantMigrateGitForgeRequest(
  request: Request,
  deps: WorkflowGrantMigrationDeps
): Promise<Response> {
  if (deps.policies.status !== 'on') {
    if (deps.policies.status === 'misconfigured') {
      console.error(
        JSON.stringify({ event: 'uts.workflow.misconfigured', problems: deps.policies.problems })
      );
    }
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '60' });
  }
  // The backfill exists only for production Web's live connections. A development stand-in
  // verifier must not mint a migration grant.
  if (deps.config.environment !== 'production') {
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const check = await deps.callers(
    request.headers.get('Authorization'),
    UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE
  );
  switch (check.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
    case 'insufficient_scope':
      return jsonResponse({ error: 'insufficient_scope' }, 403, {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE}"`,
      });
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        'Retry-After': String(check.retryAfterSeconds),
      });
    case 'workload_refused':
      // The environment refuses this workload on this route (the migration is production-only):
      // a named `web` token does not make the refusal a pass.
      console.warn(
        JSON.stringify({
          event: 'uts.internal.workload_refused',
          scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
          workload: check.workload,
        })
      );
      return jsonResponse({ error: 'access_denied' }, 403);
    case 'verified':
      break;
  }
  const workload = check.workload;
  if (workload !== FORGE_WORKLOAD) {
    console.warn(
      JSON.stringify({
        event: 'uts.internal.workload_refused',
        scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
        workload,
      })
    );
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  const body = WorkflowGrantMigrateGitForgeRequestSchema.safeParse(
    await request.json().catch(() => undefined)
  );
  if (!body.success) {
    return oauthError(
      'invalid_request',
      400,
      'user_id, one to eight scopes, authorized_at, idempotency_key and one optional organization are required'
    );
  }
  const orgId = body.data.org ?? null;
  if (
    !isCanonicalGitForgeGrantScopeSet(body.data.scopes, orgId) ||
    workflowGrantScopeRefusal(body.data.scopes, orgId, deps.scopes) !== null
  ) {
    return oauthError('invalid_scope', 400, 'a scope cannot be held by a git-forge grant');
  }
  if (deps.grants === null) return temporarilyUnavailable();
  let result;
  try {
    result = await deps.grants(store =>
      store.migrateGitForgeGrant({
        environment: deps.config.environment,
        accountId: body.data.user_id,
        scopes: [...body.data.scopes].sort(),
        org: orgId,
        authorizedAt: body.data.authorized_at,
        idempotencyKey: body.data.idempotency_key,
        migratedByWorkload: workload,
      })
    );
  } catch (error) {
    return failureResponse(error, 'workflow_grant_migration');
  }
  switch (result.outcome) {
    case 'created':
      return jsonResponse(
        WorkflowGrantMigrateGitForgeResponseSchema.parse({ grant_id: result.grantId }),
        201,
        { Pragma: 'no-cache' }
      );
    case 'invalid_scopes':
      return oauthError('invalid_scope', 400, 'the scopes do not name one git-forge grant');
    case 'invalid_request':
      return oauthError('invalid_request', 400, 'authorized_at must be a past instant');
    case 'subject_not_found':
      return jsonResponse({ error: 'subject_not_found' }, 404);
    case 'subject_revoked':
      return jsonResponse({ error: 'subject_revoked' }, 403);
    case 'org_denied':
      return jsonResponse({ error: 'org_denied' }, 403);
    case 'sso_required':
      return jsonResponse({ error: 'sso_required' }, 403);
  }
}

/**
 * Answers `POST /internal/workflow-grants/migrate-git-forge/revoke`: ends the one migration grant
 * the Web backfill created for an abandoned connection, then publishes its revocation. The caller
 * presents the migration scope and must be the production Web workload, and names either the grant
 * id or the connection fields its id is derived from. A grant a browser consented to, another
 * account's grant and a grant of another purpose or workload stay active.
 */
export async function handleWorkflowGrantMigrateGitForgeRevokeRequest(
  request: Request,
  deps: Pick<WorkflowGrantMigrationDeps, 'config' | 'callers' | 'grants'> & {
    publish: FeedPublish;
  }
): Promise<Response> {
  // Only production Web runs the backfill, so only production may abandon one of its grants.
  if (deps.config.environment !== 'production') {
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const check = await deps.callers(
    request.headers.get('Authorization'),
    UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE
  );
  switch (check.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
    case 'insufficient_scope':
      return jsonResponse({ error: 'insufficient_scope' }, 403, {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE}"`,
      });
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        'Retry-After': String(check.retryAfterSeconds),
      });
    case 'workload_refused':
    case 'verified':
      break;
  }
  const workload = check.workload;
  if (workload !== FORGE_WORKLOAD) {
    console.warn(
      JSON.stringify({
        event: 'uts.internal.workload_refused',
        scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
        workload,
      })
    );
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  const body = WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse(
    await request.json().catch(() => undefined)
  );
  if (!body.success)
    return oauthError(
      'invalid_request',
      400,
      'grant_id, or idempotency_key with user_id and one connection scope set, is required'
    );
  if (deps.grants === null) return temporarilyUnavailable();
  const data = body.data;
  // The grant id arm addresses one mint; the derived arm names the same connection fields the
  // backfill minted from, so the store derives the id the backfill never learned.
  const base = {
    environment: deps.config.environment,
    accountId: data.user_id,
    revokedByWorkload: workload,
  };
  const revocation =
    'grant_id' in data
      ? { ...base, grantId: data.grant_id }
      : (() => {
          const scopes = [...data.scopes].sort();
          return isCanonicalGitForgeGrantScopeSet(scopes, data.org ?? null)
            ? {
                ...base,
                idempotencyKey: data.idempotency_key,
                scopes,
                org: data.org ?? null,
              }
            : null;
        })();
  if (revocation === null) {
    return oauthError('invalid_scope', 400, 'a scope cannot be held by a git-forge grant');
  }
  try {
    const entries = await deps.grants(store => store.revokeMigratedGitForgeGrant(revocation));
    if ((await deps.publish(entries)) !== 'published') return temporarilyUnavailable();
    return jsonResponse(
      WorkflowGrantMigrateGitForgeRevokeResponseSchema.parse({ revoked: entries.length > 0 }),
      200,
      { Pragma: 'no-cache' }
    );
  } catch (error) {
    return failureResponse(error, 'workflow_grant_migration_revoke');
  }
}

/**
 * Answers `POST /internal/bitbucket-workspace-access-token-grants/revoke`: ends the `git-forge`
 * grant the web app created for one organization's Bitbucket workspace access token, then
 * publishes its revocation. The caller presents the STS mint scope and must be the web workload.
 * A grant of another purpose, workload, scope or organization is not ended, and a retried
 * retirement succeeds because the statement answers the live feed entries of the grant.
 */
export async function handleBitbucketWorkspaceAccessTokenGrantRevoke(
  request: Request,
  deps: Pick<WorkflowTokenDeps, 'config' | 'callers' | 'grants'> & { publish: FeedPublish }
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_WORKFLOW_TOKEN_MINT_SCOPE
  );
  if (caller.status === 'unavailable') return temporarilyUnavailable();
  if (caller.status === 'missing' || caller.status === 'invalid') {
    return jsonResponse({ error: 'invalid_token' }, 401);
  }
  if (caller.status !== 'verified' || caller.workload !== FORGE_WORKLOAD) {
    return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
  const body = BitbucketWorkspaceAccessTokenGrantRevokeRequestSchema.safeParse(
    await request.json().catch(() => null)
  );
  if (!body.success) return oauthError('invalid_request', 400, 'grant_id and org are required');
  if (deps.grants === null) return temporarilyUnavailable();
  try {
    const entries = await deps.grants(store =>
      store.revokeBitbucketWorkspaceAccessToken({
        environment: deps.config.environment,
        grantId: body.data.grant_id,
        organizationId: body.data.org,
      })
    );
    if ((await deps.publish(entries)) !== 'published') return temporarilyUnavailable();
    return new Response(null, { status: 204 });
  } catch (error) {
    return failureResponse(error, 'bitbucket_workspace_access_token_grant_revoke');
  }
}

export async function handleBitbucketCodeReviewGrantRevoke(
  request: Request,
  deps: Pick<WorkflowTokenDeps, 'config' | 'callers' | 'grants'> & { publish: FeedPublish }
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_WORKFLOW_TOKEN_MINT_SCOPE
  );
  if (caller.status === 'unavailable') return temporarilyUnavailable();
  if (caller.status === 'invalid' || caller.status === 'missing') {
    return jsonResponse({ error: 'invalid_token' }, 401);
  }
  if (caller.status !== 'verified' || caller.workload !== BITBUCKET_WORKLOAD) {
    return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
  const body = BitbucketCodeReviewGrantRevokeRequestSchema.safeParse(
    await request.json().catch(() => null)
  );
  if (!body.success) return oauthError('invalid_request', 400, 'grant_id and org are required');
  if (deps.grants === null) return temporarilyUnavailable();
  try {
    const entries = await deps.grants(store =>
      store.revokeBitbucketCodeReview({
        environment: deps.config.environment,
        grantId: body.data.grant_id,
        organizationId: body.data.org,
      })
    );
    if ((await deps.publish(entries)) !== 'published') return temporarilyUnavailable();
    return new Response(null, { status: 204 });
  } catch (error) {
    return failureResponse(error, 'bitbucket_code_review_grant_revoke');
  }
}
