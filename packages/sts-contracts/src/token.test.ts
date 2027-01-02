import { describe, expect, it, vi } from 'vitest';
import {
  STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
  STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE,
  STS_AUTO_ROUTING_ADMIN_READ,
  STS_AUTO_ROUTING_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE,
  STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
  STS_AUTO_ROUTING_CLASSIFY,
  STS_AUTO_ROUTING_DECIDE,
  STS_BOUNCER_DECIDE,
  STS_BOUNCER_SIGNUP_DECIDE,
  STS_BOUNCER_USAGE_WRITE,
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP,
  STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START,
  STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
  STS_CLOUD_AGENT_NEXT_SESSION_UPDATE,
  STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE,
  STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
  STS_CODE_REVIEW_CANCEL,
  STS_CODE_REVIEW_DISPATCH,
  STS_CODE_REVIEW_RETRY_FRESH,
  STS_CODE_REVIEW_STATUS_READ,
  CODE_REVIEW_PRODUCTION_ORIGIN,
  GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN,
  STS_GIT_TOKEN_SERVICE_ROUTES,
  STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
  STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_KILO_CHAT_MESSAGES_POST_AS_USER,
  STS_KILO_CHAT_SANDBOX_DESTROY,
  MODEL_EVAL_INGEST_PRODUCTION_ORIGIN,
  STS_MODEL_EVAL_INGEST_INTERNAL_CALL,
  STS_NOTIFICATIONS_INTERNAL_CALL,
  STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
  STS_O11Y_ALERTING_READ,
  STS_O11Y_ALERTING_WRITE,
  STS_O11Y_API_METRICS_WRITE,
  STS_RESERVED_SCOPES,
  STS_SCOPE_REGISTRY,
  STS_SECURE_PROXY_FORWARD,
  STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
  STS_SECURITY_SYNC_DISMISS_FINDING,
  STS_SECURITY_SYNC_MANUAL_SYNC,
  STS_SESSION_INGEST_ACTIVE_SESSIONS_READ,
  STS_SESSION_INGEST_RPC_CLOUD_AGENT,
  STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE,
  STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
  STS_SESSION_INGEST_USER_DATA_EXPORT_READ,
  STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
  STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY,
  STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE,
  STS_SESSION_SYNC_INTERNAL_CALL,
  STS_SESSION_SYNC_SUMMARIES_READ,
  STS_SESSION_SYNC_TRANSCRIPT_READ,
  STS_USAGE_PUBLISH,
  STS_USAGE_RECORD,
  STS_USER_DATA_EXPORT_DISPATCH,
  STS_USER_DATA_EXPORT_DOWNLOAD,
  STS_UTS_TICKETS_REDEEM,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
  STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
  STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE,
  STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ,
  STS_WEB_BOT_SESSION_CALLBACK,
  STS_WEB_BYOC_CREDENTIALS_READ,
  STS_WEB_BYOC_CREDENTIALS_WRITE,
  STS_WEB_CODE_REVIEW_AGENT_CALLBACK,
  STS_WEB_CODE_REVIEW_STATUS_CALLBACK,
  STS_WEB_COMPUTE_BALANCE_ALERT,
  STS_WEB_GLANCEABLE_SNAPSHOT_READ,
  STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH,
  STS_WEB_MCP_CATALOG_TOKEN_MINT,
  STS_WEB_PAGES_AUTH_EXCHANGE,
  STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ,
  STS_WEB_SCIM_SYNC,
  STS_WEB_SECURITY_ANALYSIS_CALLBACK,
  STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
  STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE,
  STS_WEB_USAGE_RECEIPTS_READ,
  STS_WEB_USAGE_RECORD_BENCHMARK_GRADER,
  STS_WEB_USAGE_RECORD_CLASSIFIER,
  STS_WEB_USAGE_RECORD_REGION_HANDOFF,
  STS_WEB_USER_DATA_EXPORT_READY,
  USAGE_INGEST_PRODUCTION_ORIGIN,
  SESSION_SYNC_PRODUCTION_ORIGIN,
  PAGES_DEPLOYMENTS,
  PAGES_DEV_PRODUCTION_ORIGIN,
  PAGES_PRODUCTION_ORIGIN,
  O11Y_PRODUCTION_ORIGIN,
  AI_GATEWAY_SECURE_PROXY_PRODUCTION_ORIGIN,
  O11Y_LOCAL_PORT,
  O11Y_LOCAL_ORIGIN,
  isRegisteredStsScope,
  stsScopeRegistryProblems,
  type StsScopeRegistry,
} from './scopes';
import { LOCAL_STS_ISSUER } from './issuers';
import { PAGES_AUDIENCE, PAGES_DEV_AUDIENCE } from './service-names';
import { StsEnvironmentSchema } from './bundle';
import {
  AccessTokenClaimsSchema,
  AccessTokenHeaderSchema,
  Ed25519PublicJwkSchema,
  MAX_AUDIENCE_LENGTH,
  MAX_AUDIENCES_PER_MINT,
  MAX_SCOPE_LENGTH,
  MintRequestSchema,
  MintResultSchema,
  STS_ISSUERS,
  stsIssuerOf,
  AudienceSchema,
  ScopeSchema,
  ServiceTokenClaimsSchema,
  isVercelCustomEnvironment,
  isVercelExchangedFunctionToken,
  mintResultHttpStatus,
  scopeAudience,
} from './token';

const NOW = 1_800_000_000;

function serviceClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: STS_ISSUERS.production,
    exp: NOW + 300,
    aud: 'session-ingest',
    sub: 'service:cloud-agent-next',
    client_id: 'cloud-agent-next',
    iat: NOW,
    jti: 'jti-1',
    scope: 'session-ingest:events.write',
    req: 'cloud-agent-next',
    env: 'production',
    ...overrides,
  };
}

function audiences(count: number): Array<{ audience: string; scope: string }> {
  return Array.from({ length: count }, (_, i) => ({
    audience: `svc-${i}`,
    scope: `svc-${i}:read`,
  }));
}

