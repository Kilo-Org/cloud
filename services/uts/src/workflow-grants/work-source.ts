import {
  KILO_WEB_CLIENT_ID,
  SecurityPrincipalRequestSchema,
  type TokenExchangeResponse,
  type UtsEnvironment,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_EXCHANGE_POLICY,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  UTS_WORK_GRANT_DERIVE_SCOPE,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  UtsAccessTokenClaimsSchema,
  UtsGitHubForgeRetirementTargetSchema,
  UtsGitLabForgeRetirementTargetSchema,
  UtsInstallationTargetSchema,
  UtsReviewInstallationTargetSchema,
  UtsSecurityConfigTargetSchema,
  WorkGrantDeriveSchema,
  WorkGrantLinkSchema,
  WorkflowGrantResponseSchema,
  WorkGrantRevokeSchema,
  WebWorkGrantRevokeSchema,
  type WorkGrantExchangeRule,
  audienceOfScope,
} from '@kilocode/uts-contracts';
import type { z } from 'zod';
import type { UtsConfig } from '../env';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import type { ServiceTokenCheck, ServiceTokenVerifier } from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import type { WorkSources } from './work-source-store';

const actorRules = Object.entries(UTS_EXCHANGE_POLICY);

export function isWorkGrantScope(scope: string): boolean {
  return actorRules.some(([, rules]) =>
    rules?.some(rule => rule.source !== 'access_token' && rule.targetScope === scope)
  );
}

export function workSourceEnrollment(input: {
  environment: UtsEnvironment;
  purpose: string;
  scopes: readonly string[];
  orgId: string | null;
  target: string;
}): { actor: string; rule: WorkGrantExchangeRule; root: boolean } | null {
  const { environment, purpose, scopes, orgId, target } = input;
  const root =
    (purpose === 'security-auto-analysis' &&
      UtsSecurityConfigTargetSchema.safeParse(target).success) ||
    (purpose === 'code-review' && UtsReviewInstallationTargetSchema.safeParse(target).success);
  if (!root && (purpose === 'security-auto-analysis' || purpose === 'code-review')) return null;
  if (
    (purpose === 'slack-bot' || purpose === 'github-bot' || purpose === 'discord-bot') &&
    !UtsInstallationTargetSchema.safeParse(target).success
  ) {
    return null;
  }
  for (const [actor, rules] of actorRules) {
    if (!rules) continue;
    const eligible = (rule: WorkGrantExchangeRule) =>
      rule.purpose === purpose &&
      rule.environments.includes(environment) &&
      (rule.organization === 'optional' || (rule.organization === 'required') === (orgId !== null));
    const first = rules.find(
      (rule): rule is WorkGrantExchangeRule =>
        rule.source !== 'access_token' && eligible(rule) && rule.targetScope === scopes[0]
    );
    if (!first) continue;
    if (
      scopes.every(scope =>
        rules.some(
          rule =>
            rule.source === first.source &&
            rule.subjectAudience === first.subjectAudience &&
            rule.principal === first.principal &&
            eligible(rule) &&
            rule.targetScope === scope
        )
      )
    ) {
      return { actor, rule: first, root };
    }
  }
  return null;
}

export type SecurityPrincipalResolver = (
  input: z.infer<typeof SecurityPrincipalRequestSchema>
) => Promise<{ status: 'resolved'; subject: string } | { status: 'not_found' | 'unavailable' }>;

export type WorkGrantService = {
  store: WorkSources;
  resolvePrincipal: SecurityPrincipalResolver;
  validateLink: WorkGrantLinkValidator;
  securityEnabled: boolean;
};

export type WorkGrantLinkValidator = (
  input: z.infer<typeof WorkGrantLinkSchema>
) => Promise<'valid' | 'not_found' | 'unavailable'>;

function callerFailure(caller: Exclude<ServiceTokenCheck, { status: 'verified' }>) {
  switch (caller.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        'Retry-After': String(caller.retryAfterSeconds),
      });
    case 'insufficient_scope':
    case 'workload_refused':
      return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
}

