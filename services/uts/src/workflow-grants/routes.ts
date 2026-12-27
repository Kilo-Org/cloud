import {
  BitbucketWorkspaceAccessTokenGrantRevokeRequestSchema,
  BITBUCKET_CODE_REVIEW_SCOPES,
  BitbucketCodeReviewGrantRevokeRequestSchema,
  FactoryWorkflowManageRequestSchema,
  FactoryWorkflowVerifyRequestSchema,
  FactoryWorkflowVerifyResponseSchema,
  SANDBOX_V1_SCOPES,
  UTS_FACTORY_WORKFLOW_INACTIVE_HEADER,
  UTS_FACTORY_WORKFLOW_MANAGE_SCOPE,
  UTS_FACTORY_WORKFLOW_VERIFY_SCOPE,
  UTS_SANDBOX_WORKLOAD,
  UTS_FACTORY_WORKFLOW_PURPOSE,
  UTS_FACTORY_WORKFLOW_WORKLOAD,
  UTS_GIT_FORGE_PURPOSE,
  UTS_GIT_FORGE_WORKLOAD,
  UTS_WORKFLOW_PURPOSES,
  UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  UtsDirectWorkflowTokenClaimsSchema,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  type UtsEnvironment,
  WorkflowGrantMigrateGitForgeRequestSchema,
  WorkflowGrantMigrateGitForgeResponseSchema,
  WorkflowGrantMigrateGitForgeRevokeRequestSchema,
  WorkflowGrantMigrateGitForgeRevokeResponseSchema,
  WorkflowGrantRequestSchema,
  WorkflowGrantResponseSchema,
  WorkflowTokenRequestSchema,
  WorkflowTokenResponseSchema,
  audienceOfScope,
  isCanonicalGitForgeGrantScopeSet,
  sandboxV1AllowlistAdmits,
  workflowScopeEligible,
} from '@kilocode/uts-contracts';

import type { UtsConfig } from '../env';
import { type Params, readForm } from '../oauth/params';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import type { FeedEntry } from '../revocation/entries';
import type { FeedPublish } from '../revocation/publish';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import { type WebClientKeys, authenticateBrowserSessionCall } from '../bff/client-auth';
import { accountHeld, invalidClient, invalidSession, orgDenied } from '../bff/responses';
import type { HandleWindows } from '../bff/limits';
import {
  accountOnlyRefusal,
  orgScopeRefusal,
  workflowGrantScopeRefusal,
  type ScopeRegistry,
} from '../scopes/policy';
import {
  NO_VERIFIER_RETRY_SECONDS,
  admitServiceCaller,
  type ServiceTokenVerifier,
} from '../subjects/service-tokens';
import { type ExchangeWindows, exchangeRetryAfter, newExchangeWindows } from '../exchange/limits';
import { slowDown } from '../exchange/endpoint';
import type { SignerAccess } from '../token/mint';

import type { WorkflowGrantAccess, WorkflowGrantStore } from './store';
import { isWorkGrantScope, workSourceEnrollment } from './work-source';
import type { WorkSources } from './work-source-store';
import {
  type WorkflowTokenPolicies,
  workflowTokenLifetimeSeconds,
  workflowTokenPoliciesFor,
} from './policy';

/** Every internal workflow-grant body names a grant, a scope or an organization: 8 KiB is ample. */
const MAX_BODY_BYTES = 8 * 1024;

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
  /** Per-isolate caller + per-grant attempt budgets, charged before the store. */
  windows?: ExchangeWindows;
};

/** This isolate's workflow-token budgets when the caller wires none. */
const WORKFLOW_TOKEN_WINDOWS = newExchangeWindows();
const FACTORY_VERIFY_WINDOWS = newExchangeWindows();

/** STS-authorized grant operations without a token signer. */
export type WorkflowGrantServiceDeps = {
  config: UtsConfig;
  callers: ServiceTokenVerifier;
  scopes: ScopeRegistry;
  grants: WorkflowGrantAccess | null;
  policies: WorkflowTokenPolicies;
};