describe('access token header', () => {
  it.each([
    ['EdDSA with kid and at+jwt', { alg: 'EdDSA', typ: 'at+jwt', kid: 'k1' }, true],
    ['RFC 9068 application/at+jwt', { alg: 'EdDSA', typ: 'application/at+jwt', kid: 'k1' }, true],
    ['RFC 9068 uppercase AT+JWT', { alg: 'EdDSA', typ: 'AT+JWT', kid: 'k1' }, true],
    [
      'RFC 9068 mixed-case Application/At+Jwt',
      { alg: 'EdDSA', typ: 'Application/At+Jwt', kid: 'k1' },
      true,
    ],
    ['extra header parameters', { alg: 'EdDSA', typ: 'at+jwt', kid: 'k1', cty: 'x' }, true],
    ['alg none', { alg: 'none', typ: 'at+jwt', kid: 'k1' }, false],
    ['alg HS256', { alg: 'HS256', typ: 'at+jwt', kid: 'k1' }, false],
    ['typ JWT', { alg: 'EdDSA', typ: 'JWT', kid: 'k1' }, false],
    ['typ application/jwt', { alg: 'EdDSA', typ: 'application/jwt', kid: 'k1' }, false],
    ['typ text/at+jwt', { alg: 'EdDSA', typ: 'text/at+jwt', kid: 'k1' }, false],
    ['missing kid', { alg: 'EdDSA', typ: 'at+jwt' }, false],
    ['empty kid', { alg: 'EdDSA', typ: 'at+jwt', kid: '' }, false],
  ])('%s', (_name, header, accepted) => {
    expect(AccessTokenHeaderSchema.safeParse(header).success).toBe(accepted);
  });
});

describe('access token claims', () => {
  it.each([
    ['the service profile', serviceClaims(), true],
    ['unknown claims', serviceClaims({ future_claim: { nested: 'x' }, extra: 1 }), true],
    ['valid RFC 9449 cnf.jkt', serviceClaims({ cnf: { jkt: 'A'.repeat(43) } }), true],
    [
      'non-canonical RFC 9449 cnf.jkt (non-zero trailing padding bits)',
      serviceClaims({ cnf: { jkt: `${'A'.repeat(42)}B` } }),
      false,
    ],
    ['malformed RFC 9449 cnf.jkt', serviceClaims({ cnf: { jkt: 'x' } }), false],
    ['forward-compatible RFC 7800 cnf member', serviceClaims({ cnf: { x5t: 'abc' } }), true],
    [
      'a user token with org, sid, act, amr',
      serviceClaims({
        sub: 'user-1',
        client_id: 'kilo-cli',
        org: 'org-1',
        sid: 'grant-1',
        act: { sub: 'service:a', act: { sub: 'service:b' } },
        auth_time: NOW - 10,
        amr: ['passkey'],
      }),
      true,
    ],
    ['an array aud, even naming the service', serviceClaims({ aud: ['session-ingest'] }), false],
    [
      'two scopes in one string',
      serviceClaims({ scope: 'session-ingest:a session-ingest:b' }),
      false,
    ],
    ['a scope array', serviceClaims({ scope: ['session-ingest:a'] }), false],
    ['a string exp', serviceClaims({ exp: String(NOW + 300) }), false],
    ['missing sub', serviceClaims({ sub: undefined }), false],
    ['missing jti', serviceClaims({ jti: undefined }), false],
    ['missing client_id', serviceClaims({ client_id: undefined }), false],
    ['missing env', serviceClaims({ env: undefined }), false],
    ['an unknown env', serviceClaims({ env: 'preview' }), false],
    ['an actor without sub', serviceClaims({ act: { client_id: 'x' } }), false],
    ['amr not an array', serviceClaims({ amr: 'passkey' }), false],
  ])('%s', (_name, claims, accepted) => {
    expect(AccessTokenClaimsSchema.safeParse(claims).success).toBe(accepted);
  });

  it('keeps unknown claims in the parsed value', () => {
    const parsed = AccessTokenClaimsSchema.parse(serviceClaims({ extra: 'kept' }));
    expect(parsed.extra).toBe('kept');
  });
});

describe('STS service-token profile', () => {
  it.each([
    ['sub service:<workload>, client_id and req the workload', serviceClaims(), true],
    ['a 300 s lifetime', serviceClaims({ exp: NOW + 300 }), true],
    ['a 301 s lifetime', serviceClaims({ exp: NOW + 301 }), false],
    ['exp not after iat', serviceClaims({ exp: NOW }), false],
    ['sub naming another workload', serviceClaims({ sub: 'service:other' }), false],
    ['a user sub', serviceClaims({ sub: 'user-1' }), false],
    ['req naming another workload', serviceClaims({ req: 'other' }), false],
    ['missing req', serviceClaims({ req: undefined }), false],
    ['an org claim', serviceClaims({ org: 'org-1' }), false],
    ['a sid claim', serviceClaims({ sid: 'grant-1' }), false],
    ['an act claim', serviceClaims({ act: { sub: 'service:a' } }), false],
    ['an auth_time claim', serviceClaims({ auth_time: NOW }), false],
    ['an amr claim', serviceClaims({ amr: ['passkey'] }), false],
    [
      'a client_id that is not a workload name',
      serviceClaims({
        client_id: 'Bad_Name',
        sub: 'service:Bad_Name',
        req: 'Bad_Name',
      }),
      false,
    ],
  ])('%s', (_name, claims, accepted) => {
    expect(ServiceTokenClaimsSchema.safeParse(claims).success).toBe(accepted);
  });
});

describe('scope strings', () => {
  it.each([
    ['gateway:models.read', true],
    ['session-ingest:events_write', true],
    ['a-b:c.d-e_f', true],
    ['gateway', false],
    ['gateway:', false],
    [':read', false],
    ['Gateway:read', false],
    ['gateway:read write', false],
    ['gateway:read:more', false],
  ])('%s', (scope, accepted) => {
    expect(ScopeSchema.safeParse(scope).success).toBe(accepted);
  });

  it('names the audience before the colon', () => {
    expect(scopeAudience('gateway:models.read')).toBe('gateway');
  });

  it.each([
    ['an audience at the length bound', AudienceSchema, 'a'.repeat(MAX_AUDIENCE_LENGTH), true],
    [
      'an audience over the length bound',
      AudienceSchema,
      'a'.repeat(MAX_AUDIENCE_LENGTH + 1),
      false,
    ],
    ['a scope at the length bound', ScopeSchema, `s:${'r'.repeat(MAX_SCOPE_LENGTH - 2)}`, true],
    ['a scope over the length bound', ScopeSchema, `s:${'r'.repeat(MAX_SCOPE_LENGTH - 1)}`, false],
  ])('%s', (_name, schema, value, accepted) => {
    expect(schema.safeParse(value).success).toBe(accepted);
  });
});