export async function handleWorkSourceDerive(
  request: Request,
  deps: {
    config: UtsConfig;
    callers: ServiceTokenVerifier;
    store: WorkSources;
    validateLink: WorkGrantLinkValidator;
    securityEnabled: boolean;
  }
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_WORK_GRANT_DERIVE_SCOPE
  );
  if (caller.status !== 'verified') return callerFailure(caller);
  const body = WorkGrantDeriveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success)
    return oauthError('invalid_request', 400, 'grant_id, target and scope are required');
  const { scope, grant_id, target } = body.data;
  const environment = deps.config.environment;
  const rule = UTS_EXCHANGE_POLICY[caller.workload]?.find(
    (rule): rule is WorkGrantExchangeRule =>
      rule.source !== 'access_token' &&
      rule.targetScope === scope &&
      rule.environments.includes(environment)
  );
  if (rule === undefined) return jsonResponse({ error: 'insufficient_scope' }, 403);
  if (rule.purpose === 'security-auto-analysis' && !deps.securityEnabled)
    return jsonResponse({ error: 'not_found' }, 404);
  const lookup = { environment, actor: caller.workload, rule, grantId: grant_id };
  const invalid = () => oauthError('invalid_grant', 400, 'the root or job is invalid or revoked');
  try {
    const root = await deps.store.findRoot(lookup);
    if (root === null) return invalid();
    const link = WorkGrantLinkSchema.safeParse({
      ...body.data,
      root: root.target,
      org: root.org_id,
    });
    if (!link.success) return invalid();
    const validation = await deps.validateLink(link.data);
    if (validation === 'unavailable') return temporarilyUnavailable();
    if (validation !== 'valid') return invalid();
    const child = await deps.store.derive({ ...lookup, target });
    if (child === null) return invalid();
    return jsonResponse(WorkflowGrantResponseSchema.parse({ grant_id: child }), 200, {
      Pragma: 'no-cache',
    });
  } catch (error) {
    return failureResponse(error, 'work_grant_derive');
  }
}

export async function exchangeWorkSource(input: {
  config: UtsConfig;
  now: number;
  maximumLifetime: number;
  actor: string;
  rule: WorkGrantExchangeRule;
  grantId: string;
  target: string;
  service: WorkGrantService;
  sign: SignerAccess;
}): Promise<Response> {
  const { service, config, actor, rule, grantId, target } = input;
  const invalid = () => oauthError('invalid_grant', 400, 'the work source is invalid or revoked');
  if (rule.purpose === 'security-auto-analysis' && !service.securityEnabled) return invalid();
  const lookup = { environment: config.environment, actor, rule, grantId, target };
  try {
    let linkValidated = false;
    let stored = await service.store.exchange({ ...lookup, resolvedSubject: null, linkValidated });
    if (stored.outcome === 'validate_link') {
      const link = WorkGrantLinkSchema.safeParse({
        grant_id: stored.parent_grant_id,
        root: stored.root,
        org: stored.org_id,
        target,
        scope: rule.targetScope,
      });
      if (!link.success) return invalid();
      const validation = await service.validateLink(link.data);
      if (validation === 'unavailable') return temporarilyUnavailable();
      if (validation !== 'valid') return invalid();
      linkValidated = true;
      stored = await service.store.exchange({ ...lookup, resolvedSubject: null, linkValidated });
    }
    if (stored.outcome === 'resolve_principal') {
      const request = SecurityPrincipalRequestSchema.parse({
        org: stored.org_id,
        target: target.split(':', 2).join(':'),
        grant_id: grantId,
      });
      const resolved = await service.resolvePrincipal(request);
      if (resolved.status === 'unavailable') return temporarilyUnavailable();
      if (resolved.status !== 'resolved') return invalid();
      stored = await service.store.exchange({
        ...lookup,
        resolvedSubject: resolved.subject,
        linkValidated,
      });
    }
    if (stored.outcome !== 'issued') return invalid();
    const lifetime = Math.min(input.maximumLifetime, UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS);
    const scope = rule.targetScope;
    const claims = UtsAccessTokenClaimsSchema.parse({
      iss: config.endpoints.issuer,
      exp: input.now + lifetime,
      aud: audienceOfScope(scope),
      sub: stored.subject_id,
      client_id: KILO_WEB_CLIENT_ID,
      iat: input.now,
      jti: stored.token_id,
      scope,
      ...(stored.org_id === null ? {} : { org: stored.org_id }),
      ...(rule.principal === 'webhook_bot' ? { bot_user: true } : {}),
      act: { sub: actor },
      req: actor,
      sid: grantId,
      ...(stored.parent_grant_id === null ? {} : { workflow_root: stored.parent_grant_id }),
      target,
      workflow_grant: true,
      env: config.environment,
    });
    const signed = await input.sign(grantId, [claims]);
    if (signed.status === 'unavailable') return temporarilyUnavailable();
    if (signed.status === 'misconfigured') return oauthError('server_error', 500);
    const response: TokenExchangeResponse = {
      access_token: signed.tokens[0],
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: lifetime,
      scope,
    };
    return jsonResponse(response, 200, { Pragma: 'no-cache' });
  } catch (error) {
    return failureResponse(error, 'work_grant_exchange');
  }
}