const FACTORY_WORKLOAD = UTS_FACTORY_WORKFLOW_WORKLOAD;
const BITBUCKET_SCOPES = new Set<string>(Object.values(BITBUCKET_CODE_REVIEW_SCOPES));
const BITBUCKET_WORKLOAD = UTS_GIT_FORGE_WORKLOAD;

function factoryWorkflowEnabled({
  config,
  policies,
  scopes,
}: Pick<WorkflowGrantDeps, 'config' | 'policies' | 'scopes'>) {
  const rollout = config.sandboxV1EnabledIds;
  const entry = scopes(SANDBOX_V1_SCOPES.use);
  return (
    config.environment === 'development' &&
    rollout !== undefined &&
    (rollout.any || rollout.ids.size > 0) &&
    entry !== null &&
    !entry.accountOnly &&
    !entry.forbidsOrgClaim &&
    workflowScopeEligible(SANDBOX_V1_SCOPES.use, entry) &&
    policies.status === 'on' &&
    workflowTokenPoliciesFor(policies.policies, FACTORY_WORKLOAD, SANDBOX_V1_SCOPES.use).includes(
      UTS_FACTORY_WORKFLOW_PURPOSE
    )
  );
}

function policiesOff(policies: Exclude<WorkflowTokenPolicies, { status: 'on' }>): Response {
  if (policies.status === 'misconfigured') {
    console.error(
      JSON.stringify({ event: 'uts.workflow.misconfigured', problems: policies.problems })
    );
  }
  return jsonResponse({ error: 'not_found' }, 404);
}

async function createGrant(
  params: Params,
  deps: WorkflowGrantDeps,
  handleHash: Uint8Array,
  assertion: { jkt: Uint8Array; jti: string; expiresAt: Date }
): Promise<Response> {
  const purposeParam = params.one('purpose');
  const orgParam = params.one('org');
  const targetParam = params.one('target');
  const factoryParam = params.one('factory');
  const idempotencyParam = params.one('idempotency_key');
  let factory: unknown;
  if (factoryParam.status === 'present') {
    try {
      factory = JSON.parse(factoryParam.value);
    } catch {
      return oauthError('invalid_request', 400, 'invalid factory binding');
    }
  }
  const parsed = WorkflowGrantRequestSchema.safeParse({
    purpose: purposeParam.status === 'present' ? purposeParam.value : undefined,
    scopes: params.all('scope'),
    org: orgParam.status === 'present' ? orgParam.value : undefined,
    target: targetParam.status === 'present' ? targetParam.value : undefined,
    factory,
    idempotency_key: idempotencyParam.status === 'present' ? idempotencyParam.value : undefined,
  });
  if (
    !parsed.success ||
    new Set(parsed.data.scopes).size !== parsed.data.scopes.length ||
    orgParam.status === 'repeated' ||
    targetParam.status === 'repeated' ||
    factoryParam.status === 'repeated' ||
    idempotencyParam.status === 'repeated'
  ) {
    return oauthError('invalid_request', 400, 'invalid workflow grant parameters');
  }
  const { purpose, scopes, target, org } = parsed.data;
  const orgId = org?.toLowerCase() ?? null;
  if (purpose === UTS_FACTORY_WORKFLOW_PURPOSE && !factoryWorkflowEnabled(deps)) {
    return oauthError('access_denied', 403);
  }
  if (
    scopes.some(scope => BITBUCKET_SCOPES.has(scope)) &&
    (purpose !== UTS_GIT_FORGE_PURPOSE ||
      orgId === null ||
      scopes.length !== BITBUCKET_SCOPES.size ||
      scopes.some(scope => !BITBUCKET_SCOPES.has(scope)))
  ) {
    return oauthError('invalid_scope', 400, 'Bitbucket Code Reviewer needs an organization grant');
  }
  const binding =
    target === undefined
      ? null
      : workSourceEnrollment({
          environment: deps.config.environment,
          purpose,
          scopes,
          orgId,
          target,
        });
  if (target === undefined ? scopes.some(isWorkGrantScope) : binding === null) {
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
    purpose,
    requestingWorkload: binding?.actor ?? UTS_WORKFLOW_PURPOSES[purpose],
    scopes: [...scopes].sort(),
    orgId,
  };
  let result;
  try {
    if (binding !== null && target !== undefined) {
      if (deps.workSources === undefined) return jsonResponse({ error: 'not_found' }, 404);
      if (deps.workSources === null) return temporarilyUnavailable();
      const { source, subjectAudience, principal } = binding.rule;
      result = await deps.workSources.create({
        ...input,
        source: binding.root ? 'root' : source,
        subjectAudience,
        principal,
        target,
      });
    } else {
      if (deps.grants === null) return temporarilyUnavailable();
      result = await deps.grants(store =>
        store.create({
          ...input,
          factory: parsed.data.factory,
          ...(parsed.data.idempotency_key === undefined
            ? {}
            : { idempotencyKey: parsed.data.idempotency_key }),
          sandboxV1EnabledIds: deps.config.sandboxV1EnabledIds,
        })
      );
    }
  } catch (error) {
    return failureResponse(error, 'workflow_grants');
  }
  switch (result.outcome) {
    case 'created':
      return jsonResponse(WorkflowGrantResponseSchema.parse({ grant_id: result.grantId }), 200, {
        Pragma: 'no-cache',
      });
    case 'account_held':
      return accountHeld();
    case 'invalid_session':
      return invalidSession();
    case 'org_denied':
      return orgDenied();
    case 'assertion_replay':
      return invalidClient();
    case 'consent_conflict':
      return jsonResponse({ error: 'consent_conflict' }, 409);
  }
}