describe('STS scope registry', () => {
  it('lists exactly the registered scopes, so every other scope is denied', () => {
    expect(STS_SCOPE_REGISTRY).toEqual({
      web: {
        scopes: [
          'web:sts.canary',
          'web:usage.record',
          'web:security-notifications.dispatch',
          'web:security-notifications.lifecycle',
          'web:compute-balance-alert.send',
          'web:scim.sync',
          'web:user-data-exports.ready',
          'web:auto-routing.pool-pins.write',
          'web:usage.receipts.read',
          'web:auto-routing.production-profile.read',
          'web:usage.benchmark-grader.record',
          'web:usage.classifier.record',
          'web:usage.region-handoff.record',
          'web:glanceable-snapshot.read',
          'web:byoc-credentials.read',
          'web:byoc-credentials.write',
          'web:hosted-workspace-pull-requests.refresh',
          'web:bot-session.callback',
          'web:cloud-agent-bot.authorize',
          'web:security-analysis.callback',
          'web:security-analysis.principal.resolve',
          'web:work-grant-link.validate',
          'web:cloud-agent-automation.authorize',
          'web:bot-link.validate',
          'web:uts-sign-in.resolve',
          'web:uts-sign-in.create',
          'web:uts-sign-in.link',
          'web:uts-sso.resolve',
          'web:uts-orgs.list',
          'web:code-review.agent-callback',
          'web:code-review.status-callback',
          'web:mcp-catalog-token.mint',
          'web:operator.read',
          'web:operator.write',
          'web:models-health.read',
          'web:uptime.read',
          'web:code-reviews-health.read',
          'web:dispatch-health.read',
          'web:pages-auth.exchange',
          'web:pages-auth.organization-members.read',
          'web:internal-read-proxy.eligibility.read',
          'web:kiloclaw.billing-side-effects.write',
          'web:kiloclaw.instance-ready.write',
          'web:kiloclaw.scheduled-actions.write',
        ],
      },
      'usage-ingest': { scopes: ['usage-ingest:sts.canary', 'usage-ingest:usage.publish'] },
      'audit-relay': { scopes: ['audit-relay:credential-issuance.publish'] },
      canary: { scopes: ['canary:denied-probe'] },
      'uts-feed': {
        scopes: ['uts-feed:revocation.read', 'uts-feed:widget-revocations.read'],
      },
      uts: {
        scopes: [
          'uts:authority.sync',
          'uts:subjects.revoke',
          'uts:browser-sessions.end',
          'uts:device-sessions.end',
          'uts:api-credentials.revoke',
          'uts:token-exchange',
          'uts:delegation-renew',
          'uts:bot-token.mint',
          'uts:ci-bot-account.provision',
          'uts:workflow-token.mint',
          'uts:workflow-grant.verify',
          'uts:workflow-grant.factory-manage',
          'uts:workflow-grant.migrate-git-forge',
          'uts:keys.revoke-kid',
          'uts:recovery.clear',
          'uts:work-grant.revoke',
          'uts:work-grant.derive',
          'uts:work-grant.runtime',
          'uts:discord-stream.register',
          'uts:discord-stream.issue',
          'uts:discord-stream.redeem',
          'uts:accounts.import',
          'uts:accounts.read',
          'uts:grants.live.read',
          'uts:sandbox-grant.issue',
          'uts:sandbox-token.mint',
          'uts:runtime-handle.issue',
          'uts:runtime-handle.verify',
          'uts:preview-session.issue',
          'uts:preview-session.verify',
          'uts:pats.lookup',
          'uts:bot-keys.lookup',
          'uts:selected-organization-grants.current',
          'uts:signup-ja4.write',
          'uts:tickets.redeem',
        ],
      },
      'ai-gateway-secure-proxy': { scopes: ['ai-gateway-secure-proxy:request.forward'] },
      'byok-kms': { scopes: ['byok-kms:envelope.create', 'byok-kms:envelope.decrypt'] },
      o11y: { scopes: ['o11y:api-metrics.write', 'o11y:alerting.read', 'o11y:alerting.write'] },
      'ai-attribution': {
        scopes: ['ai-attribution:admin.read', 'ai-attribution:admin.write'],
      },
      'security-sync': {
        scopes: ['security-sync:manual-sync.enqueue', 'security-sync:dismiss-finding.enqueue'],
      },
      'github-app-relay': {
        scopes: ['github-app-relay:sts.github-app-mint'],
      },
      'github-egress-rest': {
        scopes: [
          'github-egress-rest:git-token-service',
          'github-egress-rest:cloud-agent-next',
          'github-egress-rest:web',
          'github-egress-rest:cloudflare-security-sync',
          'github-egress-rest:security-auto-analysis',
          'github-egress-rest:factory',
        ],
      },
      'github-egress-git': {
        scopes: [
          'github-egress-git:git-token-service',
          'github-egress-git:web',
          'github-egress-git:cloudflare-security-sync',
          'github-egress-git:security-auto-analysis',
        ],
      },
      bouncer: {
        scopes: ['bouncer:decide', 'bouncer:usage.write', 'bouncer:signup.decide'],
      },
      'webhook-agent-ingest': {
        scopes: [
          'webhook-agent-ingest:execution.callback',
          'webhook-agent-ingest:internal.call',
          'webhook-agent-ingest:runtime-admission.authorize',
        ],
      },
      'security-auto-analysis': {
        scopes: ['security-auto-analysis:internal.call'],
      },
      'code-review': {
        scopes: [
          'code-review:review.dispatch',
          'code-review:review.status-read',
          'code-review:review.cancel',
          'code-review:review.retry-fresh',
        ],
      },
      'user-data-export': {
        scopes: ['user-data-export:internal.dispatch', 'user-data-export:internal.download'],
      },
      'git-token-service': {
        scopes: [
          'git-token-service:github-user-authorizations.disconnect',
          'git-token-service:github-user-authorizations.token',
          'git-token-service:gitlab-credentials.resolve',
          'git-token-service:bitbucket.repositories.read',
          'git-token-service:bitbucket.workspace-access-token',
          'git-token-service:bitbucket.pull-request.read',
          'git-token-service:bitbucket.webhooks.ensure',
          'git-token-service:bitbucket.webhooks.delete',
          'git-token-service:rpc.tokens.read',
          'git-token-service:rpc.cloud-agent',
        ],
      },
      'event-service': { scopes: ['event-service:device-sessions.close'] },
      'session-ingest': {
        scopes: [
          'session-ingest:session-access.invalidate',
          'session-ingest:device-sessions.close',
          'session-ingest:account-erasure.delete-leaf',
          'session-ingest:active-sessions.read',
          'session-ingest:session-rename.notify',
          'session-ingest:workspace-updates.notify',
          'session-ingest:security-analysis.result.read',
          'session-ingest:user-data-export.read',
          'session-ingest:rpc.cloud-agent',
        ],
      },
      'model-eval-ingest': { scopes: ['model-eval-ingest:internal.call'] },
      'session-sync': {
        scopes: [
          'session-sync:internal.call',
          'session-sync:hosted-lifecycle.write',
          'session-sync:summaries.read',
          'session-sync:transcript.read',
        ],
      },
      notifications: {
        scopes: ['notifications:internal.call', 'notifications:low-balance.dispatch'],
      },
      'kilo-chat': { scopes: ['kilo-chat:messages.post-as-user', 'kilo-chat:sandbox.destroy'] },
      'auto-routing': {
        scopes: [
          'auto-routing:admin.read',
          'auto-routing:admin.write',
          'auto-routing:decide',
          'auto-routing:classify',
        ],
      },
      'ai-gateway': {
        scopes: [
          'ai-gateway:auto-routing.denied-models.read',
          'ai-gateway:benchmark-case.inference',
        ],
      },
      'auto-routing-benchmark': {
        scopes: [
          'auto-routing-benchmark:routing-tables.read',
          'auto-routing-benchmark:admin.read',
          'auto-routing-benchmark:admin.write',
          'auto-routing-benchmark:case-inference',
          'auto-routing-benchmark:client-eval.execute',
        ],
      },
      'cloud-agent-next': {
        scopes: [
          'cloud-agent-next:session.prepare',
          'cloud-agent-next:session.update',
          'cloud-agent-next:session.cleanup',
          'cloud-agent-next:balance.bypass',
          'cloud-agent-next:code-review-billing.read',
          'cloud-agent-next:container-billing.read',
          'cloud-agent-next:byoc-enrollment.read',
          'cloud-agent-next:byoc-runtime-identity.read',
          'cloud-agent-next:byoc-snapshot-build.start',
          'cloud-agent-next:byoc-snapshot-build.cleanup',
          'cloud-agent-next:byoc.aws-setup',
          'cloud-agent-next:streams.close',
          'cloud-agent-next:widget-approval-key.read',
          'cloud-agent-next:org-pending-interactions.forward',
        ],
      },
      sts: { scopes: ['sts:secret-crud'] },
      'internal-read-proxy': {
        scopes: [
          'internal-read-proxy:tokens.manage',
          'internal-read-proxy:subjects.revoke',
          'internal-read-proxy:sentry.read',
          'internal-read-proxy:axiom.read',
          'internal-read-proxy:billing.read',
          'internal-read-proxy:db.explain',
          'internal-read-proxy:posthog.read',
          'internal-read-proxy:pylon.read',
          'internal-read-proxy:perf-profile.read',
        ],
      },

      kiloclaw: {
        scopes: [
          'kiloclaw:platform.web.call',
          'kiloclaw:platform.status.read',
          'kiloclaw:platform.gateway-token.read',
          'kiloclaw:platform.gmail-history.write',
          'kiloclaw:platform.gmail-oidc.read',
          'kiloclaw:platform.inbound-email.deliver',
          'kiloclaw:platform.lifecycle.write',
        ],
      },
    });
    expect(STS_RESERVED_SCOPES).toEqual(['canary:denied-probe']);
    expect(isRegisteredStsScope('web', 'web:sts.canary')).toBe(true);
    expect(isRegisteredStsScope('canary', 'canary:denied-probe')).toBe(true);
    expect(isRegisteredStsScope('gateway', 'gateway:models.read')).toBe(false);
    expect(isRegisteredStsScope('web', 'usage-ingest:sts.canary')).toBe(false);
    expect(isRegisteredStsScope('uts', 'uts-feed:revocation.read')).toBe(false);
    expect(isRegisteredStsScope('web', 'usage-ingest:usage.publish')).toBe(false);
    expect(isRegisteredStsScope('usage-ingest', 'web:usage.record')).toBe(false);
    expect(isRegisteredStsScope('web', 'security-sync:manual-sync.enqueue')).toBe(false);
    expect(isRegisteredStsScope('security-sync', 'web:security-notifications.dispatch')).toBe(
      false
    );
    expect(isRegisteredStsScope('bouncer', 'bouncer:admin')).toBe(false);
    expect(isRegisteredStsScope('web', 'bouncer:decide')).toBe(false);
    expect(isRegisteredStsScope('web', 'code-review:review.dispatch')).toBe(false);
    expect(isRegisteredStsScope('code-review', 'web:code-review.status-callback')).toBe(false);
    expect(isRegisteredStsScope('web', 'user-data-export:internal.dispatch')).toBe(false);
    expect(isRegisteredStsScope('user-data-export', 'user-data-export:exports.dispatch')).toBe(
      false
    );
    // UTS's user scopes under the session-ingest audience are not STS scopes.
    expect(isRegisteredStsScope('session-ingest', 'session-ingest:sessions.read')).toBe(false);
    expect(isRegisteredStsScope('web', 'cloud-agent-next:session.prepare')).toBe(false);
    expect(isRegisteredStsScope('cloud-agent-next', 'web:byoc-credentials.read')).toBe(false);
    // One scope per action: no catch-all internal scope under the Cloud Agent audience.
    expect(isRegisteredStsScope('cloud-agent-next', 'cloud-agent-next:internal.call')).toBe(false);
    // Kilo Chat's internal route has one action scope and no catch-all; each new scope sits under
    // its own audience only.
    expect(isRegisteredStsScope('kilo-chat', 'kilo-chat:internal.call')).toBe(false);
    expect(isRegisteredStsScope('web', 'kilo-chat:messages.post-as-user')).toBe(false);
    expect(isRegisteredStsScope('kilo-chat', 'notifications:low-balance.dispatch')).toBe(false);
  });

  it('lists each shipped scope under its own audience', () => {
    expect(stsScopeRegistryProblems(STS_SCOPE_REGISTRY)).toEqual([]);
  });

  it.each([
    [
      'git-token-service:rpc.tokens.read',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
    ],
    [
      'git-token-service:rpc.cloud-agent',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
    ],
    ['session-ingest:rpc.cloud-agent', 'session-ingest', STS_SESSION_INGEST_RPC_CLOUD_AGENT],
    ['uts:tickets.redeem', 'uts', STS_UTS_TICKETS_REDEEM],
    [
      'webhook-agent-ingest:runtime-admission.authorize',
      'webhook-agent-ingest',
      STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
    ],
    ['kilo-chat:sandbox.destroy', 'kilo-chat', STS_KILO_CHAT_SANDBOX_DESTROY],
    [
      'ai-gateway-secure-proxy:request.forward',
      'ai-gateway-secure-proxy',
      STS_SECURE_PROXY_FORWARD,
    ],
    ['usage-ingest:usage.publish', 'usage-ingest', STS_USAGE_PUBLISH],
    ['web:usage.record', 'web', STS_USAGE_RECORD],
    ['o11y:api-metrics.write', 'o11y', STS_O11Y_API_METRICS_WRITE],
    ['o11y:alerting.read', 'o11y', STS_O11Y_ALERTING_READ],
    ['o11y:alerting.write', 'o11y', STS_O11Y_ALERTING_WRITE],
    ['security-sync:manual-sync.enqueue', 'security-sync', STS_SECURITY_SYNC_MANUAL_SYNC],
    ['security-sync:dismiss-finding.enqueue', 'security-sync', STS_SECURITY_SYNC_DISMISS_FINDING],
    ['web:security-notifications.dispatch', 'web', STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH],
    ['github-app-relay:sts.github-app-mint', 'github-app-relay', STS_GITHUB_APP_RELAY_STS_MINT],
    ['bouncer:decide', 'bouncer', STS_BOUNCER_DECIDE],
    ['bouncer:usage.write', 'bouncer', STS_BOUNCER_USAGE_WRITE],
    ['bouncer:signup.decide', 'bouncer', STS_BOUNCER_SIGNUP_DECIDE],
    ['web:security-notifications.lifecycle', 'web', STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE],
    ['web:compute-balance-alert.send', 'web', STS_WEB_COMPUTE_BALANCE_ALERT],
    ['web:scim.sync', 'web', STS_WEB_SCIM_SYNC],
    ['web:user-data-exports.ready', 'web', STS_WEB_USER_DATA_EXPORT_READY],
    ['web:auto-routing.pool-pins.write', 'web', STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE],
    ['web:usage.receipts.read', 'web', STS_WEB_USAGE_RECEIPTS_READ],
    [
      'web:auto-routing.production-profile.read',
      'web',
      STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ,
    ],
    ['web:usage.benchmark-grader.record', 'web', STS_WEB_USAGE_RECORD_BENCHMARK_GRADER],
    ['web:usage.classifier.record', 'web', STS_WEB_USAGE_RECORD_CLASSIFIER],
    ['web:usage.region-handoff.record', 'web', STS_WEB_USAGE_RECORD_REGION_HANDOFF],
    ['web:glanceable-snapshot.read', 'web', STS_WEB_GLANCEABLE_SNAPSHOT_READ],
    ['web:byoc-credentials.read', 'web', STS_WEB_BYOC_CREDENTIALS_READ],
    ['web:byoc-credentials.write', 'web', STS_WEB_BYOC_CREDENTIALS_WRITE],
    [
      'web:hosted-workspace-pull-requests.refresh',
      'web',
      STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH,
    ],
    ['web:bot-session.callback', 'web', STS_WEB_BOT_SESSION_CALLBACK],
    ['web:security-analysis.callback', 'web', STS_WEB_SECURITY_ANALYSIS_CALLBACK],
    ['web:code-review.agent-callback', 'web', STS_WEB_CODE_REVIEW_AGENT_CALLBACK],
    ['web:code-review.status-callback', 'web', STS_WEB_CODE_REVIEW_STATUS_CALLBACK],
    [
      'webhook-agent-ingest:execution.callback',
      'webhook-agent-ingest',
      STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
    ],
    ['code-review:review.dispatch', 'code-review', STS_CODE_REVIEW_DISPATCH],
    ['code-review:review.status-read', 'code-review', STS_CODE_REVIEW_STATUS_READ],
    ['code-review:review.cancel', 'code-review', STS_CODE_REVIEW_CANCEL],
    ['code-review:review.retry-fresh', 'code-review', STS_CODE_REVIEW_RETRY_FRESH],
    ['user-data-export:internal.dispatch', 'user-data-export', STS_USER_DATA_EXPORT_DISPATCH],
    ['user-data-export:internal.download', 'user-data-export', STS_USER_DATA_EXPORT_DOWNLOAD],
    [
      'git-token-service:github-user-authorizations.disconnect',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_ROUTES['/internal/github-user-authorizations/disconnect'],
    ],
    [
      'git-token-service:github-user-authorizations.token',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_ROUTES['/internal/github-user-authorizations/token'],
    ],
    [
      'git-token-service:gitlab-credentials.resolve',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_ROUTES['/internal/gitlab/credentials'],
    ],
    [
      'git-token-service:bitbucket.repositories.read',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_ROUTES['/internal/bitbucket/repositories'],
    ],
    [
      'git-token-service:bitbucket.workspace-access-token',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_ROUTES['/internal/bitbucket/workspace-access-token'],
    ],
    [
      'git-token-service:bitbucket.pull-request.read',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_ROUTES['/internal/bitbucket/code-review/pull-request'],
    ],
    [
      'git-token-service:bitbucket.webhooks.ensure',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_ROUTES['/internal/bitbucket/code-review/webhooks/ensure'],
    ],
    [
      'git-token-service:bitbucket.webhooks.delete',
      'git-token-service',
      STS_GIT_TOKEN_SERVICE_ROUTES['/internal/bitbucket/code-review/webhooks/delete'],
    ],
    [
      'session-ingest:session-access.invalidate',
      'session-ingest',
      STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE,
    ],
    [
      'session-ingest:active-sessions.read',
      'session-ingest',
      STS_SESSION_INGEST_ACTIVE_SESSIONS_READ,
    ],
    [
      'session-ingest:session-rename.notify',
      'session-ingest',
      STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
    ],
    [
      'session-ingest:workspace-updates.notify',
      'session-ingest',
      STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY,
    ],
    [
      'session-ingest:security-analysis.result.read',
      'session-ingest',
      STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
    ],
    [
      'session-ingest:user-data-export.read',
      'session-ingest',
      STS_SESSION_INGEST_USER_DATA_EXPORT_READ,
    ],
    [
      'security-auto-analysis:internal.call',
      'security-auto-analysis',
      STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
    ],
    ['model-eval-ingest:internal.call', 'model-eval-ingest', STS_MODEL_EVAL_INGEST_INTERNAL_CALL],
    [
      'webhook-agent-ingest:internal.call',
      'webhook-agent-ingest',
      STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
    ],
    ['session-sync:internal.call', 'session-sync', STS_SESSION_SYNC_INTERNAL_CALL],
    [
      'session-sync:hosted-lifecycle.write',
      'session-sync',
      STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE,
    ],
    ['session-sync:summaries.read', 'session-sync', STS_SESSION_SYNC_SUMMARIES_READ],
    ['session-sync:transcript.read', 'session-sync', STS_SESSION_SYNC_TRANSCRIPT_READ],
    ['notifications:internal.call', 'notifications', STS_NOTIFICATIONS_INTERNAL_CALL],
    ['notifications:low-balance.dispatch', 'notifications', STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH],
    ['kilo-chat:messages.post-as-user', 'kilo-chat', STS_KILO_CHAT_MESSAGES_POST_AS_USER],
    ['auto-routing:admin.read', 'auto-routing', STS_AUTO_ROUTING_ADMIN_READ],
    ['auto-routing:admin.write', 'auto-routing', STS_AUTO_ROUTING_ADMIN_WRITE],
    ['auto-routing:decide', 'auto-routing', STS_AUTO_ROUTING_DECIDE],
    ['auto-routing:classify', 'auto-routing', STS_AUTO_ROUTING_CLASSIFY],
    [
      'auto-routing-benchmark:routing-tables.read',
      'auto-routing-benchmark',
      STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
    ],
    [
      'auto-routing-benchmark:admin.read',
      'auto-routing-benchmark',
      STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ,
    ],
    [
      'auto-routing-benchmark:admin.write',
      'auto-routing-benchmark',
      STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE,
    ],
    [
      'auto-routing-benchmark:case-inference',
      'auto-routing-benchmark',
      STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE,
    ],
    [
      'ai-gateway:auto-routing.denied-models.read',
      'ai-gateway',
      STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
    ],
    ['ai-gateway:benchmark-case.inference', 'ai-gateway', STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE],
    [
      'auto-routing-benchmark:client-eval.execute',
      'auto-routing-benchmark',
      STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
    ],
    ['web:mcp-catalog-token.mint', 'web', STS_WEB_MCP_CATALOG_TOKEN_MINT],
    ['web:pages-auth.exchange', 'web', STS_WEB_PAGES_AUTH_EXCHANGE],
    [
      'web:pages-auth.organization-members.read',
      'web',
      STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ,
    ],
    ['cloud-agent-next:session.prepare', 'cloud-agent-next', STS_CLOUD_AGENT_NEXT_SESSION_PREPARE],
    ['cloud-agent-next:session.update', 'cloud-agent-next', STS_CLOUD_AGENT_NEXT_SESSION_UPDATE],
    ['cloud-agent-next:session.cleanup', 'cloud-agent-next', STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP],
    ['cloud-agent-next:balance.bypass', 'cloud-agent-next', STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS],
    [
      'cloud-agent-next:code-review-billing.read',
      'cloud-agent-next',
      STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ,
    ],
    [
      'cloud-agent-next:container-billing.read',
      'cloud-agent-next',
      STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ,
    ],
    [
      'cloud-agent-next:byoc-enrollment.read',
      'cloud-agent-next',
      STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ,
    ],
    [
      'cloud-agent-next:byoc-runtime-identity.read',
      'cloud-agent-next',
      STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ,
    ],
    [
      'cloud-agent-next:byoc-snapshot-build.start',
      'cloud-agent-next',
      STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START,
    ],
    [
      'cloud-agent-next:byoc-snapshot-build.cleanup',
      'cloud-agent-next',
      STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP,
    ],
    ['cloud-agent-next:byoc.aws-setup', 'cloud-agent-next', STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP],
    ['cloud-agent-next:streams.close', 'cloud-agent-next', STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE],
    [
      'cloud-agent-next:widget-approval-key.read',
      'cloud-agent-next',
      STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
    ],
  ])('registers %s under its own audience %s', (scope, audience, pair) => {
    expect(pair).toEqual({ audience, scope });
    expect(scopeAudience(pair.scope)).toBe(pair.audience);
    expect(isRegisteredStsScope(pair.audience, pair.scope)).toBe(true);
  });

  it('flags a scope whose prefix is not its audience', () => {
    const registry: StsScopeRegistry = { gateway: { scopes: ['o11y:write', 'gateway:read'] } };
    expect(stsScopeRegistryProblems(registry)).toEqual([
      'gateway: scope o11y:write belongs to audience o11y',
    ]);
  });

  it('flags invalid audiences, invalid scopes and duplicates', () => {
    const registry: StsScopeRegistry = {
      Gateway: { scopes: [] },
      o11y: { scopes: ['o11y:write', 'o11y:write', 'o11y'] },
    };
    expect(stsScopeRegistryProblems(registry)).toEqual([
      'audience "Gateway" is not a valid audience',
      'o11y: scope o11y:write is listed twice',
      'o11y: scope "o11y" is not a valid scope',
    ]);
  });

  it('never matches an inherited object key', () => {
    const registry: StsScopeRegistry = { o11y: { scopes: ['o11y:write'] } };
    expect(isRegisteredStsScope('o11y', 'o11y:write', registry)).toBe(true);
    expect(isRegisteredStsScope('constructor', 'constructor:x', registry)).toBe(false);
    expect(isRegisteredStsScope('__proto__', '__proto__:x', registry)).toBe(false);
  });
});