export type WebWorkGrantRevokeValidator = (
  input: z.infer<typeof WebWorkGrantRevokeSchema>
) => Promise<'valid' | 'not_found' | 'unavailable'>;

/**
 * The scope of the `git-forge` grant class the web app retires, or null for a target UTS revokes
 * through its work sources. The web app is the only workload that creates these grants.
 */
function forgeRetirementScope(target: string): string | null {
  if (UtsGitHubForgeRetirementTargetSchema.safeParse(target).success) {
    return 'git-token-service:github-user-authorizations.read';
  }
  if (UtsGitLabForgeRetirementTargetSchema.safeParse(target).success) {
    return 'git-token-service:gitlab.credentials.read';
  }
  return null;
}

export async function handleWorkSourceRevoke(
  request: Request,
  deps: {
    config: UtsConfig;
    callers: ServiceTokenVerifier;
    store: WorkSources;
    publish: FeedPublish;
    validateWebRevocation: WebWorkGrantRevokeValidator;
    revokeGitForgeGrant?: (grantId: string, scope: string) => ReturnType<WorkSources['revoke']>;
  }
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_WORK_GRANT_REVOKE_SCOPE
  );
  if (caller.status !== 'verified') return callerFailure(caller);
  const body = WorkGrantRevokeSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return oauthError('invalid_request', 400, 'grant_id and target are required');
  try {
    const forgeScope = forgeRetirementScope(body.data.target);
    if (forgeScope !== null && (caller.workload !== 'web' || !deps.revokeGitForgeGrant)) {
      return jsonResponse({ error: 'not_found' }, 404);
    }
    const grantId = body.data.grant_id.toLowerCase();
    if (caller.workload === 'web') {
      const revocation = WebWorkGrantRevokeSchema.safeParse(body.data);
      if (!revocation.success) return jsonResponse({ error: 'not_found' }, 404);
      const verified = await deps.validateWebRevocation({
        ...revocation.data,
        grant_id: grantId,
      });
      if (verified === 'unavailable') return temporarilyUnavailable();
      if (verified !== 'valid') return jsonResponse({ error: 'not_found' }, 404);
    }
    const result =
      forgeScope !== null && deps.revokeGitForgeGrant
        ? await deps.revokeGitForgeGrant(grantId, forgeScope)
        : await deps.store.revoke({
            environment: deps.config.environment,
            actor: caller.workload,
            grantId,
            target: body.data.target,
          });
    if (result.outcome === 'not_found') return jsonResponse({ error: 'not_found' }, 404);
    if ((await deps.publish(result.feed_entries)) !== 'published') return temporarilyUnavailable();
    return new Response(null, { status: 204 });
  } catch (error) {
    return failureResponse(error, 'work_grant_revoke');
  }
}
