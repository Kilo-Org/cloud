import {
  KILO_WEB_CLIENT_ID,
  SecurityPrincipalRequestSchema,
  type TokenExchangeResponse,
  type UtsEnvironment,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_EXCHANGE_POLICY,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  UtsAccessTokenClaimsSchema,
  UtsFindingTargetSchema,
  WorkGrantRevokeSchema,
  type WorkGrantExchangeRule,
  audienceOfScope,
} from '@kilocode/uts-contracts';
import type { z } from 'zod';
import type { UtsConfig } from '../env';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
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
}): { actor: string; rule: WorkGrantExchangeRule } | null {
  const { environment, purpose, scopes, orgId, target } = input;
  if (purpose === 'security-auto-analysis' && !UtsFindingTargetSchema.safeParse(target).success)
    return null;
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
      return { actor, rule: first };
    }
  }
  return null;
}

export type SecurityPrincipalResolver = (
  input: z.infer<typeof SecurityPrincipalRequestSchema>
) => Promise<{ status: 'resolved'; subject: string } | { status: 'not_found' | 'unavailable' }>;

export type WorkGrantService = { store: WorkSources; resolvePrincipal: SecurityPrincipalResolver };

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
  const lookup = { environment: config.environment, actor, rule, grantId, target };
  try {
    let stored = await service.store.exchange({ ...lookup, resolvedSubject: null });
    if (stored.outcome === 'resolve_principal') {
      const request = SecurityPrincipalRequestSchema.parse({
        org: stored.org_id,
        target,
        grant_id: grantId,
      });
      const resolved = await service.resolvePrincipal(request);
      if (resolved.status === 'unavailable') return temporarilyUnavailable();
      if (resolved.status !== 'resolved') return invalid();
      stored = await service.store.exchange({ ...lookup, resolvedSubject: resolved.subject });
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

export async function handleWorkSourceRevoke(
  request: Request,
  deps: {
    config: UtsConfig;
    callers: ServiceTokenVerifier;
    store: WorkSources;
    publish: FeedPublish;
  }
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_WORK_GRANT_REVOKE_SCOPE
  );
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
  const body = WorkGrantRevokeSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return oauthError('invalid_request', 400, 'grant_id and target are required');
  try {
    const result = await deps.store.revoke({
      environment: deps.config.environment,
      actor: caller.workload,
      grantId: body.data.grant_id,
      target: body.data.target,
    });
    if (result.outcome === 'not_found') return jsonResponse({ error: 'not_found' }, 404);
    if ((await deps.publish(result.feed_entries)) !== 'published') return temporarilyUnavailable();
    return new Response(null, { status: 204 });
  } catch (error) {
    return failureResponse(error, 'work_grant_revoke');
  }
}