describe('mint request', () => {
  it.each([
    ['one token', { tokens: audiences(1) }, true],
    [`${MAX_AUDIENCES_PER_MINT} audiences`, { tokens: audiences(MAX_AUDIENCES_PER_MINT) }, true],
    ['no tokens', { tokens: [] }, false],
    ['9 audiences', { tokens: audiences(9) }, false],
    [
      'a duplicate audience',
      {
        tokens: [
          { audience: 'o11y', scope: 'o11y:read' },
          { audience: 'o11y', scope: 'o11y:write' },
        ],
      },
      false,
    ],
    [
      'a scope of another audience',
      { tokens: [{ audience: 'o11y', scope: 'gateway:read' }] },
      false,
    ],
    [
      'two scopes for one audience',
      { tokens: [{ audience: 'o11y', scope: 'o11y:read o11y:write' }] },
      false,
    ],
    ['an extra field', { tokens: audiences(1), lifetime: 600 }, false],
    [
      'an audience over the length bound',
      {
        tokens: [
          {
            audience: 'a'.repeat(MAX_AUDIENCE_LENGTH + 1),
            scope: `${'a'.repeat(MAX_AUDIENCE_LENGTH + 1)}:read`,
          },
        ],
      },
      false,
    ],
    [
      'a scope over the length bound',
      { tokens: [{ audience: 'svc', scope: `svc:${'r'.repeat(MAX_SCOPE_LENGTH - 3)}` }] },
      false,
    ],
  ])('%s', (_name, request, accepted) => {
    expect(MintRequestSchema.safeParse(request).success).toBe(accepted);
  });

  it('refuses an oversized token list before inspecting any entry', () => {
    const inspect = vi.fn(() => 'svc-0');
    const first = Object.defineProperty({ audience: 'svc-0', scope: 'svc-0:read' }, 'audience', {
      get: inspect,
      enumerable: true,
    });
    const tokens = [first, ...audiences(MAX_AUDIENCES_PER_MINT)];
    expect(MintRequestSchema.safeParse({ tokens }).success).toBe(false);
    expect(inspect).not.toHaveBeenCalled();
  });
});