/** Answers `POST /account/workflow-grants`. */
export async function handleWorkflowGrantRequest(
  request: Request,
  pathname: string,
  deps: WorkflowGrantDeps
): Promise<Response> {
  const off = deps.policies.status === 'on' ? null : policiesOff(deps.policies);
  if (off !== null && deps.workSources === undefined) return off;
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  try {
    const form = await readForm(request);
    if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
    if (off !== null && form.params.one('target').status === 'absent') return off;
    const nowMs = deps.now();
    const caller = await authenticateBrowserSessionCall(
      form.params,
      await deps.keys(),
      deps.config.endpoints.issuer,
      nowMs,
      deps.windows
    );
    if (caller instanceof Response) return caller;
    return await createGrant(form.params, deps, caller.handleHash, caller.assertion);
  } catch (error) {
    return failureResponse(error, 'workflow_grants');
  }
}

/** Answers `POST /internal/workflow-tokens`. */
export async function handleWorkflowTokenRequest(
  request: Request,
  deps: WorkflowTokenDeps
): Promise<Response> {
  if (deps.policies.status !== 'on') return policiesOff(deps.policies);
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const caller = await admitServiceCaller(request, deps.callers, UTS_WORKFLOW_TOKEN_MINT_SCOPE);
  if (caller instanceof Response) return caller;
  const { workload } = caller;
  const windows = deps.windows ?? WORKFLOW_TOKEN_WINDOWS;
  const callerWait = exchangeRetryAfter(windows, 'caller', workload, Date.now());
  if (callerWait !== null) return slowDown('caller', callerWait);
  const body = WorkflowTokenRequestSchema.safeParse(await readBoundedJson(request, MAX_BODY_BYTES));
  if (!body.success) {
    return oauthError('invalid_request', 400, 'the body names a grant and a scope');
  }
  const { grant_id: grantId, scope } = body.data;
  if (workload === FACTORY_WORKLOAD && !factoryWorkflowEnabled(deps)) {
    return oauthError('access_denied', 403);
  }
  const grantWait = exchangeRetryAfter(
    windows,
    'subject',
    `${workload}:${grantId.toLowerCase()}`,
    Date.now()
  );
  if (grantWait !== null) return slowDown('subject', grantWait);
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
        sandboxV1EnabledIds: deps.config.sandboxV1EnabledIds,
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
  // organization, or one that cannot be bound to the stored organization, before signing, as the
  // ordinary token endpoint does.
  if (accountOnlyRefusal([scope], stored.orgId, deps.scopes) !== null) {
    return oauthError('invalid_scope', 400, 'the scope is account-only');
  }
  if (orgScopeRefusal([scope], stored.orgId, undefined, deps.scopes) !== null) {
    return oauthError('invalid_scope', 400, 'the scope cannot be bound to this organization');
  }
  const subject = stored.subjectId;
  if (
    workload === FACTORY_WORKLOAD &&
    (scope !== SANDBOX_V1_SCOPES.use ||
      stored.purpose !== UTS_FACTORY_WORKFLOW_PURPOSE ||
      stored.orgId === null ||
      !deps.config.sandboxV1EnabledIds ||
      !sandboxV1AllowlistAdmits(deps.config.sandboxV1EnabledIds, subject, stored.orgId))
  )
    return oauthError('access_denied', 403, 'grant_inactive');
  if (
    BITBUCKET_SCOPES.has(scope) &&
    (stored.purpose !== UTS_GIT_FORGE_PURPOSE ||
      stored.orgId === null ||
      workload !== BITBUCKET_WORKLOAD)
  )
    return oauthError('access_denied', 403, 'grant_inactive');
  const audience = audienceOfScope(scope);
  const claims = UtsDirectWorkflowTokenClaimsSchema.parse({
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

export async function handleFactoryWorkflowVerifyRequest(
  request: Request,
  deps: WorkflowGrantServiceDeps & { windows?: ExchangeWindows }
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const caller = await admitServiceCaller(
    request,
    deps.callers,
    UTS_FACTORY_WORKFLOW_VERIFY_SCOPE,
    workload => workload === UTS_SANDBOX_WORKLOAD
  );
  if (caller instanceof Response) return caller;
  if (deps.policies.status === 'misconfigured') return temporarilyUnavailable();
  if (!factoryWorkflowEnabled(deps)) return oauthError('access_denied', 403);
  const windows = deps.windows ?? FACTORY_VERIFY_WINDOWS;
  const callerWait = exchangeRetryAfter(windows, 'caller', caller.workload, Date.now());
  if (callerWait !== null) return slowDown('caller', callerWait);
  const body = FactoryWorkflowVerifyRequestSchema.safeParse(
    await readBoundedJson(request, MAX_BODY_BYTES)
  );
  if (!body.success) return oauthError('access_denied', 403);
  const { grant_id: grantId, user_id: accountId } = body.data;
  const orgId = body.data.org.toLowerCase();
  if (
    !deps.config.sandboxV1EnabledIds ||
    !sandboxV1AllowlistAdmits(deps.config.sandboxV1EnabledIds, accountId, orgId)
  ) {
    return oauthError('access_denied', 403);
  }
  const grantWait = exchangeRetryAfter(
    windows,
    'subject',
    `${caller.workload}:${grantId.toLowerCase()}`,
    Date.now()
  );
  if (grantWait !== null) return slowDown('subject', grantWait);
  if (deps.grants === null) return temporarilyUnavailable();
  try {
    const factory = await deps.grants(store =>
      store.verifyFactory({
        environment: deps.config.environment,
        sandboxV1EnabledIds: deps.config.sandboxV1EnabledIds,
        grantId,
        accountId,
        orgId,
      })
    );
    if (factory === null) return oauthError('access_denied', 403);
    return jsonResponse(FactoryWorkflowVerifyResponseSchema.parse({ factory }), 200);
  } catch (error) {
    return failureResponse(error, 'workflow_grant_verify_factory');
  }
}

export async function handleFactoryWorkflowManageRequest(
  request: Request,
  action: 'recover' | 'revoke',
  deps: WorkflowGrantServiceDeps & { publish: FeedPublish }
): Promise<Response> {
  if (deps.config.environment !== 'development') return jsonResponse({ error: 'not_found' }, 404);
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const caller = await admitServiceCaller(
    request,
    deps.callers,
    UTS_FACTORY_WORKFLOW_MANAGE_SCOPE,
    workload => workload === 'web'
  );
  if (caller instanceof Response) return caller;
  const body = FactoryWorkflowManageRequestSchema.safeParse(
    await readBoundedJson(request, MAX_BODY_BYTES)
  );
  if (!body.success) return oauthError('invalid_request', 400);
  if (action === 'recover') {
    if (deps.policies.status === 'misconfigured') return temporarilyUnavailable();
    if (!factoryWorkflowEnabled(deps)) return jsonResponse({ error: 'not_found' }, 404);
  }
  if (deps.grants === null) return temporarilyUnavailable();
  const input = {
    environment: deps.config.environment,
    sandboxV1EnabledIds: deps.config.sandboxV1EnabledIds,
    accountId: body.data.user_id,
    orgId: body.data.org,
    idempotencyKey: body.data.idempotency_key,
    factory: body.data.factory,
  };
  try {
    if (action === 'recover') {
      const grantId = await deps.grants(store => store.recoverFactory(input));
      return grantId === null
        ? jsonResponse({ error: 'not_found' }, 404, {
            [UTS_FACTORY_WORKFLOW_INACTIVE_HEADER]: 'true',
          })
        : jsonResponse(WorkflowGrantResponseSchema.parse({ grant_id: grantId }), 200);
    }
    const entries = await deps.grants(store => store.revokeFactory(input));
    if (entries === null) return jsonResponse({ error: 'not_found' }, 404);
    if ((await deps.publish(entries)) !== 'published') return temporarilyUnavailable();
    return new Response(null, { status: 204 });
  } catch (error) {
    return failureResponse(error, `workflow_grant_${action}_factory`);
  }
}

/** The one workload that consents to and mints from a `git-forge` grant: the web app. */
const FORGE_WORKLOAD = UTS_GIT_FORGE_WORKLOAD;

function forgeMigrationCaller(
  request: Request,
  deps: Pick<WorkflowGrantServiceDeps, 'config' | 'callers'>
) {
  if (deps.config.environment !== 'production') {
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  return admitServiceCaller(
    request,
    deps.callers,
    UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    workload => workload === FORGE_WORKLOAD,
    (scope, workload) => {
      console.warn(JSON.stringify({ event: 'uts.internal.workload_refused', scope, workload }));
      return jsonResponse({ error: 'access_denied' }, 403);
    }
  );
}

/**
 * Answers `POST /internal/workflow-grants/migrate-git-forge`: the audited mint the flag-gated
 * Web backfill calls for a connection that predates the cutover. The caller presents the one
 * production Web STS scope and the workload it names; the request body names the existing
 * connection's owner, its exact `git-forge` scopes, its optional organization and the backfill
 * checkpoint's key, from which the grant id is derived so a replay mints no second grant.
 */
export async function handleWorkflowGrantMigrateGitForgeRequest(
  request: Request,
  deps: WorkflowGrantServiceDeps
): Promise<Response> {
  if (deps.policies.status !== 'on') {
    if (deps.policies.status === 'misconfigured') {
      console.error(
        JSON.stringify({ event: 'uts.workflow.misconfigured', problems: deps.policies.problems })
      );
    }
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '60' });
  }

  const caller = await forgeMigrationCaller(request, deps);
  if (caller instanceof Response) return caller;
  const { workload } = caller;
  const body = WorkflowGrantMigrateGitForgeRequestSchema.safeParse(
    await readBoundedJson(request, MAX_BODY_BYTES)
  );
  if (!body.success) {
    return oauthError(
      'invalid_request',
      400,
      'user_id, one to eight scopes, authorized_at, idempotency_key and one optional organization are required'
    );
  }
  const orgId = body.data.org?.toLowerCase() ?? null;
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
      // Signals a hold-fenced genuine absence (no account row): blocked accounts and older UTS
      // releases omit this header so Web never records a long cooldown for them, while keeping
      // the 404 `{ error: 'subject_not_found' }` wire body unchanged.
      return jsonResponse(
        { error: 'subject_not_found' },
        404,
        result.absent === true ? { 'X-Kilo-Subject-Absent': '1' } : {}
      );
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
  deps: Pick<WorkflowGrantServiceDeps, 'config' | 'callers' | 'grants'> & {
    publish: FeedPublish;
  }
): Promise<Response> {
  const caller = await forgeMigrationCaller(request, deps);
  if (caller instanceof Response) return caller;
  const { workload } = caller;
  const body = WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse(
    await readBoundedJson(request, MAX_BODY_BYTES)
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
      ? { ...base, grantId: data.grant_id.toLowerCase() }
      : (() => {
          const scopes = [...data.scopes].sort();
          const org = data.org?.toLowerCase() ?? null;
          return isCanonicalGitForgeGrantScopeSet(scopes, org)
            ? {
                ...base,
                idempotencyKey: data.idempotency_key,
                scopes,
                org,
              }
            : null;
        })();
  if (revocation === null) {
    return oauthError('invalid_scope', 400, 'a scope cannot be held by a git-forge grant');
  }
  try {
    const entries = await deps.grants(store => store.revokeMigratedGitForgeGrant(revocation));
    // A grant whose provenance no longer shows is neither retired nor refused: the backfill must
    // not record it as done.
    if (!Array.isArray(entries)) return jsonResponse({ error: 'unproven_migration' }, 409);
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

/** The Bitbucket grant revocation routes' workload, request body and statement. */
type BitbucketGrantRevoke = {
  workload: string;
  schema: typeof BitbucketWorkspaceAccessTokenGrantRevokeRequestSchema;
  revoke: (
    store: WorkflowGrantStore,
    input: { environment: UtsEnvironment; grantId: string; organizationId: string }
  ) => Promise<FeedEntry[]>;
  failure: string;
};

const BITBUCKET_GRANT_REVOCATIONS: Record<
  'workspace-access-token' | 'code-review',
  BitbucketGrantRevoke
> = {
  'workspace-access-token': {
    workload: FORGE_WORKLOAD,
    schema: BitbucketWorkspaceAccessTokenGrantRevokeRequestSchema,
    revoke: (store, input) => store.revokeBitbucketWorkspaceAccessToken(input),
    failure: 'bitbucket_workspace_access_token_grant_revoke',
  },
  'code-review': {
    workload: BITBUCKET_WORKLOAD,
    schema: BitbucketCodeReviewGrantRevokeRequestSchema,
    revoke: (store, input) => store.revokeBitbucketCodeReview(input),
    failure: 'bitbucket_code_review_grant_revoke',
  },
};

/**
 * Answers one Bitbucket grant revocation: ends the `git-forge` grant the web app created for one
 * organization's Bitbucket credential, then publishes its revocation. The caller presents the
 * STS mint scope and must be the kind's workload. A grant of another purpose, workload, scope or
 * organization is not ended, and a retried retirement succeeds because the statement answers the
 * live feed entries of the grant.
 */
export async function handleBitbucketGrantRevoke(
  request: Request,
  deps: Pick<WorkflowTokenDeps, 'config' | 'callers' | 'grants'> & { publish: FeedPublish },
  kind: keyof typeof BITBUCKET_GRANT_REVOCATIONS
): Promise<Response> {
  const target = BITBUCKET_GRANT_REVOCATIONS[kind];
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const caller = await admitServiceCaller(
    request,
    deps.callers,
    UTS_WORKFLOW_TOKEN_MINT_SCOPE,
    workload => workload === target.workload
  );
  if (caller instanceof Response) return caller;
  const body = target.schema.safeParse(await readBoundedJson(request, MAX_BODY_BYTES));
  if (!body.success) return oauthError('invalid_request', 400, 'grant_id and org are required');
  if (deps.grants === null) return temporarilyUnavailable();
  try {
    const entries = await deps.grants(store =>
      target.revoke(store, {
        environment: deps.config.environment,
        grantId: body.data.grant_id,
        organizationId: body.data.org,
      })
    );
    if ((await deps.publish(entries)) !== 'published') return temporarilyUnavailable();
    return new Response(null, { status: 204 });
  } catch (error) {
    return failureResponse(error, target.failure);
  }
}