describe('mint result', () => {
  const issued = {
    status: 'issued',
    audience: 'o11y',
    scope: 'o11y:write',
    token: 'header.payload.signature',
    jti: 'jti-1',
    expiresAt: NOW + 300,
  };

  it.each([
    [
      'issued and denied entries',
      {
        status: 'ok',
        tokens: [
          issued,
          { status: 'denied', audience: 'gateway', scope: 'gateway:read', reason: 'unknown_scope' },
        ],
      },
      true,
    ],
    [
      'a denial with an unknown reason',
      {
        status: 'ok',
        tokens: [{ status: 'denied', audience: 'gateway', scope: 'gateway:read', reason: 'nope' }],
      },
      false,
    ],
    ['two results for one audience', { status: 'ok', tokens: [issued, issued] }, false],
    ['unavailable with retry seconds', { status: 'unavailable', retryAfterSeconds: 5 }, true],
    ['unavailable without retry seconds', { status: 'unavailable' }, false],
    ['identity rejected', { status: 'identity_rejected' }, true],
    ['invalid request', { status: 'invalid_request' }, true],
  ])('%s', (_name, result, accepted) => {
    expect(MintResultSchema.safeParse(result).success).toBe(accepted);
  });

  it('maps each whole-request outcome to its HTTP status', () => {
    expect(mintResultHttpStatus(MintResultSchema.parse({ status: 'ok', tokens: [issued] }))).toBe(
      200
    );
    expect(mintResultHttpStatus({ status: 'invalid_request' })).toBe(400);
    expect(mintResultHttpStatus({ status: 'identity_rejected' })).toBe(401);
    expect(mintResultHttpStatus({ status: 'unavailable', retryAfterSeconds: 1 })).toBe(503);
  });
});

describe('signing keys', () => {
  const x = 'A'.repeat(43);
  it.each([
    ['an Ed25519 key', { kty: 'OKP', crv: 'Ed25519', x, kid: 'k1' }, true],
    [
      'with alg EdDSA and use sig',
      { kty: 'OKP', crv: 'Ed25519', x, kid: 'k1', alg: 'EdDSA', use: 'sig' },
      true,
    ],
    ['an X25519 key', { kty: 'OKP', crv: 'X25519', x, kid: 'k1' }, false],
    ['an EC key', { kty: 'EC', crv: 'P-256', x, y: x, kid: 'k1' }, false],
    ['missing kid', { kty: 'OKP', crv: 'Ed25519', x }, false],
    ['a short x', { kty: 'OKP', crv: 'Ed25519', x: 'AAAA', kid: 'k1' }, false],
    ['use enc', { kty: 'OKP', crv: 'Ed25519', x, kid: 'k1', use: 'enc' }, false],
  ])('%s', (_name, jwk, accepted) => {
    expect(Ed25519PublicJwkSchema.safeParse(jwk).success).toBe(accepted);
  });
});

describe('Vercel exchanged function tokens', () => {
  const base = {
    iss: 'https://oidc.vercel.com/acme',
    owner: 'acme',
    act: { aud: 'https://vercel.com/acme' },
  };

  it.each([
    ['matching issuer, owner and act audience', base, true],
    [
      'a nested act',
      { ...base, act: { aud: 'https://vercel.com/acme', act: { sub: 'x' } } },
      false,
    ],
    ['a missing act', { iss: base.iss, owner: base.owner }, false],
    ['an array act', { ...base, act: ['https://vercel.com/acme'] }, false],
    ['a mismatched act audience', { ...base, act: { aud: 'https://vercel.com/other' } }, false],
    ['a mismatched issuer', { ...base, iss: 'https://oidc.vercel.com/other' }, false],
    ['a slash in owner', { ...base, owner: 'acme/other' }, false],
    ['an empty owner', { ...base, owner: '' }, false],
  ])('without expected issuer: %s', (_name, claims, accepted) => {
    expect(isVercelExchangedFunctionToken(claims)).toBe(accepted);
  });

  it.each([
    ['matching expected issuer', base, 'https://oidc.vercel.com/acme', true],
    ['an issuer naming another team', base, 'https://oidc.vercel.com/other', false],
    ['a non-Vercel expected issuer', base, 'https://oidc.example.com/acme', false],
    ['a slash in the expected issuer slug', base, 'https://oidc.vercel.com/acme/other', false],
    ['an empty expected issuer slug', base, 'https://oidc.vercel.com/', false],
    [
      'a token issuer differing from the expected issuer',
      { ...base, iss: 'https://oidc.vercel.com/other' },
      'https://oidc.vercel.com/acme',
      false,
    ],
    [
      'a nested act with an expected issuer',
      { ...base, act: { aud: 'https://vercel.com/acme', act: { sub: 'x' } } },
      'https://oidc.vercel.com/acme',
      false,
    ],
  ])('with expected issuer: %s', (_name, claims, expectedIssuer, accepted) => {
    expect(isVercelExchangedFunctionToken(claims, expectedIssuer)).toBe(accepted);
  });
});

describe('Vercel custom environments', () => {
  it.each([
    ['preview without custom_environment_id', { environment: 'preview' }, false],
    ['production without custom_environment_id', { environment: 'production' }, false],
    [
      'preview with custom_environment_id',
      { environment: 'preview', custom_environment_id: 'env_1' },
      true,
    ],
    [
      'production with custom_environment_id',
      { environment: 'production', custom_environment_id: 'env_1' },
      true,
    ],
    ['a non-standard environment', { environment: 'qa' }, true],
    ['a missing environment', {}, true],
  ])('%s', (_name, claims, custom) => {
    expect(isVercelCustomEnvironment(claims)).toBe(custom);
  });
});

describe('issuers', () => {
  it('match STS_ISSUER of each wrangler environment', () => {
    expect(STS_ISSUERS).toEqual({
      development: 'http://localhost:8825',
      production: 'https://sts.kilo-sts.dev',
    });
  });

  it('accept only the configured environment issuer', () => {
    expect(stsIssuerOf('production')).toBe('https://sts.kilo-sts.dev');
    expect(stsIssuerOf('development', '')).toBe('http://localhost:8825');
    expect(stsIssuerOf('production', 'http://localhost:8825')).toBeNull();
    expect(stsIssuerOf('development', 'https://sts.example.test')).toBeNull();
  });

  it('reject the removed staging environment', () => {
    expect(StsEnvironmentSchema.safeParse('staging').success).toBe(false);
  });
});

describe('production origins', () => {
  it('names the usage-ingest production origin', () => {
    const origin = new URL(USAGE_INGEST_PRODUCTION_ORIGIN);
    expect(origin.protocol).toBe('https:');
    expect(origin.origin).toBe(USAGE_INGEST_PRODUCTION_ORIGIN);
    expect(USAGE_INGEST_PRODUCTION_ORIGIN).toBe('https://usage-ingest.engineering-e11.workers.dev');
  });

  it('names the model-eval-ingest production origin', () => {
    const origin = new URL(MODEL_EVAL_INGEST_PRODUCTION_ORIGIN);
    expect(origin.protocol).toBe('https:');
    expect(origin.origin).toBe(MODEL_EVAL_INGEST_PRODUCTION_ORIGIN);
    expect(MODEL_EVAL_INGEST_PRODUCTION_ORIGIN).toBe(
      'https://model-eval-ingest.engineering-e11.workers.dev'
    );
  });

  it('names the session-sync production origin', () => {
    const origin = new URL(SESSION_SYNC_PRODUCTION_ORIGIN);
    expect(origin.protocol).toBe('https:');
    expect(origin.origin).toBe(SESSION_SYNC_PRODUCTION_ORIGIN);
    expect(SESSION_SYNC_PRODUCTION_ORIGIN).toBe('https://session-sync.kiloapps.io');
  });

  it('names the code review worker production origin', () => {
    const origin = new URL(CODE_REVIEW_PRODUCTION_ORIGIN);
    expect(origin.protocol).toBe('https:');
    expect(origin.origin).toBe(CODE_REVIEW_PRODUCTION_ORIGIN);
    expect(CODE_REVIEW_PRODUCTION_ORIGIN).toBe(
      'https://kilo-code-review-worker.engineering-e11.workers.dev'
    );
  });

  it('names the git-token-service production origin', () => {
    const origin = new URL(GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN);
    expect(origin.protocol).toBe('https:');
    expect(origin.origin).toBe(GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN);
    expect(GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN).toBe('https://git-token-service.kilosessions.ai');
  });

  it('defines every Pages deployment once in the canonical registry', () => {
    expect(PAGES_DEPLOYMENTS).toEqual({
      [PAGES_AUDIENCE]: {
        audience: PAGES_AUDIENCE,
        origin: PAGES_PRODUCTION_ORIGIN,
        workload: PAGES_AUDIENCE,
        utsScope: 'pages:tools.use',
      },
      [PAGES_DEV_AUDIENCE]: {
        audience: PAGES_DEV_AUDIENCE,
        origin: PAGES_DEV_PRODUCTION_ORIGIN,
        workload: PAGES_DEV_AUDIENCE,
        utsScope: 'pages-dev:tools.use',
      },
    });
    expect(PAGES_PRODUCTION_ORIGIN).toBe('https://pages.kiloapps.io');
    expect(PAGES_DEV_PRODUCTION_ORIGIN).toBe('https://pages-dev.kiloapps.io');
  });

  it('names the ai-gateway-secure-proxy production origin', () => {
    const origin = new URL(AI_GATEWAY_SECURE_PROXY_PRODUCTION_ORIGIN);
    expect(origin.protocol).toBe('https:');
    expect(origin.origin).toBe(AI_GATEWAY_SECURE_PROXY_PRODUCTION_ORIGIN);
    expect(origin.pathname).toBe('/');
    expect(origin.search).toBe('');
    expect(origin.hash).toBe('');
    expect(AI_GATEWAY_SECURE_PROXY_PRODUCTION_ORIGIN).toBe(
      'https://kilocode-ai-gateway-secure-proxy.vercel.app'
    );
  });

  it('names the o11y production origin and local port', () => {
    const origin = new URL(O11Y_PRODUCTION_ORIGIN);
    expect(origin.protocol).toBe('https:');
    expect(origin.origin).toBe(O11Y_PRODUCTION_ORIGIN);
    expect(origin.pathname).toBe('/');
    expect(origin.port).toBe('');
    expect(O11Y_PRODUCTION_ORIGIN).toBe('https://o11y.kiloapps.io');
    expect(O11Y_LOCAL_PORT).toBe(8829);
    const local = new URL(O11Y_LOCAL_ORIGIN);
    expect(local.protocol).toBe('http:');
    expect(local.hostname).toBe(new URL(LOCAL_STS_ISSUER).hostname);
    expect(local.port).toBe(String(O11Y_LOCAL_PORT));
    expect(local.origin).toBe(O11Y_LOCAL_ORIGIN);
  });
});
