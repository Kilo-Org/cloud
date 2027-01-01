import {
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
  STS_AUTO_ROUTING_ADMIN_READ,
  STS_AUTO_ROUTING_ADMIN_WRITE,
  STS_AUTO_ROUTING_CLASSIFY,
  STS_AUTO_ROUTING_DECIDE,
  STS_ENVIRONMENTS,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_O11Y_ALERTING_READ,
  STS_O11Y_ALERTING_WRITE,
  STS_O11Y_API_METRICS_WRITE,
  STS_RESERVED_SCOPES,
  STS_SCOPE_REGISTRY,
  STS_SCOPE_WORKLOADS,
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_GRANTS_LIVE_READ,
  STS_UTS_RECOVERY_CLEAR,
  STS_UTS_SIGNUP_JA4_WRITE,
  STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE,
  STS_UTS_WORKFLOW_GRANT_VERIFY,
  STS_UTS_WORKFLOW_TOKEN_MINT,
  STS_INTERNAL_READ_PROXY_AXIOM_READ,
  STS_INTERNAL_READ_PROXY_BILLING_READ,
  STS_INTERNAL_READ_PROXY_DB_EXPLAIN,
  STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ,
  STS_INTERNAL_READ_PROXY_POSTHOG_READ,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  STS_INTERNAL_READ_PROXY_PYLON_READ,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
  STS_WEB_MCP_CATALOG_TOKEN_MINT,
  INTERNAL_READ_PROXY_SECRET_NAMES,
  STS_POLICY_ENV_GRANT_SECRET_FIELDS,
  STS_POLICY_SECRET_FIELDS,
} from '@kilocode/sts-contracts';
import {
  RETIRED_GATEWAY_CI_BOT_WORKLOADS,
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_BOT_TOKEN_MINT_WORKLOADS,
  UTS_FEED_HTTPS_WORKLOADS,
  UTS_FEED_RPC_PRODUCTION_VERIFIER_ONLY_CALLERS,
  UTS_FEED_RPC_READERS,
  UTS_FEED_WIDGET_REVOCATION_CALLERS,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { policyChangedEvent } from '../../src/audit/events';
import { resolveWorkloadSecrets } from '../../src/bundle/resolve';
import { CLOUDFLARE_DEPLOY_PINS, type CloudflareDeployPins } from '../../src/constants';
import { loadPolicies, parsePolicySources } from '../../src/policy/load';
import { policyIndex } from '../../src/policy';
import {
  EnvironmentGrantsInputSchema,
  PolicyInputSchema,
  PolicySchema,
  PolicySnapshotSchema,
  bundleFolder,
} from '../../src/policy/schema';
import ciKiloMcpReleasePolicy from '../../policy/ci-kilo-mcp-release.yaml';
import { WEB_PRODUCTION_SECRET_NAMES } from '../../../../apps/web/src/production-secret-names';
import {
  GATEWAY_OPTIONAL_SECRET_NAMES,
  GATEWAY_PRODUCTION_SECRET_NAMES,
} from '../../../../packages/web-shared/src/lib/ai-gateway/production-secret-names';

const REGISTRY = {
  gateway: { scopes: ['gateway:models.read', 'gateway:usage.write'] },
  o11y: { scopes: ['o11y:alerts.read'] },
};

/** The shipped web policy's grants in every environment. */
const WEB_BASE_SCOPES = [
  'usage-ingest:sts.canary',
  'usage-ingest:usage.publish',
  'o11y:api-metrics.write',
  'o11y:alerting.read',
  'o11y:alerting.write',
];

/** The UTS lifecycle scopes production Web holds. */
const WEB_UTS_LIFECYCLE_SCOPES = [
  'uts:accounts.import',
  'uts:accounts.read',
  'uts:browser-sessions.end',
  'uts:authority.sync',
  'uts:subjects.revoke',
  'uts:device-sessions.end',
  'uts:api-credentials.revoke',
  STS_UTS_SIGNUP_JA4_WRITE.scope,
];

/** The shipped ai-gateway policy's base grants. */
const GATEWAY_BASE_SCOPES = [
  'usage-ingest:usage.publish',
  'o11y:api-metrics.write',
  'ai-gateway-secure-proxy:request.forward',
];

/**
 * The four database URLs of decision D67: the primary of packages/db/src/database-url.ts, then
 * the read replicas of packages/web-shared/src/lib/read-replicas.ts. Production grants them to
 * web and ai-gateway.
 */
const DATABASE_URL_SECRETS = [
  'POSTGRES_URL',
  'POSTGRES_REPLICA_US_URL',
  'POSTGRES_REPLICA_EU_URL',
  'POSTGRES_REPLICA_EU_URL_2',
];

/** The shared-key and database secrets the web policy grants in production. */
const APP_SECRETS = ['INTERNAL_API_SECRET', ...DATABASE_URL_SECRETS];
/** The read-only installation token the production Web target mints for its admin GitHub reads. */
const WEB_PRODUCTION_DYNAMIC = [
  {
    grant: 'github-app-token',
    installation: 'kilo-maintainer',
    repositories: [
      'Kilo-Org/kilocode',
      'Kilo-Org/cloud',
      'Kilo-Org/kilo-marketplace',
      'Kilo-Org/kilocode-legacy',
    ],
    permissions: { members: 'read', pull_requests: 'read' },
    maxPerHour: 60,
  },
];
const WEB_PRODUCTION_SECRETS = [
  ...APP_SECRETS,
  'CLOUD_AGENT_STREAM_TICKET_SECRET',
  'CODE_REVIEW_HEALTH_SECRET',
  'UPTIME_PROBE_SECRET',
  'ADMIN_ACTIONS_FEED_SLACK_WEBHOOK_URL',
  'AI_GATEWAY_PROVIDER_API_KEY',
  'ANACONDA_CLIENT_SECRET',
  'ANTHROPIC_USER_PROFILE_HASH_KEY',
  'APPLE_IAP_PRIVATE_KEY',
  'APPLE_PRIVATE_KEY',
  'ARTIFICIAL_ANALYSIS_API_KEY',
  'BITBUCKET_CLIENT_SECRET',
  'BITBUCKET_CODE_REVIEW_WEBHOOK_SIGNING_KEYS',
  'BYOK_ENCRYPTION_KEY',
  'BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID',
  'BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY',
  'CALLBACK_TOKEN_SECRET',
  'CF_ANALYTICS_ENGINE_TOKEN',
  'CHURNKEY_API_SECRET',
  'CLAUDE_FEDERATION_PRIVATE_KEY',
  'CLOUDFLARE_ANALYTICS_API_TOKEN',
  'CONTRIBUTOR_CHAMPION_TEAM_EMAILS',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
  'CRON_SECRET',
  'CUSTOMERIO_API_KEY',
  'DATA_EXPORT_POSTGRES_URL',
  'DISCORD_BOT_TOKEN',
  'DISCORD_CLIENT_SECRET',
  'DISCORD_OAUTH_BOT_TOKEN',
  'DISCORD_OAUTH_CLIENT_SECRET',
  'DOLTHUB_APP_CLIENT_SECRET',
  'ENKRYPT_API_KEY',
  'EXA_API_KEY',
  'FACTORY_DATABASE_URL',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
  'GITHUB_APP_WEBHOOK_SECRET_PREVIOUS',
  'GITHUB_CLIENT_SECRET',
  'GITHUB_LITE_APP_CLIENT_SECRET',
  'GITHUB_LITE_APP_PRIVATE_KEY',
  'GITHUB_LITE_APP_WEBHOOK_SECRET',
  'GITHUB_LITE_APP_WEBHOOK_SECRET_PREVIOUS',
  'GITLAB_CLIENT_SECRET',
  'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY',
  'GITLAB_PROJECT_WEBHOOK_PREVIOUS_SIGNING_KEY',
  'GIT_TOKEN_SERVICE_WEB_ASSERTION_KEY',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY',
  'IMPACT_ACCOUNT_SID',
  'IMPACT_ADVOCATE_ACCOUNT_SID',
  'IMPACT_ADVOCATE_AUTH_TOKEN',
  'IMPACT_AUTH_TOKEN',
  'ITERABLE_API_KEY',
  'LINEAR_CLIENT_SECRET',
  'LINEAR_WEBHOOK_SECRET',
  'LINKEDIN_CLIENT_SECRET',
  'MAILGUN_API_KEY',
  'MILVUS_TOKEN',
  'MISTRAL_API_KEY',
  'NEXTAUTH_SECRET',
  'OPENAI_CHATGPT_API_KEY',
  'OPENAI_CLIENT_SECRET',
  'OPENROUTER_API_KEY',
  'POSTHOG_PERSONAL_API_KEY',
  'POSTHOG_QUERY_API_KEY',
  'PYLON_API_KEY',
  'PYLON_IDENTITY_SECRET',
  'R2_ACCESS_KEY_ID',
  'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID',
  'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY',
  'R2_API_REQUEST_LOG_ACCESS_KEY_ID',
  'R2_API_REQUEST_LOG_SECRET_ACCESS_KEY',
  'R2_SECRET_ACCESS_KEY',
  'R2_WEBHOOK_EVENTS_ACCESS_KEY_ID',
  'R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY',
  'REDIS_URL',
  'SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL',
  'SLACK_CLIENT_SECRET',
  'SLACK_ENCRYPTION_KEY',
  'SLACK_SIGNING_SECRET',
  'SLACK_USER_FEEDBACK_WEBHOOK_URL',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STYTCH_PROJECT_SECRET',
  'SUPABASE_SERVICE_ROLE_KEY',
  'TURNSTILE_SECRET_KEY',
  'UPSTASH_REDIS_REST_TOKEN',
  'USER_DATA_EXPORT_DISPATCH_SECRET',
  'USER_DELETION_AUDIT_HMAC_KEY',
  'USER_DELETION_ENCRYPTION_KEY',
  'UTS_BROWSER_COHORT_KEY',
  'UTS_KILO_WEB_CLIENT_KEY',
  'WORKOS_API_KEY',
];

/** The shipped web policy's audiences and scopes in production: Bouncer, then its phase 2 C1 calls. */
const WEB_PRODUCTION_AUDIENCES = [
  'usage-ingest',
  'o11y',
  'byok-kms',
  'bouncer',
  'code-review',
  'user-data-export',
  'session-ingest',
  'event-service',
  'security-sync',
  'security-auto-analysis',
  'model-eval-ingest',
  'webhook-agent-ingest',
  'session-sync',
  'notifications',
  'auto-routing',
  'auto-routing-benchmark',
  'kilo-chat',
  'kiloclaw',
  'cloud-agent-next',
  'uts',
  'ai-attribution',
  'uts-feed',
  'git-token-service',
  'github-egress-rest',
  'github-egress-git',
  'sts',
  'internal-read-proxy',
];
const WEB_PRODUCTION_SCOPES = [
  ...WEB_BASE_SCOPES,
  'byok-kms:envelope.create',
  'byok-kms:envelope.decrypt',
  'bouncer:decide',
  'bouncer:usage.write',
  'bouncer:signup.decide',
  'code-review:review.dispatch',
  'code-review:review.status-read',
  'code-review:review.cancel',
  'code-review:review.retry-fresh',
  'user-data-export:internal.dispatch',
  'user-data-export:internal.download',
  'session-ingest:session-access.invalidate',
  'session-ingest:device-sessions.close',
  'event-service:device-sessions.close',
  'session-ingest:account-erasure.delete-leaf',
  'session-ingest:active-sessions.read',
  'session-ingest:session-rename.notify',
  'session-ingest:workspace-updates.notify',
  'security-sync:manual-sync.enqueue',
  'security-sync:dismiss-finding.enqueue',
  'security-auto-analysis:internal.call',
  'model-eval-ingest:internal.call',
  'webhook-agent-ingest:internal.call',
  'session-sync:internal.call',
  'session-sync:summaries.read',
  'session-sync:transcript.read',
  'notifications:internal.call',
  'auto-routing:admin.read',
  'auto-routing:admin.write',
  'auto-routing-benchmark:admin.read',
  'auto-routing-benchmark:admin.write',
  'auto-routing-benchmark:routing-tables.read',
  'kilo-chat:messages.post-as-user',
  'kiloclaw:platform.web.call',
  'cloud-agent-next:session.prepare',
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
  'uts:accounts.import',
  'uts:accounts.read',
  'uts:ci-bot-account.provision',
  'uts:token-exchange',
  'uts:work-grant.revoke',
  'uts:grants.live.read',
  'uts:selected-organization-grants.current',
  'uts:workflow-token.mint',
  STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE.scope,
  'uts:keys.revoke-kid',
  'uts:recovery.clear',
  'uts:browser-sessions.end',
  'uts:authority.sync',
  'uts:subjects.revoke',
  'uts:device-sessions.end',
  'uts:api-credentials.revoke',
  'uts:discord-stream.issue',
  STS_UTS_SIGNUP_JA4_WRITE.scope,
  STS_UTS_PAT_LOOKUP.scope,
  'ai-attribution:admin.read',
  'ai-attribution:admin.write',
  'uts-feed:revocation.read',
  'git-token-service:github-user-authorizations.disconnect',
  'git-token-service:github-user-authorizations.token',
  'git-token-service:gitlab-credentials.resolve',
  'git-token-service:bitbucket.repositories.read',
  'git-token-service:bitbucket.workspace-access-token',
  'git-token-service:bitbucket.pull-request.read',
  'git-token-service:bitbucket.webhooks.ensure',
  'git-token-service:bitbucket.webhooks.delete',
  'github-egress-rest:web',
  'github-egress-git:web',
  'sts:secret-crud',
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE.scope,
];

/** The shipped ai-gateway policy's audiences and scopes in production. */
const GATEWAY_PRODUCTION_AUDIENCES = [
  'usage-ingest',
  'o11y',
  'ai-gateway-secure-proxy',
  'byok-kms',
  'bouncer',
  'web',
  'auto-routing',
  'auto-routing-benchmark',
  'notifications',
  'uts-feed',
  'uts',
];
const GATEWAY_PRODUCTION_SCOPES = [
  ...GATEWAY_BASE_SCOPES,
  'byok-kms:envelope.create',
  'byok-kms:envelope.decrypt',
  'bouncer:decide',
  'bouncer:usage.write',
  'web:usage.region-handoff.record',
  'web:bot-link.validate',
  'auto-routing:decide',
  'auto-routing:classify',
  'auto-routing-benchmark:routing-tables.read',
  'auto-routing-benchmark:case-inference',
  'notifications:low-balance.dispatch',
  'uts-feed:revocation.read',
  'uts:pats.lookup',
  'uts:bot-keys.lookup',
];
const GATEWAY_PRODUCTION_SECRETS = [
  ...DATABASE_URL_SECRETS,
  'AUTO_ROUTING_DECISION_SECRET',
  'NEXTAUTH_SECRET',
  'AI_GATEWAY_PROVIDER_API_KEY',
  'ANTHROPIC_USER_PROFILE_HASH_KEY',
  'CLAUDE_FEDERATION_PRIVATE_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
  'ENKRYPT_API_KEY',
  'MAILGUN_API_KEY',
  'OPENAI_CHATGPT_API_KEY',
  'OPENAI_CLIENT_SECRET',
  'OPENROUTER_API_KEY',
  'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID',
  'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY',
  'R2_API_REQUEST_LOG_ACCESS_KEY_ID',
  'R2_API_REQUEST_LOG_SECRET_ACCESS_KEY',
  'SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL',
  'STRIPE_SECRET_KEY',
  'UPSTASH_REDIS_REST_TOKEN',
];

function withGrants(grants: string): string {
  return `${valid}${grants}`;
}

function expectGrantThrow(grants: string, fragment: string): void {
  expect(() =>
    loadPolicies({ 'app-one.yaml': withGrants(grants) }, { scopeRegistry: REGISTRY })
  ).toThrow(fragment);
}

describe('policy token grants', () => {
  it('defaults to no audience, no scope and no dynamic grant', () => {
    const policy = loadPolicies({ 'app-one.yaml': valid }).get('production', 'app-one');
    expect(policy).toMatchObject({ audiences: [], scopes: [], dynamic: [] });
  });

  it('derives its audiences from its scopes, once each in first-use order', () => {
    const index = loadPolicies(
      {
        'app-one.yaml': withGrants(
          `scopes: ['gateway:models.read', 'o11y:alerts.read', 'gateway:usage.write']\n`
        ),
      },
      { scopeRegistry: REGISTRY }
    );
    expect(index.get('production', 'app-one')).toMatchObject({
      audiences: ['gateway', 'o11y'],
      scopes: ['gateway:models.read', 'o11y:alerts.read', 'gateway:usage.write'],
    });
  });

  it('refuses a scope outside the registry', () => {
    expectGrantThrow(
      `scopes: ['gateway:admin']\n`,
      'scope gateway:admin is not in STS_SCOPE_REGISTRY'
    );
  });

  it('refuses a workload-pinned scope for a workload outside the shared allowlist', () => {
    expectGrantThrow(
      `scopes: ['${STS_O11Y_API_METRICS_WRITE.scope}']\n`,
      `scope ${STS_O11Y_API_METRICS_WRITE.scope} may only be granted to workloads ${STS_SCOPE_WORKLOADS[STS_O11Y_API_METRICS_WRITE.scope].join(', ')}`
    );
    expect(() =>
      loadPolicies({
        'app-one.yaml': withGrants(
          `scopes: []\nenvironmentGrants:\n  production:\n    scopes: ['${STS_O11Y_ALERTING_READ.scope}']\n`
        ),
      })
    ).toThrow(
      `production: scope ${STS_O11Y_ALERTING_READ.scope} may only be granted to workloads ${STS_SCOPE_WORKLOADS[STS_O11Y_ALERTING_READ.scope].join(', ')}`
    );
  });

  it.each([STS_AI_ATTRIBUTION_ADMIN_READ, STS_AI_ATTRIBUTION_ADMIN_WRITE])(
    'refuses $scope for a workload outside the shared allowlist',
    adminScope => {
      expectGrantThrow(
        `scopes: ['${adminScope.scope}']\n`,
        `scope ${adminScope.scope} may only be granted to workloads ${STS_SCOPE_WORKLOADS[adminScope.scope].join(', ')}`
      );
    }
  );

  it('refuses uts:bot-token.mint for workloads outside the canonical allowlist', () => {
    const message = `scope ${UTS_BOT_TOKEN_MINT_SCOPE} may only be granted to workloads ${UTS_BOT_TOKEN_MINT_WORKLOADS.join(', ')}`;
    const sourceFor = (workload: string) =>
      `${valid.replace('workload: app-one', `workload: ${workload}`)}scopes: ['${UTS_BOT_TOKEN_MINT_SCOPE}']\n`;
    for (const workload of ['app-one', ...RETIRED_GATEWAY_CI_BOT_WORKLOADS]) {
      expect(() => loadPolicies({ [`${workload}.yaml`]: sourceFor(workload) })).toThrow(message);
    }
  });

  it.each([
    STS_AUTO_ROUTING_ADMIN_READ,
    STS_AUTO_ROUTING_ADMIN_WRITE,
    STS_AUTO_ROUTING_DECIDE,
    STS_AUTO_ROUTING_CLASSIFY,
  ])('refuses $scope for a workload outside the shared allowlist', autoRoutingScope => {
    expectGrantThrow(
      `scopes: ['${autoRoutingScope.scope}']\n`,
      `scope ${autoRoutingScope.scope} may only be granted to workloads ${STS_SCOPE_WORKLOADS[autoRoutingScope.scope].join(', ')}`
    );
  });

  it.each([
    'cloud-agent-next:session.prepare',
    'cloud-agent-next:balance.bypass',
    'internal-read-proxy:posthog.read',
    'internal-read-proxy:tokens.manage',
    'web:scim.sync',
    'web:security-notifications.dispatch',
  ])('refuses %s for a workload outside the shared allowlist', scope => {
    const allowlist = STS_SCOPE_WORKLOADS[scope as keyof typeof STS_SCOPE_WORKLOADS];
    expect(() => loadPolicies({ 'app-one.yaml': withGrants(`scopes: ['${scope}']\n`) })).toThrow(
      `scope ${scope} may only be granted to workloads ${allowlist.join(', ')}`
    );
  });

  it.each(['uts:token-exchange', 'uts:work-grant.revoke'])(
    'refuses %s for a workload with no UTS exchange rule',
    scope => {
      expect(() => loadPolicies({ 'app-one.yaml': withGrants(`scopes: ['${scope}']\n`) })).toThrow(
        scope === 'uts:token-exchange'
          ? 'requires a UTS exchange rule for workload app-one in production'
          : 'requires a UTS work-grant exchange rule for workload app-one in production'
      );
    }
  );

  it('allows dev-stack on the local cloud-agent-next scopes in development only', () => {
    const scopes = `scopes: ['cloud-agent-next:session.prepare']\n`;
    const devStack = valid
      .replace('workload: app-one', 'workload: dev-stack')
      .replace('environments: [production]', 'environments: [development]');
    const local = loadPolicies({ 'dev-stack.yaml': `${devStack}${scopes}` });
    expect(local.get('development', 'dev-stack')?.scopes).toEqual([
      'cloud-agent-next:session.prepare',
    ]);
    const production = valid.replace('workload: app-one', 'workload: dev-stack');
    expect(() => loadPolicies({ 'dev-stack.yaml': `${production}${scopes}` })).toThrow(
      `scope cloud-agent-next:session.prepare may only be granted to workloads ${STS_SCOPE_WORKLOADS['cloud-agent-next:session.prepare'].join(', ')}`
    );
  });

  it('refuses any policy that grants the reserved denied probe or its audience, whatever the registry says', () => {
    const probe = `scopes: ['canary:denied-probe']\n`;
    // The shipped registry lists the probe, so only its reservation refuses it.
    expect(() => loadPolicies({ 'app-one.yaml': withGrants(probe) })).toThrow(
      'scope canary:denied-probe is reserved and no policy may grant it'
    );
    expect(() =>
      loadPolicies(
        { 'app-one.yaml': withGrants(probe) },
        { scopeRegistry: { ...REGISTRY, canary: { scopes: ['canary:denied-probe'] } } }
      )
    ).toThrow('scope canary:denied-probe is reserved and no policy may grant it');
    expect(() =>
      loadPolicies(
        {
          'app-one.yaml': withGrants(`scopes: ['canary:other', 'web:sts.canary']\n`),
        },
        {
          scopeRegistry: {
            canary: { scopes: ['canary:denied-probe', 'canary:other'] },
            web: { scopes: ['web:sts.canary'] },
          },
        }
      )
    ).toThrow('audience canary is reserved and no policy may grant it');
    // The shipped web policy, which sends the probe, grants neither.
    expect(policyIndex.get('production', 'web')).toMatchObject({
      audiences: WEB_PRODUCTION_AUDIENCES,
      scopes: WEB_PRODUCTION_SCOPES,
    });
  });

  it('refuses an audience equal to the workload, duplicate scopes, and an unknown dynamic grant', () => {
    expect(() =>
      loadPolicies(
        {
          'o11y.yaml': `
workload: o11y
environments: [production]
identity:
  kind: worker-binding
secrets: []
scopes: ['o11y:alerts.read']
`,
        },
        { scopeRegistry: REGISTRY }
      )
    ).toThrow('audience o11y is the workload itself');
    expectGrantThrow(
      `scopes: ['gateway:models.read', 'gateway:models.read']\n`,
      'scopes contains a duplicate'
    );
    expectGrantThrow(`dynamic: [ci_migration_role]\n`, 'does not match the policy schema');
    expectGrantThrow(
      `dynamic:\n  - grant: cloudflare-deploy-token\n    maxTtlSeconds: 3600\n    defaultTtlSeconds: 3600\n    maxActive: 1\n`,
      'does not match the policy schema'
    );
  });

  it('checks shipped policies against the shipped registry, which lists only the pilot scopes', () => {
    expect(() =>
      loadPolicies({
        'app-one.yaml': withGrants(`scopes: ['gateway:models.read']\n`),
      })
    ).toThrow('is not in STS_SCOPE_REGISTRY');
  });

  it('lists added and removed audience and scope grants in the policy.changed event', () => {
    const before = loadPolicies(
      {
        'app-one.yaml': withGrants(`scopes: ['gateway:models.read']\n`),
      },
      { scopeRegistry: REGISTRY }
    );
    const after = loadPolicies(
      {
        'app-one.yaml': withGrants(`scopes: ['gateway:usage.write', 'o11y:alerts.read']\n`),
      },
      { scopeRegistry: REGISTRY }
    );
    const event = policyChangedEvent({
      environment: 'production',
      policyHash: 'after',
      previousPolicyHash: 'before',
      previous: before.snapshot('production'),
      current: after.snapshot('production'),
      previousAliases: [],
      currentAliases: [],
    });
    expect(event.data.attributes).toMatchObject({
      addedAudiences: ['app-one:o11y'],
      removedAudiences: [],
      addedScopes: ['app-one:gateway:usage.write', 'app-one:o11y:alerts.read'],
      removedScopes: ['app-one:gateway:models.read'],
      audiencesTruncated: false,
      scopesTruncated: false,
      addedSecrets: [],
      removedSecrets: [],
    });
  });

  it('says so when no Worker version can be attributed', () => {
    const event = policyChangedEvent({
      environment: 'production',
      policyHash: 'after',
      previousPolicyHash: 'before',
      previous: [],
      current: [],
      previousAliases: [],
      currentAliases: [],
    });
    expect(event.data.attributes).toMatchObject({ attributionSource: 'unspecified' });
    expect(event.data.attributes).not.toHaveProperty('scriptVersionId');
    expect(event.data.attributes).not.toHaveProperty('gitSha');
  });

  it('names the Worker version and the deploy git SHA that recomputed the policy', () => {
    const event = policyChangedEvent({
      environment: 'production',
      policyHash: 'after',
      previousPolicyHash: 'before',
      previous: [],
      current: [],
      previousAliases: [],
      currentAliases: [],
      attribution: {
        attributionSource: 'worker-version-metadata',
        scriptVersionId: '5c1b0b5e-0d5e-4f3a-9a0e-6b0d7f4e2a11',
        gitSha: '0123456789abcdef0123456789abcdef01234567',
      },
    });
    expect(event.data.attributes).toMatchObject({
      attributionSource: 'worker-version-metadata',
      scriptVersionId: '5c1b0b5e-0d5e-4f3a-9a0e-6b0d7f4e2a11',
      gitSha: '0123456789abcdef0123456789abcdef01234567',
    });
    expect(event.data.attributes).not.toHaveProperty('buildTag');
  });

  it('moves the policy hash when a deploy grant changes its intended scripts or routes', async () => {
    const deploy = (lists: string) => `workload: ci-deploy-x
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main]
  events: [workflow_run, schedule, workflow_dispatch]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: bdbcd690c763475a985e8641dddc09f7, name: Workers Containers Write, scope: account }
${lists}    maxActive: 2
    maxPerHour: 12
`;
    const base = loadPolicies({ 'ci-deploy-x.yaml': deploy('    intendedScripts: [web]\n') });
    const scripts = loadPolicies({
      'ci-deploy-x.yaml': deploy('    intendedScripts: [web, o11y]\n'),
    });
    const routes = loadPolicies({
      'ci-deploy-x.yaml': deploy(
        '    intendedScripts: [web]\n    intendedRoutes: ["example.com/*"]\n'
      ),
    });
    expect(base.snapshot('production')[0]?.dynamic).not.toEqual(
      scripts.snapshot('production')[0]?.dynamic
    );
    expect(await base.hash('production')).not.toBe(await scripts.hash('production'));
    expect(await base.hash('production')).not.toBe(await routes.hash('production'));
  });

  it('refuses two policies mapping one script tag, and a shared policy mapping a dedicated script', () => {
    const deploy = (
      workload: string,
      workflow: string,
      script: string,
      tag: string
    ) => `workload: ${workload}
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/${workflow}@refs/heads/main]
  events: [workflow_dispatch]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: e086da7e2179491d91ee5f35b3ca210a, name: Workers Scripts Write, scope: account }
    intendedScripts: [${script}]
    scriptTags: { ${script}: '${tag}' }
    maxActive: 2
    maxPerHour: 12
`;
    const tag = 'a'.repeat(32);
    expect(() =>
      loadPolicies({
        'ci-deploy-a.yaml': deploy('ci-deploy-a', 'deploy-a.yml', 'web-a', tag),
        'ci-deploy-b.yaml': deploy('ci-deploy-b', 'deploy-b.yml', 'web-b', tag),
      })
    ).toThrow(/map the same Cloudflare script tag/);
    expect(() =>
      loadPolicies({
        'ci-deploy-a.yaml': deploy('ci-deploy-a', 'deploy-a.yml', 'sts', tag),
      })
    ).toThrow(/only ci-deploy-sts may/);
    expect(() =>
      loadPolicies({
        'ci-deploy-sts.yaml': deploy('ci-deploy-sts', 'deploy-sts.yml', 'sts', tag),
      })
    ).toThrow(/must map its reserved script sts to the reserved script tag/);
    expect(() =>
      loadPolicies({
        'ci-deploy-sts.yaml': deploy(
          'ci-deploy-sts',
          'deploy-sts.yml',
          'sts',
          '1c85818c62ee49379f27b2592db9330a'
        ),
      })
    ).not.toThrow();
    // The dedicated tag VALUES are pinned too: another workload may not borrow the sts
    // production tag under a different script name, in any environment.
    expect(() =>
      loadPolicies({
        'ci-deploy-a.yaml': deploy(
          'ci-deploy-a',
          'deploy-a.yml',
          'web-a',
          '1c85818c62ee49379f27b2592db9330a'
        ),
      })
    ).toThrow(/reserved for ci-deploy-sts/);
    // Uniqueness is account-wide, not per environment: the same tag under two workloads
    // in different environments still names one script in the shared Cloudflare account.
    const developmentDeploy = deploy('ci-deploy-b', 'deploy-b.yml', 'web-b', tag)
      .replace('environments: [production]', 'environments: [development]')
      .replace('environment: production', 'environment: development');
    expect(() =>
      loadPolicies({
        'ci-deploy-a.yaml': deploy('ci-deploy-a', 'deploy-a.yml', 'web-a', tag),
        'ci-deploy-b.yaml': developmentDeploy,
      })
    ).toThrow(/map the same Cloudflare script tag/);
  });

  it('moves the policy hash when a migration lease statement timeout changes', async () => {
    const lease = (timeouts: string) => `workload: ci-prod-operator-x
environments: [development]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: development-operator-scripts-x
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/db-operator.yml@refs/heads/main]
  events: [workflow_dispatch]
secrets: []
dynamic:
  - grant: db-migration-lease
    target: app-readonly
    ttlSeconds: 1800
    maxPerRun: 2
    maxPerHour: 30
${timeouts}`;
    const base = loadPolicies({
      'ci-prod-operator-x.yaml': lease(
        '    defaultStatementTimeoutMs: 120000\n    maxStatementTimeoutMs: 1800000\n'
      ),
    });
    const defaultChanged = loadPolicies({
      'ci-prod-operator-x.yaml': lease(
        '    defaultStatementTimeoutMs: 60000\n    maxStatementTimeoutMs: 1800000\n'
      ),
    });
    const maxChanged = loadPolicies({
      'ci-prod-operator-x.yaml': lease(
        '    defaultStatementTimeoutMs: 120000\n    maxStatementTimeoutMs: 900000\n'
      ),
    });
    // The snapshot's dynamic key names both timeouts, so a change moves the hash even though
    // the grant's bounds and target are unchanged.
    expect(base.snapshot('development')[0]?.dynamic).not.toEqual(
      defaultChanged.snapshot('development')[0]?.dynamic
    );
    expect(base.snapshot('development')[0]?.dynamic).not.toEqual(
      maxChanged.snapshot('development')[0]?.dynamic
    );
    expect(await base.hash('development')).not.toBe(await defaultChanged.hash('development'));
    expect(await base.hash('development')).not.toBe(await maxChanged.hash('development'));
  });

  it('moves the policy hash when a permission group is renamed', async () => {
    const deploy = (groupName: string) => `workload: ci-deploy-x
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main]
  events: [workflow_run, schedule, workflow_dispatch]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: bdbcd690c763475a985e8641dddc09f7, name: ${groupName}, scope: account }
    maxActive: 2
    maxPerHour: 12
`;
    const pinsWithName = (name: string): CloudflareDeployPins => ({
      ...CLOUDFLARE_DEPLOY_PINS,
      allowedGroups: [
        ...CLOUDFLARE_DEPLOY_PINS.allowedGroups.filter(
          group => group.id !== 'bdbcd690c763475a985e8641dddc09f7'
        ),
        { id: 'bdbcd690c763475a985e8641dddc09f7', name, scope: 'account' },
      ],
    });
    const base = loadPolicies(
      { 'ci-deploy-x.yaml': deploy('Workers Containers Write') },
      { cloudflareDeployPins: pinsWithName('Workers Containers Write') }
    );
    const renamed = loadPolicies(
      { 'ci-deploy-x.yaml': deploy('Workers Routes Write') },
      { cloudflareDeployPins: pinsWithName('Workers Routes Write') }
    );
    expect(base.snapshot('production')[0]?.dynamic).not.toEqual(
      renamed.snapshot('production')[0]?.dynamic
    );
    expect(await base.hash('production')).not.toBe(await renamed.hash('production'));
    // Under the default canonical pins, a declared name that differs from the pinned name is refused.
    expect(() => loadPolicies({ 'ci-deploy-x.yaml': deploy('Workers Routes Write') })).toThrow(
      'is not an allowed deploy group'
    );
  });

  it('moves the policy hash for a limit or tag change, and not for grant list order', async () => {
    const deploy = (extra: string, maxPerHour: number) => `workload: ci-deploy-x
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main]
  events: [workflow_run, schedule, workflow_dispatch]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: bdbcd690c763475a985e8641dddc09f7, name: Workers Containers Write, scope: account }
${extra}    maxActive: 2
    maxPerHour: ${maxPerHour}
`;
    const tagged = (tag: string) =>
      "    intendedScripts: [web]\n    scriptTags: { web: '" + tag + "' }\n";
    const base = loadPolicies({ 'ci-deploy-x.yaml': deploy(tagged('a'.repeat(32)), 12) });
    const limited = loadPolicies({ 'ci-deploy-x.yaml': deploy(tagged('a'.repeat(32)), 11) });
    const retagged = loadPolicies({ 'ci-deploy-x.yaml': deploy(tagged('b'.repeat(32)), 12) });
    const scripts = loadPolicies({
      'ci-deploy-x.yaml': deploy('    intendedScripts: [web, o11y]\n', 12),
    });
    const reordered = loadPolicies({
      'ci-deploy-x.yaml': deploy('    intendedScripts: [o11y, web]\n', 12),
    });
    // Unlike the deployed-token coverage fingerprint (deploy-token.test.ts), the policy hash
    // counts limits: a narrower limit is a policy change even at identical coverage.
    expect(base.snapshot('production')[0]?.dynamic).not.toEqual(
      limited.snapshot('production')[0]?.dynamic
    );
    expect(await base.hash('production')).not.toBe(await limited.hash('production'));
    expect(base.snapshot('production')[0]?.dynamic).not.toEqual(
      retagged.snapshot('production')[0]?.dynamic
    );
    expect(await base.hash('production')).not.toBe(await retagged.hash('production'));
    // The snapshot sorts each list, so declaration order alone changes nothing.
    expect(reordered.snapshot('production')[0]?.dynamic).toEqual(
      scripts.snapshot('production')[0]?.dynamic
    );
    expect(await reordered.hash('production')).toBe(await scripts.hash('production'));
  });

  it('accepts permissionGroupsByScript narrowing the base groups, and moves the policy hash', async () => {
    const deploy = (narrowing: string) => `workload: ci-deploy-x
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main]
  events: [workflow_run, schedule, workflow_dispatch]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: bdbcd690c763475a985e8641dddc09f7, name: Workers Containers Write, scope: account }
      - { id: '366f57075ffc42689627bcf8242a1b6d', name: Queues Write, scope: account }
    intendedScripts: [web]
    scriptTags: { web: '${'a'.repeat(32)}' }
${narrowing}    maxActive: 2
    maxPerHour: 12
`;
    const narrowing = (entries: string) => `    permissionGroupsByScript:\n${entries}`;
    const base = loadPolicies({ 'ci-deploy-x.yaml': deploy('') });
    const narrowed = loadPolicies({
      'ci-deploy-x.yaml': deploy(narrowing(`      web: ['bdbcd690c763475a985e8641dddc09f7']\n`)),
    });
    expect(narrowed.get('production', 'ci-deploy-x')).not.toBeNull();
    expect(base.snapshot('production')[0]?.dynamic).not.toEqual(
      narrowed.snapshot('production')[0]?.dynamic
    );
    expect(await base.hash('production')).not.toBe(await narrowed.hash('production'));

    // A group the base set does not list (though pinned) is not a narrowing.
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(narrowing(`      web: ['09b2857d1c31407795e75e3fed8617a1']\n`)),
      })
    ).toThrow(
      /permissionGroupsByScript for web names group .* which permissionGroups does not list/
    );
    // A group outside the pins is refused however it is listed.
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(narrowing(`      web: ['${'1'.repeat(32)}']\n`)),
      })
    ).toThrow(/permissionGroupsByScript for web names group .* is not an allowed deploy group/);
    // A script the grant does not tag cannot carry a narrowing.
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(
          narrowing(`      other: ['bdbcd690c763475a985e8641dddc09f7']\n`)
        ),
      })
    ).toThrow(/permissionGroupsByScript names other, which scriptTags does not list/);
    // Without `scriptTags` at all, mint can never select the script, so the narrowing is
    // refused at load time even for an intended script.
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(
          narrowing(`      web: ['bdbcd690c763475a985e8641dddc09f7']\n`)
        ).replace(`    scriptTags: { web: '${'a'.repeat(32)}' }\n`, ''),
      })
    ).toThrow(/permissionGroupsByScript names web, which scriptTags does not list/);
  });

  it('accepts zonesByScript narrowing zones per script, moves the policy hash, and refuses invalid entries', async () => {
    const kiloapps = '9f7103cbcadbe93a052c120f231e8507';
    const kilosessions = '947a49e543b03ac79e48ac4d37159165';
    const kiloclaw = '3edc43fcb932d0f7678af035a2dc1faf';
    const deploy = (extra: string) => `workload: ci-deploy-x
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main]
  events: [workflow_run, schedule, workflow_dispatch]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: bdbcd690c763475a985e8641dddc09f7, name: Workers Containers Write, scope: account }
      - { id: '28f4b596e7d643029c524985477ae49a', name: Workers Routes Write, scope: zone }
    zones: ['${kiloapps}', '${kilosessions}']
    intendedScripts: [web, worker]
    scriptTags:
      web: '${'a'.repeat(32)}'
      worker: '${'b'.repeat(32)}'
    intendedRoutes: ['a.kiloapps.io/*']
    intendedRoutesByScript:
      web: ['a.kiloapps.io/*']
${extra}    maxActive: 2
    maxPerHour: 12
`;
    const base = loadPolicies({ 'ci-deploy-x.yaml': deploy('') });
    const narrowed = loadPolicies({
      'ci-deploy-x.yaml': deploy(
        `    permissionGroupsByScript:
      web: ['bdbcd690c763475a985e8641dddc09f7', '28f4b596e7d643029c524985477ae49a']
      worker: ['bdbcd690c763475a985e8641dddc09f7']
    zonesByScript:
      web: ['${kiloapps}']
`
      ),
    });
    expect(narrowed.get('production', 'ci-deploy-x')).not.toBeNull();
    expect(await base.hash('production')).not.toBe(await narrowed.hash('production'));

    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    zonesByScript:\n      other: ['${kiloapps}']\n`),
      })
    ).toThrow(/zonesByScript names other, which scriptTags does not list/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(
          `    zonesByScript:\n      web: ['${kiloclaw}']\n      worker: ['${kilosessions}']\n`
        ),
      })
    ).toThrow(/zonesByScript for web names zone .* which zones does not list/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(
          `    zonesByScript:\n      web: ['${kiloapps}', '${kiloapps}']\n      worker: ['${kilosessions}']\n`
        ),
      })
    ).toThrow(/zonesByScript for web lists a zone twice/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(
          `    zonesByScript:\n      web: []\n      worker: ['${kilosessions}']\n`
        ),
      })
    ).toThrow();
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(
          `    permissionGroupsByScript:\n      web: ['bdbcd690c763475a985e8641dddc09f7']\n      worker: ['bdbcd690c763475a985e8641dddc09f7', '28f4b596e7d643029c524985477ae49a']\n    zonesByScript:\n      web: ['${kiloapps}']\n      worker: ['${kilosessions}']\n`
        ),
      })
    ).toThrow(/zonesByScript must map web only if it has a zone-scoped permission group/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    zonesByScript:\n      web: ['${kiloapps}']\n`),
      })
    ).toThrow(/zonesByScript must map worker only if it has a zone-scoped permission group/);
  });

  it('resolves symbolic Cloudflare catalog keys and zones to the exact explicit records', async () => {
    const group = (id: string, name: string, scope: 'account' | 'zone') =>
      `      - { id: ${id}, name: ${name}, scope: ${scope} }\n`;
    const deploy = (groups: string, zones: string, extra = '') => `workload: ci-deploy-x
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main]
  events: [workflow_run, schedule, workflow_dispatch]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
${groups}    zones:
${zones}    intendedScripts: [web]
    scriptTags: { web: '${'a'.repeat(32)}' }
    intendedRoutes: ['a.kiloapps.io/*']
    intendedRoutesByScript:
      web: ['a.kiloapps.io/*']
${extra}    maxActive: 2
    maxPerHour: 12
`;
    const scriptsWriteId = 'e086da7e2179491d91ee5f35b3ca210a';
    const routesWriteId = '28f4b596e7d643029c524985477ae49a';
    const zoneReadId = 'c8fed203ed3043cba015a93ad1616f1f';
    const kiloappsZoneId = '9f7103cbcadbe93a052c120f231e8507';
    const symbolic = deploy(
      '      - workersScriptsWrite\n      - workersRoutesWrite\n      - zoneRead\n',
      '      - kiloapps.io\n',
      `    permissionGroupsByScript:
      web: [workersRoutesWrite, zoneRead]
    zonesByScript:
      web: [kiloapps.io]
`
    );
    const explicit = deploy(
      group(scriptsWriteId, 'Workers Scripts Write', 'account') +
        group(routesWriteId, 'Workers Routes Write', 'zone') +
        group(zoneReadId, 'Zone Read', 'zone'),
      `      - '${kiloappsZoneId}'\n`,
      `    permissionGroupsByScript:
      web: ['${routesWriteId}', '${zoneReadId}']
    zonesByScript:
      web: ['${kiloappsZoneId}']
`
    );

    expect(parsePolicySources({ 'ci-deploy-x.yaml': symbolic })).toEqual(
      parsePolicySources({ 'ci-deploy-x.yaml': explicit })
    );
    // Raw symbolic YAML resolves in PolicySchema itself, without parsePolicySources pre-resolving.
    expect(PolicySchema.parse(parseYaml(symbolic)).dynamic[0]).toMatchObject({
      permissionGroups: [
        { id: scriptsWriteId, name: 'Workers Scripts Write', scope: 'account' },
        { id: routesWriteId, name: 'Workers Routes Write', scope: 'zone' },
        { id: zoneReadId, name: 'Zone Read', scope: 'zone' },
      ],
      zones: [kiloappsZoneId],
      permissionGroupsByScript: { web: [routesWriteId, zoneReadId] },
      zonesByScript: { web: [kiloappsZoneId] },
    });
    const fromSymbolic = loadPolicies({ 'ci-deploy-x.yaml': symbolic });
    const fromExplicit = loadPolicies({ 'ci-deploy-x.yaml': explicit });
    expect(fromSymbolic.get('production', 'ci-deploy-x')).toEqual(
      fromExplicit.get('production', 'ci-deploy-x')
    );
    expect(fromSymbolic.snapshot('production')).toEqual(fromExplicit.snapshot('production'));
    expect(await fromSymbolic.hash('production')).toBe(await fromExplicit.hash('production'));
    expect(await fromSymbolic.workloadHash('production', 'ci-deploy-x')).toBe(
      await fromExplicit.workloadHash('production', 'ci-deploy-x')
    );
    expect(fromSymbolic.get('production', 'ci-deploy-x')?.dynamic[0]).toMatchObject({
      permissionGroups: [
        { id: scriptsWriteId, name: 'Workers Scripts Write', scope: 'account' },
        { id: routesWriteId, name: 'Workers Routes Write', scope: 'zone' },
        { id: zoneReadId, name: 'Zone Read', scope: 'zone' },
      ],
      zones: [kiloappsZoneId],
      permissionGroupsByScript: { web: [routesWriteId, zoneReadId] },
      zonesByScript: { web: [kiloappsZoneId] },
    });
  });

  it('fails closed on unknown Cloudflare catalog keys and zone names', () => {
    const deploy = (groups: string, zones: string, extra = '') => `workload: ci-deploy-x
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main]
  events: [workflow_run, schedule, workflow_dispatch]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
${groups}    zones:
${zones}    intendedScripts: [web]
    scriptTags: { web: '${'a'.repeat(32)}' }
    intendedRoutes: ['a.kiloapps.io/*']
    intendedRoutesByScript:
      web: ['a.kiloapps.io/*']
${extra}    maxActive: 2
    maxPerHour: 12
`;
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy('      - workersNonexistent\n', '      - kiloapps.io\n'),
      })
    ).toThrow(/does not match the policy schema/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy('      - workersScriptsWrite\n', '      - unknown.example\n'),
      })
    ).toThrow(/does not match the policy schema/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(
          '      - workersScriptsWrite\n      - workersRoutesWrite\n',
          '      - kiloapps.io\n',
          `    permissionGroupsByScript:
      web: [workersNonexistent]
`
        ),
      })
    ).toThrow(/does not match the policy schema/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(
          '      - workersScriptsWrite\n      - workersRoutesWrite\n',
          '      - kiloapps.io\n',
          `    zonesByScript:
      web: [unknown.example]
`
        ),
      })
    ).toThrow(/does not match the policy schema/);
  });

  it('rejects more than 256 distinct merged secrets at load time', () => {
    const secret = (index: number) => `SECRET_${index}`;
    const base = Array.from({ length: 256 }, (_unused, index) => secret(index));
    const source = `
workload: app-one
environments: [production]
identity:
  kind: worker-binding
secrets: [${base.join(', ')}]
environmentGrants:
  production:
    secrets: [${secret(256)}]
`;
    expect(() => loadPolicies({ 'app-one.yaml': source })).toThrow(
      'above the 256 a bundle can carry'
    );
  });

  it('stores a policy without token grants in the snapshot format of the version before grants', () => {
    // The strict parser of the version before token grants: a rollback to it must read the snapshot.
    const BaseSnapshotEntrySchema = z.strictObject({
      workload: z.string(),
      environments: z.array(z.string()),
      identity: z.string(),
      secrets: z.array(z.string()),
    });
    const [entry] = loadPolicies({ 'app-one.yaml': valid }).snapshot('production');
    expect(BaseSnapshotEntrySchema.safeParse(entry).success).toBe(true);
  });
});

const valid = `
workload: app-one
environments: [production]
identity:
  kind: worker-binding
secrets: [APP_ONE_SECRET]
`;

function expectThrow(sources: Record<string, string>, fragment: string): void {
  expect(() => loadPolicies(sources)).toThrow(fragment);
}

describe('policy schema', () => {
  it('derives every STS policy secret field from the shared constants', () => {
    expect(Object.keys(PolicyInputSchema.shape).sort()).toEqual(
      [
        'workload',
        'environments',
        'identity',
        'sharedFolder',
        'scopes',
        'dynamic',
        'environmentGrants',
        ...STS_POLICY_SECRET_FIELDS,
      ].sort()
    );
    expect(Object.keys(EnvironmentGrantsInputSchema.shape).sort()).toEqual(
      ['scopes', 'dynamic', ...STS_POLICY_ENV_GRANT_SECRET_FIELDS].sort()
    );
  });

  it('rejects an unknown field at any level', () => {
    expectThrow({ 'app-one.yaml': `${valid}owner: someone\n` }, 'does not match the policy schema');
    expectThrow(
      {
        'app-one.yaml': `
workload: app-one
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '10'
  app: app-one
  appId: '20'
  machine: m1
secrets: [APP_ONE_SECRET]
`,
      },
      'does not match the policy schema'
    );
  });

  it('rejects a file whose name is not its workload', () => {
    expectThrow({ 'other.yaml': valid }, 'must be named app-one.yaml');
  });

  it('rejects an empty environment list and a duplicate entry', () => {
    expectThrow(
      { 'app-one.yaml': valid.replace('environments: [production]', 'environments: []') },
      'does not match the policy schema'
    );
    expectThrow(
      {
        'app-one.yaml': valid.replace(
          'environments: [production]',
          'environments: [production, production]'
        ),
      },
      'environments contains a duplicate'
    );
  });

  it('rejects a secret name that is not canonical', () => {
    expectThrow(
      { 'app-one.yaml': valid.replace('APP_ONE_SECRET', 'APP_ONE_SECRET_PROD') },
      'carries an environment suffix'
    );
  });

  it('flags truncation of long alias entries and of oversized alias lists', () => {
    const longAlias = `production:app-one:${'A'.repeat(128)}->${'B'.repeat(128)}`;
    const oldAliases = Array.from(
      { length: 257 },
      (_, i) => `production:app-one:KEY_${i}->CANONICAL`
    );
    const context = {
      environment: 'production' as const,
      policyHash: 'after',
      previousPolicyHash: 'before',
      previous: [],
      current: [],
    };
    const long = policyChangedEvent({
      ...context,
      previousAliases: [],
      currentAliases: [longAlias],
    });
    expect(long.data.attributes).toMatchObject({
      addedAliases: [longAlias.slice(0, 256)],
      aliasesTruncated: true,
    });
    const many = policyChangedEvent({
      ...context,
      previousAliases: oldAliases,
      currentAliases: [],
    });
    expect(many.data.attributes).toMatchObject({
      removedAliases: oldAliases.slice(0, 256),
      aliasesTruncated: true,
    });
  });

  it('compares complete dynamic keys and truncates only the emitted strings', () => {
    const workload = 'app-one';
    const longDynamic = `cloudflare-deploy:${'a'.repeat(300)}`;
    const changedDynamic = `${longDynamic}b`;
    const entry = (dynamic: string) => ({
      workload,
      environments: ['production'],
      identity: 'worker-binding',
      secrets: [],
      dynamic: [dynamic],
    });
    const event = policyChangedEvent({
      environment: 'production',
      policyHash: 'after',
      previousPolicyHash: 'before',
      previous: [entry(longDynamic)],
      current: [entry(changedDynamic)],
      previousAliases: [],
      currentAliases: [],
    });
    // Both keys share their first 256 characters, so only a full comparison sees the change.
    expect(event.data.attributes).toMatchObject({
      addedDynamic: [`${workload}:${changedDynamic}`.slice(0, 256)],
      removedDynamic: [`${workload}:${longDynamic}`.slice(0, 256)],
      dynamicTruncated: true,
    });
  });

  it('applies an alias approval only in its own environment and includes it in both policy hashes', async () => {
    const source = valid.replace('[production]', '[production, development]');
    const base = loadPolicies({ 'app-one.yaml': source });
    const approved = loadPolicies({
      'app-one.yaml': `${source}environmentGrants:
  production:
    aliases: { APP_ONE_SECRET: CANONICAL }
`,
    });
    expect(approved.get('production', 'app-one')?.aliases).toEqual({ APP_ONE_SECRET: 'CANONICAL' });
    expect(approved.get('development', 'app-one')?.aliases).toBeUndefined();
    expect(await approved.hash('production')).not.toBe(await base.hash('production'));
    expect(await approved.workloadHash('production', 'app-one')).not.toBe(
      await base.workloadHash('production', 'app-one')
    );
    expect(await approved.workloadHash('development', 'app-one')).toBe(
      await base.workloadHash('development', 'app-one')
    );
  });

  describe('shared folder', () => {
    const kwfBase = valid.replace('workload: app-one', 'workload: kwf-janitor');
    const kwfGrouped = `${kwfBase}sharedFolder: /workloads/kwf
`;

    it('accepts the opt-in for a kwf-* workload and includes it in both policy hashes', async () => {
      const base = loadPolicies({ 'kwf-janitor.yaml': kwfBase });
      const grouped = loadPolicies({ 'kwf-janitor.yaml': kwfGrouped });
      expect(grouped.get('production', 'kwf-janitor')?.sharedFolder).toBe('/workloads/kwf');
      expect(base.get('production', 'kwf-janitor')?.sharedFolder).toBeUndefined();
      expect(await grouped.hash('production')).not.toBe(await base.hash('production'));
      expect(await grouped.workloadHash('production', 'kwf-janitor')).not.toBe(
        await base.workloadHash('production', 'kwf-janitor')
      );
      // The strict persisted snapshot gains no field, so an older reader still parses it.
      expect(grouped.snapshot('production')).toEqual(base.snapshot('production'));
      const [entry] = grouped.snapshot('production');
      expect(entry).not.toHaveProperty('sharedFolder');
      expect(PolicySnapshotSchema.safeParse(grouped.snapshot('production')).success).toBe(true);
    });

    it.each([
      '/workloads/kwf/nested',
      '/workloads/kwf/',
      '/workloads',
      '/workloads/kwf-janitor',
      '/shared',
      '/ci/minting',
      '/workloads/../workloads/kwf',
      '/workloads%2fkwf',
      '/workloads/kwfx',
    ])('refuses sharedFolder path %s', path => {
      expectThrow(
        {
          'kwf-janitor.yaml': `${kwfBase}sharedFolder: ${path}
`,
        },
        'does not match the policy schema'
      );
    });

    it('refuses the opt-in for a github-oidc policy', () => {
      expectThrow(
        {
          'ci-release.yaml': `
workload: ci-release
environments: [production]
identity:
  kind: github-oidc
  repository: acme/repo
  repositoryId: '123'
  repositoryOwnerId: '456'
  environment: release
  jobWorkflowRefs: [acme/repo/.github/workflows/publish.yml@refs/heads/main]
  events: [workflow_dispatch]
secrets: [APP_ONE_SECRET]
sharedFolder: /workloads/kwf
`,
        },
        'sharedFolder is refused for a github-oidc policy'
      );
    });

    it('refuses the opt-in outside kwf-* and reserves the kwf workload name', () => {
      expectThrow(
        {
          'app-one.yaml': `${valid}sharedFolder: /workloads/kwf
`,
        },
        'sharedFolder is refused for workload app-one'
      );
      expectThrow(
        { 'kwf.yaml': valid.replace('workload: app-one', 'workload: kwf') },
        'workload kwf is reserved'
      );
      expectThrow(
        {
          'kwf.yaml': `${valid.replace('workload: app-one', 'workload: kwf')}sharedFolder: /workloads/kwf
`,
        },
        'workload kwf is reserved'
      );
    });

    const row = (path: string, name: string, value: string, extra?: object) => ({
      path,
      name,
      id: `${path}/${name}`,
      version: 1,
      value,
      ...extra,
    });
    const OWN = '/workloads/kwf-janitor';
    const GROUP = '/workloads/kwf';

    it('resolves own, then group, then /shared by exact path only', () => {
      const resolved = resolveWorkloadSecrets(
        OWN,
        ['OWN_NAME', 'GROUP_NAME', 'SHARED_NAME', 'EMPTY_NAME', 'ABSENT_NAME'],
        {
          entries: [
            row(OWN, 'OWN_NAME', 'own-value'),
            row(GROUP, 'OWN_NAME', 'group-copy'),
            row(GROUP, 'GROUP_NAME', 'group-value'),
            row(`${GROUP}/nested`, 'SHARED_NAME', 'nested-value'),
            row('/workloads/kwfx', 'GROUP_NAME', 'sibling-value'),
            row(GROUP, 'EMPTY_NAME', ''),
          ],
          refused: [],
        },
        {
          entries: [
            row('/shared', 'OWN_NAME', 'shared-copy'),
            row('/shared', 'GROUP_NAME', 'shared-copy'),
            row('/shared', 'SHARED_NAME', 'shared-value'),
          ],
          refused: [],
        },
        undefined,
        undefined,
        undefined,
        GROUP
      );
      expect(resolved).toEqual({
        secrets: {
          OWN_NAME: { value: 'own-value', version: 1, id: `${OWN}/OWN_NAME`, source: 'own' },
          GROUP_NAME: {
            value: 'group-value',
            version: 1,
            id: `${GROUP}/GROUP_NAME`,
            source: 'group',
          },
          SHARED_NAME: {
            value: 'shared-value',
            version: 1,
            id: '/shared/SHARED_NAME',
            source: 'shared',
          },
          EMPTY_NAME: { value: '', version: 1, id: `${GROUP}/EMPTY_NAME`, source: 'group' },
        },
        missing: ['ABSENT_NAME'],
        retainedSince: {},
      });
    });

    it('never falls through a refused own row, and a refused or reference group row yields to /shared', () => {
      const resolved = resolveWorkloadSecrets(
        OWN,
        ['OWN_REFUSED', 'GROUP_REFUSED', 'GROUP_REF'],
        {
          entries: [
            row(GROUP, 'GROUP_REF', 'retained-value', { sharedTarget: 'CANONICAL' }),
            row(GROUP, 'GROUP_REFUSED', 'retained-value'),
          ],
          refused: [
            { path: OWN, name: 'OWN_REFUSED', version: 1 },
            { path: GROUP, name: 'GROUP_REFUSED', version: 1 },
          ],
          references: [{ path: GROUP, name: 'GROUP_REF', version: 1, target: 'CANONICAL' }],
        },
        {
          entries: [
            row('/shared', 'OWN_REFUSED', 'shared-value'),
            row('/shared', 'GROUP_REFUSED', 'shared-value'),
            row('/shared', 'GROUP_REF', 'shared-value'),
          ],
          refused: [],
        },
        undefined,
        undefined,
        undefined,
        GROUP
      );
      expect(resolved.secrets).toEqual({
        GROUP_REFUSED: {
          value: 'shared-value',
          version: 1,
          id: '/shared/GROUP_REFUSED',
          source: 'shared',
        },
        GROUP_REF: {
          value: 'shared-value',
          version: 1,
          id: '/shared/GROUP_REF',
          source: 'shared',
        },
      });
      expect(resolved.missing).toEqual(['OWN_REFUSED']);
    });

    it('serves neither fallback tier to a local-only or aliased name', () => {
      const resolved = resolveWorkloadSecrets(
        OWN,
        ['LOCAL_NAME', 'ALIAS_NAME'],
        {
          entries: [
            row(GROUP, 'LOCAL_NAME', 'group-value'),
            row(GROUP, 'ALIAS_NAME', 'group-value'),
          ],
          refused: [],
        },
        {
          entries: [
            row('/shared', 'LOCAL_NAME', 'shared-value'),
            row('/shared', 'ALIAS_NAME', 'shared-value'),
            row('/shared', 'CANONICAL', 'canonical-value'),
          ],
          refused: [],
        },
        { ALIAS_NAME: 'CANONICAL' },
        ['LOCAL_NAME'],
        undefined,
        GROUP
      );
      expect(resolved).toEqual({
        secrets: {},
        missing: ['LOCAL_NAME', 'ALIAS_NAME'],
        retainedSince: {},
      });
    });
  });

  it.each([
    ['{ app_one: CANONICAL }', 'does not match the policy schema'],
    ['{ APP_ONE_SECRET: canonical }', 'does not match the policy schema'],
    ['{ UNGRANTED: CANONICAL }', 'alias UNGRANTED is not granted in secrets'],
    ['{ APP_ONE_SECRET: APP_ONE_SECRET }', 'cannot reference itself'],
    ['{ APP_ONE_SECRET: CANONICAL, APP_ONE_SECRET: OTHER }', 'is not valid YAML'],
  ])('rejects invalid alias approvals %s', (aliases, message) => {
    expectThrow(
      {
        'app-one.yaml': `${valid}environmentGrants:
  production:
    aliases: ${aliases}
`,
      },
      message
    );
  });

  describe('github-oidc', () => {
    const RELEASE = 'acme/repo/.github/workflows/publish.yml@refs/heads/main';
    const github = (options: {
      workload?: string;
      environments?: string;
      environment?: string | null;
      repository?: string;
      identity?: string;
      workflows?: string;
      events?: string;
      extra?: string;
    }) => `
workload: ${options.workload ?? 'ci-release'}
environments: ${options.environments ?? '[production]'}
identity:
  kind: github-oidc
  repository: ${options.repository ?? 'acme/repo'}
  repositoryId: '123'
  repositoryOwnerId: '456'${options.environment === null ? '' : `\n  environment: ${options.environment ?? 'release'}`}
  jobWorkflowRefs: ${options.workflows ?? `[${RELEASE}]`}
  events: ${options.events ?? '[workflow_dispatch]'}${options.identity ?? ''}
secrets: [APP_ONE_SECRET]
${options.extra ?? ''}`;

    it('loads several policies on one repository and defaults refs to refs/heads/main', () => {
      const index = loadPolicies({
        'ci-release.yaml': github({}),
        'ci-automation.yaml': github({
          workload: 'ci-automation',
          environment: 'automation',
          workflows: `[${RELEASE}, acme/repo/.github/workflows/beta.yml@refs/heads/main]`,
          events: '[push, schedule]',
        }),
      });
      expect(index.get('production', 'ci-release')?.identity).toMatchObject({
        kind: 'github-oidc',
        environment: 'release',
        refs: ['refs/heads/main'],
      });
      expect(index.snapshot('production').map(entry => entry.identity)).toEqual([
        `github-oidc|acme/repo|123|456|automation|refs/heads/main|acme/repo/.github/workflows/beta.yml@refs/heads/main,${RELEASE}|push,schedule`,
        `github-oidc|acme/repo|123|456|release|refs/heads/main|${RELEASE}|workflow_dispatch`,
      ]);
    });

    describe('job workflow event overrides', () => {
      const OTHER = 'acme/repo/.github/workflows/other.yml@refs/heads/main';
      const source = (overrides: string, events = '[push]') =>
        github({
          workflows: `[${RELEASE}, ${OTHER}]`,
          identity: `\n  jobWorkflowEvents: ${overrides}`,
          events,
        });

      it('hashes the workflow-to-event mapping without changing the bundle hash', async () => {
        const load = (yaml: string) => loadPolicies({ 'ci-release.yaml': yaml });
        const first = load(source(`{${RELEASE}: [schedule, workflow_dispatch], ${OTHER}: [push]}`));
        const reordered = load(
          source(`{${OTHER}: [push], ${RELEASE}: [workflow_dispatch, schedule]}`)
        );
        const swapped = load(
          source(`{${RELEASE}: [push], ${OTHER}: [schedule, workflow_dispatch]}`)
        );
        const hash = await first.hash('production');
        expect(await reordered.hash('production')).toBe(hash);
        expect(await swapped.hash('production')).not.toBe(hash);
        expect(await swapped.workloadHash('production', 'ci-release')).toBe(
          await first.workloadHash('production', 'ci-release')
        );
      });

      it.each([
        ['{}', 'jobWorkflowEvents contains no overrides'],
        [
          '{acme/repo/.github/workflows/unlisted.yml@refs/heads/main: [schedule]}',
          'jobWorkflowEvents names an unlisted job workflow',
        ],
        [
          "{'acme/repo/.github/workflows/*.yml@refs/heads/main': [schedule]}",
          'does not match the policy schema',
        ],
        [`{${RELEASE}: []}`, 'does not match the policy schema'],
        [`{${RELEASE}: [pull_request_target]}`, 'does not match the policy schema'],
        [`{${RELEASE}: [schedule, schedule]}`, 'contains a duplicate event'],
        [`{${RELEASE}: [workflow_run]}`, 'jobWorkflowEvents is not allowed with workflow_run'],
      ])('refuses invalid overrides %s', (overrides, message) => {
        expectThrow({ 'ci-release.yaml': source(overrides) }, message);
      });

      it('refuses overrides on a policy with workflow_run in its default events', () => {
        expectThrow(
          { 'ci-release.yaml': source(`{${RELEASE}: [schedule]}`, '[workflow_run]') },
          'jobWorkflowEvents is not allowed with workflow_run'
        );
      });

      it('does not allow the same workflow and environment across disjoint event lists', () => {
        expectThrow(
          {
            'ci-release.yaml': source(`{${RELEASE}: [schedule]}`),
            'ci-release-two.yaml': github({ workload: 'ci-release-two' }),
          },
          'workloads ci-release and ci-release-two declare the same identity'
        );
      });
    });

    it('refuses two policies that accept the same environment and workflow file', () => {
      expectThrow(
        {
          'ci-release.yaml': github({}),
          'ci-release-two.yaml': github({
            workload: 'ci-release-two',
            workflows: `[acme/repo/.github/workflows/other.yml@refs/heads/main, ${RELEASE}]`,
          }),
        },
        'workloads ci-release and ci-release-two declare the same identity'
      );
    });

    it('requires identity.environment for production and for token grants', () => {
      expectThrow(
        { 'ci-release.yaml': github({ environment: null }) },
        'a github-oidc policy that grants production must bind identity.environment'
      );
      expect(() =>
        loadPolicies(
          {
            'ci-release.yaml': github({
              environment: null,
              environments: '[development]',
              extra: `scopes: ['gateway:models.read']\n`,
            }),
          },
          { scopeRegistry: REGISTRY }
        )
      ).toThrow('a github-oidc policy that grants tokens must bind identity.environment');
    });

    it('accepts only refs/heads/main for production', () => {
      expectThrow(
        {
          'ci-release.yaml': github({
            identity: '\n  refs: [refs/heads/main, refs/heads/release]',
          }),
        },
        'a github-oidc policy that grants production accepts only refs/heads/main'
      );
    });

    describe('the production exception for kilocode v2 (M76)', () => {
      const V2_WORKFLOW = 'Kilo-Org/kilocode/.github/workflows/kilo-v2.yml@refs/heads/v2';
      const GRANT = `dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/kilocode]
    permissions:
      contents: write
      pull_requests: write
      workflows: write
    maxPerHour: 12`;
      const exact = `
workload: ci-kilocode-app-key-v2
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/kilocode
  repositoryId: '946087422'
  repositoryOwnerId: '201822503'
  legacySubject: true
  environment: automation
  refs: [refs/heads/v2]
  requireRefProtected: true
  directWorkflow: true
  jobWorkflowRefs: [${V2_WORKFLOW}]
  events: [push]
secrets: []
${GRANT}
`;
      const REFUSED = 'a github-oidc policy that grants production accepts only refs/heads/main';

      it('loads the exact entry on refs/heads/v2', () => {
        const loaded = loadPolicies({ 'ci-kilocode-app-key-v2.yaml': exact });
        expect(loaded.get('production', 'ci-kilocode-app-key-v2')?.identity).toMatchObject({
          refs: ['refs/heads/v2'],
          jobWorkflowRefs: [V2_WORKFLOW],
        });
      });

      // Each change keeps refs/heads/v2 and alters one pinned field, so the policy is a production
      // policy off main that no longer equals the entry.
      it.each([
        [
          'another workload',
          'workload: ci-kilocode-app-key-v2',
          'workload: ci-kilocode-app-key-v3',
        ],
        ['another repository id', "repositoryId: '946087422'", "repositoryId: '999999999'"],
        ['another owner id', "repositoryOwnerId: '201822503'", "repositoryOwnerId: '1'"],
        ['another repository', 'repository: Kilo-Org/kilocode', 'repository: Kilo-Org/bouncer'],
        ['another environment', 'environment: automation', 'environment: release'],
        ['unprotected ref', '  requireRefProtected: true\n', ''],
        ['without directWorkflow', '  directWorkflow: true\n', ''],
        ['without legacySubject', '  legacySubject: true\n', ''],
        ['another ref', 'refs: [refs/heads/v2]', 'refs: [refs/heads/v3]'],
        ['main as well', 'refs: [refs/heads/v2]', 'refs: [refs/heads/v2, refs/heads/main]'],
        [
          'another workflow file',
          `jobWorkflowRefs: [${V2_WORKFLOW}]`,
          'jobWorkflowRefs: [Kilo-Org/kilocode/.github/workflows/ci.yml@refs/heads/v2]',
        ],
        [
          'a second workflow file',
          `jobWorkflowRefs: [${V2_WORKFLOW}]`,
          `jobWorkflowRefs: [${V2_WORKFLOW}, Kilo-Org/kilocode/.github/workflows/nix-hashes.yml@refs/heads/v2]`,
        ],
        ['another event', 'events: [push]', 'events: [workflow_dispatch]'],
        ['a second event', 'events: [push]', 'events: [push, workflow_dispatch]'],
        [
          'a workflow event override',
          'events: [push]',
          `events: [push]\n  jobWorkflowEvents: {${V2_WORKFLOW}: [schedule]}`,
        ],
        [
          'the old secret instead of the grant',
          `secrets: []\n${GRANT}`,
          'secrets: [KILOCODE_MAINTAINER_APP_KEY]',
        ],
        ['a secret beside the grant', 'secrets: []', 'secrets: [KILOCODE_MAINTAINER_APP_KEY]'],
        [
          'another repository in the grant',
          'repositories: [Kilo-Org/kilocode]',
          'repositories: [Kilo-Org/bouncer]',
        ],
        [
          'a second repository in the grant',
          'repositories: [Kilo-Org/kilocode]',
          'repositories: [Kilo-Org/kilocode, Kilo-Org/cloud]',
        ],
        [
          'another permission level in the grant',
          '      workflows: write',
          '      workflows: read',
        ],
        [
          'a permission missing from the grant',
          '      pull_requests: write\n      workflows: write',
          '      pull_requests: write',
        ],
        [
          'a second grant',
          `    maxPerHour: 12`,
          `    maxPerHour: 12
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/cloud]
    permissions:
      metadata: read
    maxPerHour: 1`,
        ],
        [
          'a per-run limit in the grant',
          '    maxPerHour: 12',
          '    maxPerHour: 12\n    maxPerRun: 4',
        ],
        [
          'development as well',
          'environments: [production]',
          'environments: [production, development]',
        ],
        [
          'an environment grant',
          '    maxPerHour: 12',
          '    maxPerHour: 12\nenvironmentGrants:\n  production:\n    secrets: [KILOCODE_AUR_KEY]',
        ],
      ])('refuses it with %s', (_label, from, to) => {
        expect(exact).toContain(from);
        const source = exact.replace(from, to);
        const workload = /^workload: (\S+)$/m.exec(source)?.[1];
        expectThrow({ [`${workload}.yaml`]: source }, REFUSED);
      });

      it('refuses a production kilocode or kilocode-landing policy without requireRefProtected', () => {
        for (const [repo, id, workflow] of [
          [
            'Kilo-Org/kilocode',
            '946087422',
            'Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main',
          ],
          [
            'Kilo-Org/kilocode-landing',
            '1033243276',
            'Kilo-Org/kilocode-landing/.github/workflows/kilo-review.yml@refs/heads/main',
          ],
        ] as const) {
          expectThrow(
            {
              'ci-kilocode-check.yaml': `
workload: ci-kilocode-check
environments: [production]
identity:
  kind: github-oidc
  repository: ${repo}
  repositoryId: '${id}'
  repositoryOwnerId: '201822503'
  environment: release-keys
  refs: [refs/heads/main]
  jobWorkflowRefs: [${workflow}]
  events: [workflow_dispatch]
secrets: [KILOCODE_AUR_KEY]
`,
            },
            'a kilocode GitHub policy that grants production requires identity.requireRefProtected: true'
          );
        }
      });

      it('refuses it with a token grant', () => {
        expect(() =>
          loadPolicies(
            {
              'ci-kilocode-app-key-v2.yaml': `${exact}scopes: ['gateway:models.read']\n`,
            },
            { scopeRegistry: REGISTRY }
          )
        ).toThrow(REFUSED);
      });
    });

    describe('the pinned kilo-mcp release grant', () => {
      const REFUSED =
        'a github-oidc policy with dynamic github-app-token cannot accept workflow_run';

      it('loads only its exact hourly and per-run limits', () => {
        expect(() =>
          loadPolicies({ 'ci-kilo-mcp-release.yaml': ciKiloMcpReleasePolicy })
        ).not.toThrow();
        for (const [from, to] of [
          ['maxPerHour: 6', 'maxPerHour: 12'],
          ['maxPerRun: 4', 'maxPerRun: 8'],
        ] as const) {
          const widened = ciKiloMcpReleasePolicy.replace(from, to);
          expect(widened).not.toBe(ciKiloMcpReleasePolicy);
          expect(() => loadPolicies({ 'ci-kilo-mcp-release.yaml': widened })).toThrow(REFUSED);
        }
      });

      it('refuses the policy when identity.requireRefProtected is omitted', () => {
        const unpinned = ciKiloMcpReleasePolicy.replace('  requireRefProtected: true\n', '');
        expect(unpinned).not.toBe(ciKiloMcpReleasePolicy);
        expect(() => loadPolicies({ 'ci-kilo-mcp-release.yaml': unpinned })).toThrow(REFUSED);
      });
    });

    it('allows identity.legacySubject only for Kilo-Org/kilocode with its ids', () => {
      const kilocode = (repository: string, repositoryId: string, ownerId: string) =>
        github({
          repository,
          workflows: `[${repository}/.github/workflows/publish.yml@refs/heads/main]`,
          identity: '\n  requireRefProtected: true\n  legacySubject: true',
        })
          .replace("repositoryId: '123'", `repositoryId: '${repositoryId}'`)
          .replace("repositoryOwnerId: '456'", `repositoryOwnerId: '${ownerId}'`);
      const loaded = loadPolicies({
        'ci-release.yaml': kilocode('Kilo-Org/kilocode', '946087422', '201822503'),
      });
      expect(loaded.get('production', 'ci-release')?.identity).toMatchObject({
        legacySubject: true,
      });
      expect(loaded.snapshot('production')[0]?.identity).toMatch(/\|legacy-subject$/);
      for (const [repository, repositoryId, ownerId] of [
        ['acme/repo', '123', '456'],
        ['Kilo-Org/kilocode', '1395255492', '201822503'],
        ['Kilo-Org/kilocode', '946087422', '1'],
        ['Kilo-Org/bouncer', '946087422', '201822503'],
      ] as const) {
        expectThrow(
          { 'ci-release.yaml': kilocode(repository, repositoryId, ownerId) },
          'identity.legacySubject is allowed only for Kilo-Org/kilocode'
        );
      }
    });

    it('rejects a workflow of another repository, a wildcard, and a ref refs does not list', () => {
      expectThrow(
        {
          'ci-release.yaml': github({
            workflows: '[acme/other/.github/workflows/publish.yml@refs/heads/main]',
          }),
        },
        'is not a workflow file of acme/repo'
      );
      expectThrow(
        {
          'ci-release.yaml': github({
            workflows: "['acme/repo/.github/workflows/*.yml@refs/heads/main']",
          }),
        },
        'does not match the policy schema'
      );
      expectThrow(
        { 'ci-release.yaml': github({ workflows: '[acme/repo/.github/workflows/publish.yml]' }) },
        'does not match the policy schema'
      );
      expectThrow(
        {
          'ci-release.yaml': github({
            environments: '[development]',
            identity: '\n  refs: [refs/heads/develop]',
          }),
        },
        'runs on a ref that identity.refs does not list'
      );
    });

    it('bounds a workflow ref at 512 characters, the most a delivery-row attribute holds', () => {
      const repository = `${'o'.repeat(39)}/${'r'.repeat(100)}`;
      const branch = (length: number) => `refs/heads/${'b'.repeat(length)}`;
      const policy = (length: number) =>
        github({
          environments: '[development]',
          repository,
          workflows: `[${repository}/.github/workflows/${'w'.repeat(200)}.yml@${branch(length)}]`,
          identity: `\n  refs: [${branch(length)}]`,
        });
      expect(() => loadPolicies({ 'ci-release.yaml': policy(137) })).not.toThrow();
      expectThrow({ 'ci-release.yaml': policy(138) }, 'does not match the policy schema');
    });

    it.each(['pull_request', 'pull_request_target', 'issues', 'merge_group'])(
      'cannot list the %s event',
      event => {
        expectThrow(
          { 'ci-release.yaml': github({ events: `[${event}]` }) },
          'does not match the policy schema'
        );
      }
    );

    it('refuses issue_comment for any policy but the pinned janitor approval', () => {
      const refused =
        'a github-oidc policy accepts issue_comment only as the pinned meta-janitor approval policy';
      expectThrow({ 'ci-release.yaml': github({ events: '[issue_comment]' }) }, refused);
      // The workload name alone unlocks nothing: the whole policy must match.
      expectThrow(
        {
          'ci-release.yaml': github({
            workload: 'ci-meta-janitor-approve',
            events: '[issue_comment]',
          }),
        },
        refused
      );
      // A jobWorkflowEvents override replaces `events` at runtime, so listing it
      // only in an override must be refused too.
      expectThrow(
        {
          'ci-release.yaml': github({
            events: '[push]',
            identity: `\n  jobWorkflowEvents: {${RELEASE}: [issue_comment]}`,
          }),
        },
        refused
      );
    });

    it('accepts workflow_run only as the one event of a policy', () => {
      expect(() =>
        loadPolicies({
          'ci-release.yaml': github({ environments: '[development]', events: '[workflow_run]' }),
        })
      ).not.toThrow();
      expectThrow(
        {
          'ci-release.yaml': github({
            environments: '[development]',
            events: '[workflow_run, push]',
          }),
        },
        'a github-oidc policy that accepts workflow_run accepts no other event'
      );
    });

    it('refuses workflow_run for production, whose upstream run STS cannot see', () => {
      expectThrow(
        { 'ci-release.yaml': github({ events: '[workflow_run]' }) },
        'a github-oidc policy that accepts workflow_run cannot grant production'
      );
      expectThrow(
        {
          'ci-release.yaml': github({
            environments: '[development, production]',
            events: '[workflow_run]',
          }),
        },
        'a github-oidc policy that accepts workflow_run cannot grant production'
      );
    });

    it('requires identity.environment for a workflow_run policy', () => {
      expectThrow(
        {
          'ci-release.yaml': github({
            environments: '[development]',
            environment: null,
            events: '[workflow_run]',
          }),
        },
        'a github-oidc policy that accepts workflow_run must bind identity.environment'
      );
    });

    it('rejects the removed allowedEvents and environments fields', () => {
      expectThrow(
        { 'ci-release.yaml': github({ identity: '\n  allowedEvents: [workflow_run]' }) },
        'does not match the policy schema'
      );
      expectThrow(
        { 'ci-release.yaml': github({ identity: '\n  environments: [release]' }) },
        'does not match the policy schema'
      );
    });

    it('names a GitHub workload ci-<job> and resolves its bundle from /ci/<workload>', () => {
      expectThrow(
        { 'release.yaml': github({ workload: 'release' }) },
        'a github-oidc workload is named ci-<job>'
      );
      // A ci-<job> name always means /ci, so a stored bundle never changes folder under one name.
      expectThrow(
        { 'ci-app.yaml': valid.replace('workload: app-one', 'workload: ci-app') },
        'only a github-oidc workload is named ci-<job>'
      );
      const index = loadPolicies({ 'ci-release.yaml': github({}), 'app-one.yaml': valid });
      const ci = index.get('production', 'ci-release');
      const app = index.get('production', 'app-one');
      if (ci === null || app === null) throw new Error('policies did not load');
      expect(bundleFolder(ci)).toEqual({ root: '/ci', path: '/ci/ci-release' });
      expect(bundleFolder(app)).toEqual({ root: '/workloads', path: '/workloads/app-one' });
      const entry = (path: string, name: string, value: string) => ({
        path,
        name,
        id: `${path}/${name}`,
        version: 1,
        value,
      });
      const resolved = resolveWorkloadSecrets(
        bundleFolder(ci).path,
        ['APP_ONE_SECRET', 'SHARED_ONE', 'NESTED_ONE'],
        {
          entries: [
            entry('/ci/ci-release', 'APP_ONE_SECRET', 'ci-value'),
            entry('/ci/ci-release/nested', 'NESTED_ONE', 'nested-value'),
            entry('/ci/minting', 'SHARED_ONE', 'minting-value'),
          ],
          refused: [],
        },
        { entries: [entry('/shared', 'SHARED_ONE', 'shared-value')], refused: [] },
        undefined
      );
      expect(resolved).toEqual({
        secrets: {
          APP_ONE_SECRET: {
            value: 'ci-value',
            version: 1,
            id: '/ci/ci-release/APP_ONE_SECRET',
            source: 'own',
          },
          SHARED_ONE: {
            value: 'shared-value',
            version: 1,
            id: '/shared/SHARED_ONE',
            source: 'shared',
          },
        },
        missing: ['NESTED_ONE'],
        retainedSince: {},
      });
    });
  });

  describe('vercel-oidc', () => {
    const vercel = (options: {
      workload?: string;
      environments: string;
      vercelEnvironments: string;
      extra?: string;
    }) => `
workload: ${options.workload ?? 'web'}
environments: ${options.environments}
identity:
  kind: vercel-oidc
  teamSlug: acme
  teamId: team_Acme1
  projectId: prj_Web1
  projectName: acme-web
  environments: ${options.vercelEnvironments}${options.extra ?? ''}
secrets: [APP_ONE_SECRET]
`;

    it('loads a project that maps Vercel production to production STS', () => {
      const index = loadPolicies({
        'web.yaml': vercel({ environments: '[production]', vercelEnvironments: '[production]' }),
      });
      expect(index.get('production', 'web')?.identity).toMatchObject({
        kind: 'vercel-oidc',
        teamId: 'team_Acme1',
        projectId: 'prj_Web1',
      });
      expect(index.get('development', 'web')).toBeNull();
      expect(index.snapshot('production')[0]?.identity).toBe(
        'vercel-oidc|acme|team_Acme1|prj_Web1|acme-web|production'
      );
    });

    it.each([
      ['preview', '[production, preview]'],
      ['a custom environment by id', '[production, { customEnvironmentId: env_S1 }]'],
      ['a custom environment alone', '[{ customEnvironmentId: env_S1 }]'],
      ['the retired staging slug', '[staging]'],
      ['a custom environment by slug', '[{ customEnvironmentSlug: staging }]'],
      ['the development environment, whose tokens belong to a person', '[development]'],
      ['a duplicate production entry', '[production, production]'],
      ['no environment', '[]'],
    ])('rejects %s as a Vercel environment', (_label, vercelEnvironments) => {
      expectThrow(
        { 'web.yaml': vercel({ environments: '[production]', vercelEnvironments }) },
        'does not match the policy schema'
      );
    });

    it.each(['[development]', '[development, production]'])(
      'serves a Vercel policy in production only, refusing environments %s',
      environments => {
        expectThrow(
          { 'web.yaml': vercel({ environments, vercelEnvironments: '[production]' }) },
          'a vercel-oidc policy is served in production only'
        );
      }
    );

    it.each([
      ['staging', '[APP_SECRET]'],
      ['preview', '[APP_SECRET]'],
      ['custom:env_S1', '[APP_SECRET]'],
    ])('rejects a %s environment grant', (key, secrets) => {
      expectThrow(
        {
          'web.yaml': `${vercel({
            environments: '[production]',
            vercelEnvironments: '[production]',
          })}environmentGrants:\n  ${key}:\n    secrets: ${secrets}\n`,
        },
        'does not match the policy schema'
      );
    });

    it('validates the production grant against its own lists', () => {
      const source = vercel({ environments: '[production]', vercelEnvironments: '[production]' });
      expectThrow(
        { 'web.yaml': `${source}environmentGrants:\n  production:\n    secrets: []\n` },
        'environmentGrants.production grants nothing'
      );
      expectThrow(
        {
          'web.yaml': `${source}environmentGrants:\n  production:\n    secrets: [APP_SECRET, APP_SECRET]\n`,
        },
        'secrets contains a duplicate'
      );
    });

    it('derives the issuer from the team slug and refuses the team id form', () => {
      for (const issuer of ['https://oidc.vercel.com/team_Acme1', 'https://oidc.vercel.com/acme']) {
        expectThrow(
          {
            'web.yaml': vercel({
              environments: '[production]',
              vercelEnvironments: '[production]',
              extra: `\n  issuer: ${issuer}`,
            }),
          },
          'does not match the policy schema'
        );
      }
      expectThrow(
        {
          'web.yaml': vercel({
            environments: '[production]',
            vercelEnvironments: '[production]',
          }).replace('teamSlug: acme', 'teamSlug: team_Acme1'),
        },
        'does not match the policy schema'
      );
    });

    it('rejects unknown fields and malformed ids', () => {
      expectThrow(
        {
          'web.yaml': vercel({
            environments: '[production]',
            vercelEnvironments: '[production]',
            extra: '\n  vercelEnvironments: [production]',
          }),
        },
        'does not match the policy schema'
      );
      expectThrow(
        {
          'web.yaml': vercel({ environments: '[production]', vercelEnvironments: '[production]' })
            .replace('team_Acme1', 'acme')
            .replace('prj_Web1', 'web'),
        },
        'does not match the policy schema'
      );
    });

    it('enforces the shared 4-64 character Vercel id suffix bounds', () => {
      const source = (teamId: string, projectId: string) =>
        vercel({ environments: '[production]', vercelEnvironments: '[production]' })
          .replace('team_Acme1', teamId)
          .replace('prj_Web1', projectId);

      for (const [teamId, projectId] of [
        ['team_abc', 'prj_Web1'],
        ['team_Acme1', 'prj_abc'],
        ['team_' + 'a'.repeat(65), 'prj_Web1'],
        ['team_Acme1', 'prj_' + 'a'.repeat(65)],
      ]) {
        expectThrow({ 'web.yaml': source(teamId, projectId) }, 'does not match the policy schema');
      }

      const loaded = loadPolicies({
        'web.yaml': source('team_' + 'a'.repeat(64), 'prj_' + 'a'.repeat(64)),
      });
      expect(loaded.get('production', 'web')?.identity).toMatchObject({
        kind: 'vercel-oidc',
        teamId: 'team_' + 'a'.repeat(64),
        projectId: 'prj_' + 'a'.repeat(64),
      });
    });

    it('binds one workload per Vercel project id', () => {
      expectThrow(
        {
          'web.yaml': vercel({ environments: '[production]', vercelEnvironments: '[production]' }),
          'web-two.yaml': vercel({
            workload: 'web-two',
            environments: '[production]',
            vercelEnvironments: '[production]',
          }),
        },
        'declare the same identity'
      );
    });
  });

  it('rejects two workloads that declare the same identity', () => {
    const fly = (workload: string, app: string) => `
workload: ${workload}
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '10'
  app: ${app}
  appId: '20'
secrets: [APP_ONE_SECRET]
`;
    expectThrow(
      { 'one.yaml': fly('one', 'one'), 'two.yaml': fly('two', 'renamed') },
      'declare the same identity'
    );
  });
});

describe('policy index', () => {
  it('defaults to deny and filters by environment', () => {
    const index = loadPolicies({
      'app-one.yaml': valid,
      'app-two.yaml': `
workload: app-two
environments: [development]
identity:
  kind: worker-binding
secrets: [APP_TWO_SECRET]
`,
    });
    expect(index.get('production', 'app-one')).not.toBeNull();
    expect(index.get('production', 'app-two')).toBeNull();
    expect(index.get('production', 'missing')).toBeNull();
    expect(index.forEnvironment('development').map(policy => policy.workload)).toEqual(['app-two']);
    expect(index.has('app-two')).toBe(true);
    expect(index.has('missing')).toBe(false);
  });

  it('hashes the policy canonically and changes the hash with the policy', async () => {
    const first = loadPolicies({ 'app-one.yaml': valid });
    const second = loadPolicies({
      'app-one.yaml': valid.replace('APP_ONE_SECRET', 'APP_TWO_SECRET'),
    });
    const firstAgain = loadPolicies({ 'app-one.yaml': valid });
    expect(await first.hash('production')).toBe(await firstAgain.hash('production'));
    expect(await first.hash('production')).not.toBe(await second.hash('production'));
  });

  it('keeps an environment snapshot and hash independent of policies served only elsewhere', async () => {
    const productionOnly = loadPolicies({ 'app-one.yaml': valid });
    const withDevelopment = loadPolicies({
      'app-one.yaml': valid,
      'app-two.yaml': `
workload: app-two
environments: [development]
identity:
  kind: worker-binding
secrets: [APP_TWO_SECRET]
`,
    });
    expect(withDevelopment.snapshot('production')).toEqual(productionOnly.snapshot('production'));
    expect(await withDevelopment.hash('production')).toBe(await productionOnly.hash('production'));
    expect(withDevelopment.snapshot('development').map(entry => entry.workload)).toEqual([
      'app-two',
    ]);
  });

  it('loads the shipped policies for the workloads STS serves', () => {
    const o11y = policyIndex.get('production', 'o11y');
    expect(o11y?.identity.kind).toBe('worker-binding');
    const o11ySharedSecrets = [
      'O11Y_SLACK_WEBHOOK_PAGE',
      'O11Y_SLACK_WEBHOOK_TICKET',
      'O11Y_CF_CONTAINERS_API_TOKEN',
      'O11Y_AXIOM_QUERY_TOKEN',
      'KWF_O11Y_INTAKE_TOKEN',
    ];
    expect(o11y?.secrets).toEqual([...o11ySharedSecrets, 'CF_ANALYTICS_ENGINE_TOKEN']);
    const auditRelay = policyIndex.get('production', 'audit-relay');
    expect([...(auditRelay?.secrets ?? [])].sort()).toEqual([
      'AUDIT_RELAY_AXIOM_TOKEN',
      'O11Y_SLACK_WEBHOOK_PAGE',
    ]);
    expect(policyIndex.get('development', 'o11y')).toBeNull();
    expect(policyIndex.get('development', 'audit-relay')).toBeNull();
    expect(policyIndex.has('audit-relay')).toBe(true);
    // The webhook-agent-ingest consumer reads both callback names in production; security
    // auto-analysis authenticates callbacks over the service binding and grants only NEXTAUTH_SECRET.
    const callbackSecrets = [
      'CALLBACK_TOKEN_SECRET',
      'NEXTAUTH_SECRET',
      'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
    ];
    expect(policyIndex.get('production', 'cloudflare-webhook-agent-ingest')?.secrets).toEqual(
      callbackSecrets
    );
    expect(policyIndex.get('production', 'security-auto-analysis')?.secrets).toEqual([
      'NEXTAUTH_SECRET',
    ]);
    expect(policyIndex.get('production', 'security-auto-analysis')?.environmentGrants).toEqual({});
    expect(policyIndex.get('development', 'cloudflare-webhook-agent-ingest')).toBeNull();
    expect(policyIndex.get('production', 'not-a-workload')).toBeNull();
  });

  it('serves the gateway on Vercel production alone', () => {
    const gateway = policyIndex.get('production', 'ai-gateway');
    expect(gateway?.identity).toEqual({
      kind: 'vercel-oidc',
      teamSlug: 'kilocode',
      teamId: 'team_ItxRShuUkJaEd9GmXMEEgunb',
      projectId: 'prj_cFtsRYRBCm4qa8D35LC2j183FohC',
      projectName: 'kilocode-ai-gateway',
      environments: ['production'],
    });
    expect(policyIndex.get('development', 'ai-gateway')).toBeNull();
    expect(gateway).toMatchObject({
      environments: ['production'],
      audiences: GATEWAY_PRODUCTION_AUDIENCES,
      scopes: GATEWAY_PRODUCTION_SCOPES,
      secrets: GATEWAY_PRODUCTION_SECRETS,
      dynamic: [],
      environmentGrants: {},
    });
  });

  it('serves no shipped policy in development', () => {
    expect(policyIndex.forEnvironment('development')).toEqual([]);
  });

  it('grants the UTS feed read to exactly the expected workloads in production', () => {
    const policies = policyIndex.forEnvironment('production');
    const audiences = policies.filter(policy => policy.audiences.includes('uts-feed'));
    const scopes = policies.filter(policy => policy.scopes.includes('uts-feed:revocation.read'));
    const callers = [
      ...UTS_FEED_HTTPS_WORKLOADS.production,
      ...UTS_FEED_RPC_READERS,
      ...UTS_FEED_RPC_PRODUCTION_VERIFIER_ONLY_CALLERS,
    ].sort();
    expect(audiences.map(policy => policy.workload).sort()).toEqual(callers);
    expect(scopes.map(policy => policy.workload).sort()).toEqual(callers);
    expect(
      policies
        .filter(policy => policy.scopes.includes('uts-feed:widget-revocations.read'))
        .map(policy => policy.workload)
        .sort()
    ).toEqual([...UTS_FEED_WIDGET_REVOCATION_CALLERS].sort());
  });

  it('grants unified PAT lookup to Gateway, Cloud Agent and Web, and bot key lookup only to Gateway in production', () => {
    const patGranted = policyIndex
      .forEnvironment('production')
      .filter(policy => policy.scopes.includes(STS_UTS_PAT_LOOKUP.scope));
    expect(patGranted.map(policy => policy.workload).sort()).toEqual([
      'ai-gateway',
      'cloud-agent-next',
      'web',
    ]);
    expect(patGranted.every(policy => policy.audiences.includes(STS_UTS_PAT_LOOKUP.audience))).toBe(
      true
    );

    const botGranted = policyIndex
      .forEnvironment('production')
      .filter(policy => policy.scopes.includes(STS_UTS_BOT_KEY_LOOKUP.scope));
    expect(botGranted.map(policy => policy.workload)).toEqual(['ai-gateway']);
    expect(botGranted[0]?.audiences).toContain(STS_UTS_BOT_KEY_LOOKUP.audience);
  });
});

describe('dual-accept grants of the shipped policies', () => {
  /** Each dual-accept scope and the one set of workloads its receiver admits (default deny). */
  const CALLERS: Readonly<Record<string, readonly string[]>> = {
    'web:usage.record': ['usage-ingest'],
    'usage-ingest:usage.publish': ['ai-gateway', 'web'],
    [STS_O11Y_API_METRICS_WRITE.scope]: STS_SCOPE_WORKLOADS[STS_O11Y_API_METRICS_WRITE.scope],
    [STS_O11Y_ALERTING_READ.scope]: STS_SCOPE_WORKLOADS[STS_O11Y_ALERTING_READ.scope],
    [STS_O11Y_ALERTING_WRITE.scope]: STS_SCOPE_WORKLOADS[STS_O11Y_ALERTING_WRITE.scope],
    'ai-gateway-secure-proxy:request.forward': ['ai-gateway'],
  };

  it('grants each scope to exactly its callers and to no other policy in production', () => {
    const policies = policyIndex.forEnvironment('production');
    for (const [scope, callers] of Object.entries(CALLERS)) {
      expect(
        policies
          .filter(policy => policy.scopes.includes(scope))
          .map(policy => policy.workload)
          .sort()
      ).toEqual(callers);
    }
  });

  it('grants the callers only their shipped scopes and audiences in production', () => {
    expect(policyIndex.get('production', 'usage-ingest')).toMatchObject({
      audiences: ['web'],
      scopes: ['web:sts.canary', 'web:usage.record'],
      secrets: [],
    });
    expect(policyIndex.get('production', 'web')).toMatchObject({
      audiences: WEB_PRODUCTION_AUDIENCES,
      scopes: WEB_PRODUCTION_SCOPES,
      secrets: WEB_PRODUCTION_SECRETS,
    });
    expect(policyIndex.get('production', 'ai-gateway')).toMatchObject({
      audiences: GATEWAY_PRODUCTION_AUDIENCES,
      scopes: GATEWAY_PRODUCTION_SCOPES,
      secrets: GATEWAY_PRODUCTION_SECRETS,
    });
  });

  it('grants exactly the enrolled Web secrets', () => {
    const granted = policyIndex.get('production', 'web')?.secrets ?? [];
    expect([...granted].sort()).toEqual([...WEB_PRODUCTION_SECRET_NAMES].sort());
  });

  it('grants exactly the production Gateway secrets the reader enrolls', () => {
    const granted = policyIndex.get('production', 'ai-gateway')?.secrets ?? [];
    expect([...granted].sort()).toEqual(
      [...GATEWAY_PRODUCTION_SECRET_NAMES, ...GATEWAY_OPTIONAL_SECRET_NAMES].sort()
    );
  });

  it('grants the cohort key in production only', () => {
    expect(policyIndex.get('production', 'web')?.secrets).toContain('UTS_BROWSER_COHORT_KEY');
    expect(policyIndex.get('production', 'web')?.secrets).toContain('UTS_KILO_WEB_CLIENT_KEY');
    expect(policyIndex.get('development', 'web')).toBeNull();
  });

  it.each(['UTS_BROWSER_COHORT_KEY', 'UTS_KILO_WEB_CLIENT_KEY'] as const)(
    'grants %s to Web alone in production',
    key => {
      const holders = policyIndex
        .forEnvironment('production')
        .filter(policy => policy.secrets.includes(key))
        .map(policy => policy.workload);
      expect(holders).toEqual(['web']);
    }
  );
});

describe('database URL grants of the shipped policies (decision D67)', () => {
  it('serves no database URL in development', () => {
    expect(policyIndex.forEnvironment('development')).toEqual([]);
  });

  it('grants the four database URLs to web and ai-gateway in production', () => {
    for (const workload of ['web', 'ai-gateway']) {
      expect(
        policyIndex
          .get('production', workload)
          ?.secrets.filter(name => name.startsWith('POSTGRES_'))
      ).toEqual(DATABASE_URL_SECRETS);
    }
    expect(
      policyIndex
        .forEnvironment('production')
        .filter(policy => policy.secrets.some(name => DATABASE_URL_SECRETS.includes(name)))
        .map(policy => policy.workload)
        .sort()
    ).toEqual(['ai-gateway', 'web']);
  });
});

const WORKFLOW_EXCHANGE_WORKERS = [
  'cloudflare-webhook-agent-ingest',
  'kilo-code-review-worker',
  'security-auto-analysis',
];

/** The UTS local-credential scopes a Worker holds in production outside phase 2 C1. */
const UTS_LOCAL_CREDENTIAL_SCOPES: Readonly<Record<string, readonly string[]>> = {
  'cloud-agent-next': [
    'uts:runtime-handle.issue',
    'uts:runtime-handle.verify',
    'uts:sandbox-grant.issue',
    'uts:sandbox-token.mint',
    'uts:pats.lookup',
    'uts:preview-session.issue',
    'uts:preview-session.verify',
  ],
};

describe('phase 2 C1 grants of the shipped policies', () => {
  /**
   * Each phase 2 C1 scope and its exact senders, as documented in scopes.ts.
   */
  const SENDERS: Readonly<Record<string, readonly string[]>> = {
    'kiloclaw:platform.web.call': ['web'],
    'web:compute-balance-alert.send': ['container-usage-meter'],
    'web:scim.sync': ['cloudflare-scim-sync'],
    'web:user-data-exports.ready': ['user-data-export'],
    'web:security-notifications.dispatch': ['cloudflare-security-sync'],
    'web:security-notifications.lifecycle': ['security-auto-analysis'],
    'session-ingest:security-analysis.result.read': ['security-auto-analysis'],
    'web:auto-routing.pool-pins.write': ['auto-routing-benchmark'],
    'web:models-health.read': ['models-health-check'],
    'web:uptime.read': ['web-health-check'],
    'web:code-reviews-health.read': ['web-health-check'],
    'web:dispatch-health.read': ['web-health-check'],
    'web:usage.receipts.read': ['auto-routing-benchmark'],
    'web:auto-routing.production-profile.read': ['auto-routing-benchmark'],
    'web:usage.benchmark-grader.record': ['auto-routing-benchmark'],
    'web:usage.classifier.record': ['auto-routing'],
    'web:usage.region-handoff.record': ['ai-gateway'],
    'web:glanceable-snapshot.read': ['notifications'],
    'web:byoc-credentials.read': ['cloud-agent-next'],
    'web:byoc-credentials.write': ['cloud-agent-next'],
    'web:hosted-workspace-pull-requests.refresh': ['cloud-agent-next'],
    'web:bot-session.callback': ['cloud-agent-next'],
    'web:cloud-agent-bot.authorize': ['cloud-agent-next'],
    'web:security-analysis.callback': ['cloud-agent-next'],
    'web:code-review.agent-callback': ['cloud-agent-next'],
    'web:cloud-agent-automation.authorize': ['cloud-agent-next'],
    'webhook-agent-ingest:execution.callback': ['cloud-agent-next'],
    'session-sync:hosted-lifecycle.write': ['cloud-agent-next', 'session-ingest'],
    'session-sync:summaries.read': ['cloud-agent-next', 'session-ingest', 'web'],
    'session-sync:transcript.read': ['session-ingest', 'web'],
    'web:code-review.status-callback': ['kilo-code-review-worker'],
    'cloud-agent-next:session.prepare': [
      'cloudflare-webhook-agent-ingest',
      'kilo-code-review-worker',
      'security-auto-analysis',
      'web',
    ],
    'cloud-agent-next:session.update': ['kilo-code-review-worker'],
    'cloud-agent-next:session.cleanup': ['web'],
    'cloud-agent-next:balance.bypass': [
      'cloudflare-webhook-agent-ingest',
      'kilo-code-review-worker',
      'web',
    ],
    'cloud-agent-next:code-review-billing.read': ['web'],
    'cloud-agent-next:container-billing.read': ['web'],
    'cloud-agent-next:byoc-enrollment.read': ['web'],
    'cloud-agent-next:byoc-runtime-identity.read': ['web'],
    'cloud-agent-next:byoc-snapshot-build.start': ['web'],
    'cloud-agent-next:byoc-snapshot-build.cleanup': ['web'],
    'cloud-agent-next:byoc.aws-setup': ['web'],
    'cloud-agent-next:streams.close': ['web'],
    'cloud-agent-next:widget-approval-key.read': ['web'],
    'code-review:review.dispatch': ['web'],
    'code-review:review.status-read': ['web'],
    'code-review:review.cancel': ['web'],
    'code-review:review.retry-fresh': ['web'],
    'user-data-export:internal.dispatch': ['web'],
    'user-data-export:internal.download': ['web'],
    'session-ingest:session-access.invalidate': ['web'],
    'session-ingest:device-sessions.close': ['web'],
    'event-service:device-sessions.close': ['web'],
    'session-ingest:account-erasure.delete-leaf': ['web'],
    'session-ingest:active-sessions.read': ['web'],
    'session-ingest:session-rename.notify': ['web'],
    'session-ingest:workspace-updates.notify': ['web'],
    'session-ingest:user-data-export.read': ['user-data-export'],
    'security-sync:manual-sync.enqueue': ['web'],
    'security-sync:dismiss-finding.enqueue': ['web'],
    'security-auto-analysis:internal.call': ['web'],
    'model-eval-ingest:internal.call': ['web'],
    'webhook-agent-ingest:internal.call': ['web'],
    'session-sync:internal.call': ['web'],
    'notifications:internal.call': ['web'],
    'notifications:low-balance.dispatch': ['ai-gateway'],
    'kilo-chat:messages.post-as-user': ['cloudflare-webhook-agent-ingest', 'web'],
    'auto-routing:admin.read': ['web'],
    'auto-routing:admin.write': ['web'],
    'auto-routing:decide': ['ai-gateway'],
    'auto-routing:classify': ['ai-gateway'],
    'auto-routing-benchmark:admin.read': ['web'],
    'auto-routing-benchmark:admin.write': ['web'],
    'auto-routing-benchmark:routing-tables.read': ['ai-gateway', 'auto-routing', 'web'],
    'auto-routing-benchmark:case-inference': ['ai-gateway'],
    'auto-routing-benchmark:client-eval.execute': ['auto-routing'],
    'ai-gateway:auto-routing.denied-models.read': ['auto-routing'],
    'ai-gateway:benchmark-case.inference': ['auto-routing-benchmark'],
    'byok-kms:envelope.create': ['ai-gateway', 'web'],
    'byok-kms:envelope.decrypt': ['ai-gateway', 'web'],
    'ai-attribution:admin.read': ['web'],
    'ai-attribution:admin.write': ['web'],
    'git-token-service:github-user-authorizations.disconnect': ['web'],
    'git-token-service:github-user-authorizations.token': ['web'],
    'github-egress-rest:git-token-service': ['git-token-service'],
    'github-egress-git:git-token-service': ['git-token-service'],
    'github-egress-rest:cloud-agent-next': ['cloud-agent-next'],
    'github-egress-rest:web': ['web'],
    'github-egress-git:web': ['web'],
    'github-egress-rest:cloudflare-security-sync': ['cloudflare-security-sync'],
    'github-egress-git:cloudflare-security-sync': ['cloudflare-security-sync'],
    'github-egress-rest:security-auto-analysis': ['security-auto-analysis'],
    'github-egress-git:security-auto-analysis': ['security-auto-analysis'],
    'github-egress-rest:factory': ['factory'],
    'git-token-service:gitlab-credentials.resolve': ['web'],
    'git-token-service:bitbucket.repositories.read': ['web'],
    'git-token-service:bitbucket.workspace-access-token': ['web'],
    'git-token-service:bitbucket.pull-request.read': ['web'],
    'git-token-service:bitbucket.webhooks.ensure': ['web'],
    'git-token-service:bitbucket.webhooks.delete': ['web'],
    'sts:secret-crud': ['web'],
  };
  /** The Workers that send C1 tokens over a production-only worker binding. */
  const ACTIVATED = [
    'container-usage-meter',
    'cloudflare-scim-sync',
    'user-data-export',
    'cloudflare-security-sync',
    'models-health-check',
    'web-health-check',
    'security-auto-analysis',
    'auto-routing-benchmark',
    'auto-routing',
    'cloud-agent-next',
    'kilo-code-review-worker',
  ];
  /**
   * Registered scopes outside phase 2 C1, each with its kind: the canary pair, the UTS service
   * scopes, the phase 4 service scopes, the CI scopes and the relay scopes. The
   * reserved scopes (`STS_RESERVED_SCOPES`) are left out by name.
   */
  const NOT_C1: Readonly<Record<string, string>> = {
    'web:sts.canary': 'canary',
    'usage-ingest:sts.canary': 'canary',
    'uts-feed:revocation.read': 'UTS',
    'uts-feed:widget-revocations.read': 'UTS',
    'git-token-service:rpc.tokens.read': 'Worker RPC authentication',
    'git-token-service:rpc.cloud-agent': 'Worker RPC authentication',
    'session-ingest:rpc.cloud-agent': 'Worker RPC authentication',
    'uts:tickets.redeem': 'Worker RPC authentication',
    'webhook-agent-ingest:runtime-admission.authorize': 'Worker RPC authentication',
    'kilo-chat:sandbox.destroy': 'Worker RPC authentication',
    [STS_UTS_PAT_LOOKUP.scope]: 'UTS Gateway PAT lookup',
    [STS_UTS_BOT_KEY_LOOKUP.scope]: 'UTS Gateway org bot key lookup',
    'uts:subjects.revoke': 'UTS',
    'uts:authority.sync': 'UTS',
    'uts:browser-sessions.end': 'UTS',
    'uts:device-sessions.end': 'UTS',
    'uts:api-credentials.revoke': 'UTS',
    'uts:token-exchange': 'UTS',
    'uts:delegation-renew': 'UTS Cloud Agent runtime renewal and revoke',
    'uts:work-grant.revoke': 'UTS',
    'uts:work-grant.derive': 'UTS',
    'uts:work-grant.runtime': 'UTS bot runtime delegation',
    'uts:discord-stream.register': 'UTS Discord stream registration',
    'uts:discord-stream.issue': 'UTS Discord stream issuance',
    'uts:discord-stream.redeem': 'UTS Discord stream redemption',
    'web:security-analysis.principal.resolve': 'UTS',
    'web:work-grant-link.validate': 'UTS',
    'web:bot-link.validate': 'UTS bot enrollment verification',
    'web:uts-sign-in.resolve': 'UTS exact Web account lookup',
    'web:uts-sign-in.create': 'UTS first-time Web account creation',
    'web:uts-sign-in.link': 'UTS OAuth sign-in method link on Web-managed accounts',
    'web:uts-sso.resolve': 'UTS live organization SSO authority',
    'web:uts-orgs.list': 'UTS live organization picker',
    'uts:bot-token.mint': 'UTS',
    'uts:ci-bot-account.provision': 'UTS',
    'uts:accounts.import': 'UTS',
    'uts:accounts.read': 'UTS',
    'uts:grants.live.read': 'UTS',
    'uts:workflow-token.mint': 'UTS',
    'uts:workflow-grant.verify': 'UTS',
    'uts:workflow-grant.factory-manage': 'UTS development-only consent recovery and revocation',
    'uts:workflow-grant.migrate-git-forge': 'UTS',
    'uts:keys.revoke-kid': 'UTS',
    'uts:recovery.clear': 'UTS credential-recovery clear',
    [STS_UTS_SIGNUP_JA4_WRITE.scope]: 'UTS Web sign-up JA4 registration',
    'uts:sandbox-grant.issue': 'UTS sandbox grant',
    'uts:sandbox-token.mint': 'UTS sandbox broker mint',
    'uts:runtime-handle.issue': 'UTS sandbox-local handle',
    'uts:runtime-handle.verify': 'UTS sandbox-local handle',
    'uts:preview-session.issue': 'UTS preview-host session',
    'uts:preview-session.verify': 'UTS preview-host session',
    'ai-gateway-secure-proxy:request.forward': 'phase 4',
    'usage-ingest:usage.publish': 'phase 4',
    'web:usage.record': 'phase 4',
    'o11y:api-metrics.write': 'phase 4',
    'o11y:alerting.read': 'phase 4',
    'o11y:alerting.write': 'phase 4',
    'bouncer:decide': 'phase 4',
    'bouncer:usage.write': 'phase 4',
    'bouncer:signup.decide': 'phase 4',
    'web:mcp-catalog-token.mint': 'CI',
    'web:operator.read': 'CI',
    'web:operator.write': 'CI',
    'web:pages-auth.exchange': 'U1 Pages sign-in exchange',
    'web:pages-auth.organization-members.read': 'U1 Pages member search',
    [STS_GITHUB_APP_RELAY_STS_MINT.scope]:
      'STS internal relay mint; never granted to external policies',
    'audit-relay:credential-issuance.publish': 'C4 receipt ingress; no mint grant until enrollment',
    [STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope]:
      'internal-read-proxy token management; granted to web in production only',
    [STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE.scope]:
      'internal-read-proxy demotion revocation; granted to web in production only',
    [STS_INTERNAL_READ_PROXY_AXIOM_READ.scope]:
      'internal-read-proxy Axiom APL read; granted to kwf-scanner in production only',
    [STS_INTERNAL_READ_PROXY_BILLING_READ.scope]:
      'internal-read-proxy cloud billing/usage read; granted to kwf-scanner in production only',
    [STS_INTERNAL_READ_PROXY_DB_EXPLAIN.scope]:
      'internal-read-proxy Postgres EXPLAIN read; granted to kwf-scanner in production only',
    [STS_INTERNAL_READ_PROXY_SENTRY_READ.scope]:
      'internal-read-proxy Sentry read; granted to kwf-scanner in production only',
    [STS_INTERNAL_READ_PROXY_POSTHOG_READ.scope]:
      'internal-read-proxy PostHog read; granted to kwf-scanner and kwf-fixer-launcher in production only',
    [STS_INTERNAL_READ_PROXY_PYLON_READ.scope]:
      'internal-read-proxy Pylon support-issue read; granted to kwf-scanner in production only',
    [STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ.scope]:
      'internal-read-proxy performance-profile pprof/trace read; granted to kwf-scanner in production only',
    [STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ.scope]:
      'reverse eligibility callback; granted to internal-read-proxy in production only',
    'kiloclaw:platform.status.read': 'T3-I1 INTERNAL_API_SECRET dual-accept cutover',
    'kiloclaw:platform.gateway-token.read': 'T3-I1 INTERNAL_API_SECRET dual-accept cutover',
    'kiloclaw:platform.gmail-history.write': 'T3-I1 INTERNAL_API_SECRET dual-accept cutover',
    'kiloclaw:platform.gmail-oidc.read': 'T3-I1 INTERNAL_API_SECRET dual-accept cutover',
    'kiloclaw:platform.inbound-email.deliver': 'T3-I1 INTERNAL_API_SECRET dual-accept cutover',
    'kiloclaw:platform.lifecycle.write': 'T3-I1 INTERNAL_API_SECRET dual-accept cutover',
    'web:kiloclaw.billing-side-effects.write': 'T3-I1 INTERNAL_API_SECRET dual-accept cutover',
    'web:kiloclaw.instance-ready.write': 'T3-I1 INTERNAL_API_SECRET dual-accept cutover',
    'web:kiloclaw.scheduled-actions.write': 'T3-I1 INTERNAL_API_SECRET dual-accept cutover',
    'cloud-agent-next:org-pending-interactions.forward':
      'org pending-interactions read receiver; granted to web in production',
    'uts:selected-organization-grants.current':
      'org pending-interactions grant lookup; granted to web in production',
  };
  /** Registered scopes that no shipped policy grants, with the reason for each omission. */
  const UNGRANTED: Readonly<Record<string, string>> = {};

  it('grants Security Sync Web dispatch, GitHub egress, and Git Token Service audiences', () => {
    const policy = policyIndex.get('production', 'cloudflare-security-sync');
    expect(policy?.audiences).toEqual([
      'web',
      'github-egress-rest',
      'github-egress-git',
      'git-token-service',
    ]);
    expect(policy?.scopes).toContain('web:security-notifications.dispatch');
  });

  it('classifies every registered scope as a C1 grant, intentionally ungranted, or not C1', () => {
    const registered = Object.values(STS_SCOPE_REGISTRY).flatMap(entry => entry.scopes);
    const unclassified = registered.filter(
      scope =>
        !STS_RESERVED_SCOPES.includes(scope) &&
        !Object.hasOwn(SENDERS, scope) &&
        !Object.hasOwn(NOT_C1, scope) &&
        !Object.hasOwn(UNGRANTED, scope)
    );
    expect(unclassified).toEqual([]);
    const listed = [...Object.keys(SENDERS), ...Object.keys(NOT_C1), ...Object.keys(UNGRANTED)];
    expect(listed.filter(scope => !registered.includes(scope))).toEqual([]);
    expect(Object.keys(UNGRANTED).filter(scope => Object.hasOwn(SENDERS, scope))).toEqual([]);
    expect(Object.keys(UNGRANTED).filter(scope => Object.hasOwn(NOT_C1, scope))).toEqual([]);
  });

  it.each([
    'cloud-agent-next:org-pending-interactions.forward',
    'uts:selected-organization-grants.current',
  ])('grants %s exclusively to web in production and to no policy in development', scope => {
    for (const environment of STS_ENVIRONMENTS) {
      const holders = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(scope))
        .map(policy => policy.workload);
      expect(holders).toEqual(environment === 'production' ? ['web'] : []);
    }
  });

  it.each(Object.entries(SENDERS))(
    'grants %s to %s in production and to no other policy',
    (scope, senders) => {
      for (const sender of senders) {
        expect(policyIndex.get('production', sender)).toMatchObject({
          audiences: expect.arrayContaining([scope.slice(0, scope.indexOf(':'))]),
          scopes: expect.arrayContaining([scope]),
        });
      }
      expect(
        policyIndex
          .forEnvironment('production')
          .filter(policy => policy.scopes.includes(scope))
          .map(policy => policy.workload)
          .sort()
      ).toEqual(senders);
    }
  );

  it.each(['development'] as const)(
    'grants only the C1 scopes with a sender and receiver in %s',
    environment => {
      for (const policy of policyIndex.forEnvironment(environment)) {
        expect(policy.scopes.filter(scope => Object.hasOwn(SENDERS, scope))).toEqual(
          environment === 'development' && policy.workload === 'ai-gateway'
            ? ['web:usage.region-handoff.record']
            : []
        );
      }
    }
  );

  it.each(ACTIVATED)('serves %s as a production-only worker binding', workload => {
    expect(policyIndex.get('production', workload)).toMatchObject({
      environments: ['production'],
      identity: { kind: 'worker-binding' },
    });
    expect(policyIndex.get('development', workload)).toBeNull();
  });

  it('grants each activated Worker only its expected production scopes', () => {
    for (const workload of ACTIVATED) {
      const own = Object.entries(SENDERS)
        .filter(([, senders]) => senders.includes(workload))
        .map(([scope]) => scope);
      if (WORKFLOW_EXCHANGE_WORKERS.includes(workload)) {
        own.push('uts:token-exchange', 'uts:work-grant.revoke');
      }
      if (workload === 'kilo-code-review-worker' || workload === 'security-auto-analysis') {
        own.push('uts:work-grant.derive');
      }
      if (workload === 'auto-routing-benchmark') own.unshift('uts:bot-token.mint');
      own.push(...(UTS_LOCAL_CREDENTIAL_SCOPES[workload] ?? []));
      if (workload === 'cloud-agent-next') {
        own.splice(own.indexOf('web:bot-session.callback') + 1, 0, 'web:bot-link.validate');
        own.push(
          'uts:token-exchange',
          'uts:delegation-renew',
          'uts:work-grant.runtime',
          'uts:discord-stream.register',
          'uts:discord-stream.redeem',
          'uts-feed:revocation.read',
          'git-token-service:rpc.tokens.read',
          'git-token-service:rpc.cloud-agent',
          'session-ingest:rpc.cloud-agent',
          'uts:tickets.redeem',
          'webhook-agent-ingest:runtime-admission.authorize'
        );
      }
      if (workload === 'auto-routing' || workload === 'user-data-export') {
        own.push('uts-feed:revocation.read');
      }
      if (workload === 'cloudflare-security-sync' || workload === 'security-auto-analysis') {
        own.push('git-token-service:rpc.tokens.read');
      }
      expect(policyIndex.get('production', workload)?.scopes).toEqual(own);
    }
  });
});

describe('MCP catalog token mint grants of the shipped policies', () => {
  const allowlist = STS_SCOPE_WORKLOADS[STS_WEB_MCP_CATALOG_TOKEN_MINT.scope];

  it.each(STS_ENVIRONMENTS)('grants the CI scope only to the catalog jobs in %s', environment => {
    expect(
      policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(STS_WEB_MCP_CATALOG_TOKEN_MINT.scope))
        .map(policy => policy.workload)
        .sort()
    ).toEqual(environment === 'production' ? [...allowlist].sort() : []);
  });

  it('refuses the catalog token scope for a workload outside the shared allowlist', () => {
    expect(() =>
      loadPolicies({
        'app-one.yaml': withGrants(`scopes: ['${STS_WEB_MCP_CATALOG_TOKEN_MINT.scope}']\n`),
      })
    ).toThrow(
      `scope ${STS_WEB_MCP_CATALOG_TOKEN_MINT.scope} may only be granted to workloads ${allowlist.join(', ')}`
    );
  });
});

describe('Bouncer Watch credentials', () => {
  it('grants only the Watch Worker its production bot mint scope and replica URL, with no alias or dynamic grant', () => {
    const production = policyIndex.get('production', 'bouncer-watch');
    expect(production).toMatchObject({
      audiences: ['uts'],
      scopes: ['uts:bot-token.mint'],
      identity: { kind: 'worker-binding' },
      secrets: [
        'BOUNCER_WATCH_AXIOM_QUERY_TOKEN',
        'BOUNCER_WATCH_REPLICA_URL',
        'BOUNCER_WATCH_SLACK_BOT_TOKEN',
        'BOUNCER_WATCH_SLACK_FISHY_WEBHOOK_URL',
      ],
      dynamic: [],
    });
    // The column-scoped reporting login's own row: no alias to the Web runtime replica URL.
    expect(production?.aliases).toBeUndefined();
    expect(policyIndex.get('development', 'bouncer-watch')).toBeNull();
    const productionHolders = [...UTS_BOT_TOKEN_MINT_WORKLOADS].sort();
    for (const environment of STS_ENVIRONMENTS) {
      const holders = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes('uts:bot-token.mint'))
        .map(policy => policy.workload)
        .sort();
      expect(holders).toEqual(environment === 'production' ? productionHolders : []);
    }
  });
});

describe('the shipped KWF security workload policies', () => {
  const ciRepos: Record<string, true> = {
    'Kilo-Org/cloud': true,
    'Kilo-Org/bouncer': true,
  };
  const kwfReadonlyGrants = (permissions: Record<string, 'read'>, maxPerHour: number) =>
    ['Kilo-Org/cloud', 'Kilo-Org/bouncer', 'Kilo-Org/kilocode'].map(repository => ({
      grant: 'github-app-token',
      installation: 'kwf-readonly',
      repositories: [repository],
      permissions: ciRepos[repository] ? { actions: 'read', ...permissions } : permissions,
      maxPerHour,
    }));
  const scannerGrants = kwfReadonlyGrants({ contents: 'read', pull_requests: 'read' }, 60);
  const fixerPermissions: Record<string, 'read'> = {
    contents: 'read',
    pull_requests: 'read',
    checks: 'read',
    statuses: 'read',
  };
  const fixerGrants = kwfReadonlyGrants(fixerPermissions, 240);
  const launcherGrants = kwfReadonlyGrants(fixerPermissions, 120);
  const publisherGrants = ['Kilo-Org/cloud', 'Kilo-Org/bouncer', 'Kilo-Org/kilocode'].map(
    repository => ({
      grant: 'github-app-token',
      installation: 'kwf-publisher',
      repositories: [repository],
      permissions: ciRepos[repository]
        ? {
            contents: 'write',
            pull_requests: 'write',
            issues: 'write',
            checks: 'read',
            statuses: 'read',
            workflows: 'write',
          }
        : {
            contents: 'write',
            pull_requests: 'write',
            issues: 'write',
            checks: 'read',
            statuses: 'read',
          },
      maxPerHour: 240,
    })
  );

  it.each([
    [
      'kwf-fixer',
      '102614159542622075779',
      ['uts:bot-token.mint'],
      fixerGrants,
      ['KWF_SLACK_ALERT_WEBHOOK_URL'],
    ],
    [
      'kwf-publisher',
      '105242345012212103847',
      ['uts:bot-token.mint'],
      [
        ...publisherGrants,
        {
          grant: 'github-app-token',
          installation: 'kwf-publisher',
          repositories: ['Kilo-Org/cloud'],
          permissions: { checks: 'write' },
          maxPerHour: 240,
        },
      ],
      ['KWF_GPG_SIGNING_KEY', 'KWF_SLACK_ALERT_WEBHOOK_URL'],
    ],
    [
      'kwf-fixer-launcher',
      '100757197578204354553',
      [STS_INTERNAL_READ_PROXY_POSTHOG_READ.scope],
      launcherGrants,
      ['KWF_EVGENY_REVIEW_SECRET', 'KWF_SLACK_ALERT_WEBHOOK_URL', 'KWF_SLACK_FEED_WEBHOOK_URL'],
    ],
    [
      'kwf-scanner',
      '106644449633204944029',
      [
        'uts:bot-token.mint',
        STS_INTERNAL_READ_PROXY_AXIOM_READ.scope,
        STS_INTERNAL_READ_PROXY_BILLING_READ.scope,
        STS_INTERNAL_READ_PROXY_DB_EXPLAIN.scope,
        STS_INTERNAL_READ_PROXY_SENTRY_READ.scope,
        STS_INTERNAL_READ_PROXY_POSTHOG_READ.scope,
        STS_INTERNAL_READ_PROXY_PYLON_READ.scope,
        STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ.scope,
      ],

      scannerGrants,
      ['KWF_ORCAROUTER_API_KEY', 'KWF_SLACK_ALERT_WEBHOOK_URL', 'KWF_SLACK_FEED_WEBHOOK_URL'],
    ],
  ])(
    'limits %s to its own production identity and grants',
    (workload, subject, scopes, dynamic, secrets) => {
      const audiences = [...new Set(scopes.map(scope => scope.split(':')[0]))];
      expect(policyIndex.get('production', workload)).toEqual({
        workload,
        environments: ['production'],
        sharedFolder: '/workloads/kwf',
        identity: {
          kind: 'gcp-oidc',
          serviceAccountEmail: `${workload}@kilocode.iam.gserviceaccount.com`,
          subject,
        },
        secrets,
        audiences,
        scopes,
        dynamic,
        environmentGrants: {},
      });
      expect(policyIndex.get('development', workload)).toBeNull();
    }
  );

  it('limits kwf-webhook to its own production identity and grants', () => {
    expect(policyIndex.get('production', 'kwf-webhook')).toEqual({
      workload: 'kwf-webhook',
      environments: ['production'],
      sharedFolder: undefined,
      identity: {
        kind: 'gcp-oidc',
        serviceAccountEmail: 'kwf-webhook@kilocode.iam.gserviceaccount.com',
        subject: '106228513654147855689',
      },
      secrets: [
        'KWF_GITHUB_WEBHOOK_SECRET',
        'KWF_AXIOM_INTAKE_TOKEN',
        'KWF_O11Y_INTAKE_TOKEN',
        'KWF_SENTRY_INTAKE_SECRET',
      ],
      audiences: [],
      scopes: [],
      dynamic: [
        {
          grant: 'github-app-token',
          installation: 'kilo-kwf-gh-runner',
          repositories: ['Kilo-Org/cloud'],
          permissions: {
            actions: 'write',
            organization_self_hosted_runners: 'write',
          },
          maxPerHour: 120,
        },
        {
          grant: 'github-app-token',
          installation: 'kwf-readonly',
          repositories: ['Kilo-Org/cloud'],
          permissions: { contents: 'read', pull_requests: 'read' },
          maxPerHour: 60,
        },
      ],
      environmentGrants: {},
    });
    expect(policyIndex.get('development', 'kwf-webhook')).toBeNull();
  });

  it('limits kwf-incident-tick to its own production identity and grants', () => {
    expect(policyIndex.get('production', 'kwf-incident-tick')).toEqual({
      workload: 'kwf-incident-tick',
      environments: ['production'],
      sharedFolder: '/workloads/kwf',
      identity: {
        kind: 'gcp-oidc',
        serviceAccountEmail: 'kwf-incident-tick@kilocode.iam.gserviceaccount.com',
        subject: '104246656482200768197',
      },
      secrets: [
        'KWF_SLACK_ALERT_WEBHOOK_URL',
        'KWF_AXIOM_ANNOTATIONS_READ_TOKEN',
        'KWF_AXIOM_PLATFORM_AUDIT_TOKEN',
      ],
      audiences: [],
      scopes: [],
      dynamic: [
        {
          grant: 'github-app-token',
          installation: 'kwf-readonly',
          repositories: ['Kilo-Org/cloud'],
          permissions: { contents: 'read', deployments: 'read' },
          maxPerHour: 60,
        },
      ],
      environmentGrants: {},
    });
    expect(policyIndex.get('development', 'kwf-incident-tick')).toBeNull();
  });

  it('limits kwf-e2e-runner to its own production identity and grants', () => {
    expect(policyIndex.get('production', 'kwf-e2e-runner')).toEqual({
      workload: 'kwf-e2e-runner',
      environments: ['production'],
      identity: {
        kind: 'gcp-oidc',
        serviceAccountEmail: 'kwf-e2e-runner@kilocode.iam.gserviceaccount.com',
        subject: '109949975672859945241',
      },
      secrets: [
        'KWF_E2E_WEB_PASSKEY_JSON',
        'KWF_E2E_EXT_PASSKEY_JSON',
        'KWF_E2E_MOBILE_ATTESTATION_PRIVATE_KEY_PEM',
      ],
      localOnlySecrets: [
        'KWF_E2E_WEB_PASSKEY_JSON',
        'KWF_E2E_EXT_PASSKEY_JSON',
        'KWF_E2E_MOBILE_ATTESTATION_PRIVATE_KEY_PEM',
      ],
      audiences: ['uts'],
      scopes: ['uts:bot-token.mint'],
      dynamic: [
        {
          grant: 'github-app-token',
          installation: 'kwf-readonly',
          repositories: ['Kilo-Org/cloud'],
          permissions: {
            actions: 'read',
            contents: 'read',
            deployments: 'read',
            pull_requests: 'read',
          },
          maxPerHour: 30,
        },
      ],
      environmentGrants: {},
    });
    expect(policyIndex.get('development', 'kwf-e2e-runner')).toBeNull();
  });

  it('limits ci-kwf-infra-drift to its own production identity and grants', () => {
    expect(policyIndex.get('production', 'ci-kwf-infra-drift')).toEqual({
      workload: 'ci-kwf-infra-drift',
      environments: ['production'],
      identity: {
        kind: 'github-oidc',
        repository: 'Kilo-Org/kilo-workflow',
        repositoryId: '1318016543',
        repositoryOwnerId: '201822503',
        environment: 'production',
        refs: ['refs/heads/main'],
        requireRefProtected: true,
        jobWorkflowRefs: [
          'Kilo-Org/kilo-workflow/.github/workflows/infra-drift.yml@refs/heads/main',
        ],
        directWorkflow: true,
        events: ['schedule', 'workflow_dispatch'],
      },
      secrets: ['KWF_SLACK_ALERT_WEBHOOK_URL'],
      audiences: [],
      scopes: [],
      dynamic: [],
      environmentGrants: {},
    });
    expect(policyIndex.get('development', 'ci-kwf-infra-drift')).toBeNull();
  });
});

describe('the shipped kilo-mcp policy', () => {
  it('grants exactly the broker exchange and uts-feed read in production: no secret, no dynamic grant, no development', () => {
    expect(policyIndex.get('production', 'kilo-mcp')).toEqual({
      workload: 'kilo-mcp',
      environments: ['production'],
      identity: { kind: 'worker-binding' },
      secrets: [],
      audiences: ['uts', 'uts-feed'],
      scopes: ['uts:token-exchange', 'uts-feed:revocation.read'],
      dynamic: [],
      environmentGrants: {},
    });
    expect(policyIndex.get('development', 'kilo-mcp')).toBeNull();
  });

  it.each(STS_ENVIRONMENTS)(
    'limits STS exchange enrollment to the exact workloads in %s; UTS admission is separate',
    environment => {
      const exchangeCallers = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes('uts:token-exchange'));
      expect(exchangeCallers.map(policy => policy.workload).sort()).toEqual(
        environment === 'production'
          ? [...WORKFLOW_EXCHANGE_WORKERS, 'cloud-agent-next', 'kilo-mcp', 'web'].sort()
          : []
      );
      for (const policy of exchangeCallers) {
        expect(policy.identity.kind).toBe(
          policy.workload === 'web' ? 'vercel-oidc' : 'worker-binding'
        );
        expect(policy.audiences).toContain('uts');
      }
    }
  );

  it.each(STS_ENVIRONMENTS)('allows exact configured work-grant revokers in %s', environment => {
    expect(
      policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes('uts:work-grant.revoke'))
        .map(policy => policy.workload)
        .sort()
    ).toEqual(environment === 'production' ? [...WORKFLOW_EXCHANGE_WORKERS, 'web'].sort() : []);
  });

  it.each(STS_ENVIRONMENTS)(
    'admits only automatic review and security for derivation in %s',
    environment => {
      expect(
        policyIndex
          .forEnvironment(environment)
          .filter(policy => policy.scopes.includes('uts:work-grant.derive'))
          .map(policy => policy.workload)
          .sort()
      ).toEqual(
        environment === 'production' ? ['kilo-code-review-worker', 'security-auto-analysis'] : []
      );
    }
  );
});

describe('UTS account grants of the shipped web policy (D151)', () => {
  const ACCOUNT_SCOPES = [STS_UTS_ACCOUNTS_IMPORT.scope, STS_UTS_ACCOUNTS_READ.scope];
  const CI_BOT_PROVISION_SCOPE = 'uts:ci-bot-account.provision';
  const WEB_UTS_SCOPES = [...WEB_UTS_LIFECYCLE_SCOPES, CI_BOT_PROVISION_SCOPE];

  it('registers both scopes under the uts audience', () => {
    expect(STS_UTS_ACCOUNTS_IMPORT.audience).toBe('uts');
    expect(STS_UTS_ACCOUNTS_READ.audience).toBe('uts');
    expect(STS_SCOPE_REGISTRY.uts.scopes).toEqual(expect.arrayContaining(ACCOUNT_SCOPES));
  });

  it('grants only the declared UTS scopes to Web', () => {
    const production = policyIndex.get('production', 'web');
    expect(production?.audiences).toContain('uts');
    expect(production?.scopes.filter(scope => scope.startsWith('uts:'))).toEqual([
      ...ACCOUNT_SCOPES,
      CI_BOT_PROVISION_SCOPE,
      'uts:token-exchange',
      'uts:work-grant.revoke',
      STS_UTS_GRANTS_LIVE_READ.scope,
      'uts:selected-organization-grants.current',
      'uts:workflow-token.mint',
      STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE.scope,
      'uts:keys.revoke-kid',
      STS_UTS_RECOVERY_CLEAR.scope,
      'uts:browser-sessions.end',
      'uts:authority.sync',
      'uts:subjects.revoke',
      'uts:device-sessions.end',
      'uts:api-credentials.revoke',
      'uts:discord-stream.issue',
      STS_UTS_SIGNUP_JA4_WRITE.scope,
      STS_UTS_PAT_LOOKUP.scope,
    ]);
  });

  it('grants them to web alone in production and to no shipped workload in development', () => {
    const productionHolders = policyIndex
      .forEnvironment('production')
      .filter(policy => WEB_UTS_SCOPES.some(scope => policy.scopes.includes(scope)))
      .map(policy => policy.workload);
    expect(productionHolders).toEqual(['web']);
    const developmentHolders = policyIndex
      .forEnvironment('development')
      .filter(policy => WEB_UTS_SCOPES.some(scope => policy.scopes.includes(scope)))
      .map(policy => policy.workload);
    expect(developmentHolders).toEqual([]);
  });

  it.each([
    'uts:sandbox-grant.issue',
    'uts:sandbox-token.mint',
    'uts:runtime-handle.issue',
    'uts:runtime-handle.verify',
    'uts:preview-session.issue',
    'uts:preview-session.verify',
  ])('binds %s only to Cloud Agent in production', scope => {
    for (const environment of STS_ENVIRONMENTS) {
      const callers = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(scope))
        .map(policy => policy.workload);
      expect(callers).toEqual(environment === 'production' ? ['cloud-agent-next'] : []);
    }
  });

  it('grants Web sign-up JA4 in production', () => {
    const { audience, scope } = STS_UTS_SIGNUP_JA4_WRITE;
    expect(STS_SCOPE_REGISTRY[audience].scopes).toContain(scope);
    expect(policyIndex.get('production', 'web')?.scopes).toContain(scope);
  });

  it('grants internal-read-proxy scopes only to web in production', () => {
    for (const entry of [
      STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
      STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
    ]) {
      expect(STS_SCOPE_REGISTRY[entry.audience].scopes).toContain(entry.scope);
      expect(policyIndex.get('production', 'web')?.scopes).toContain(entry.scope);
      expect(
        policyIndex
          .forEnvironment('production')
          .filter(policy => policy.scopes.includes(entry.scope))
          .map(policy => policy.workload)
      ).toEqual(['web']);
    }
  });

  it('grants internal-read-proxy:axiom.read, billing.read, db.explain, sentry.read, pylon.read, and perf-profile.read ONLY to kwf-scanner in production', () => {
    expect(policyIndex.get('production', 'kwf-janitor-sentry')).toBeNull();
    for (const entry of [
      STS_INTERNAL_READ_PROXY_AXIOM_READ,
      STS_INTERNAL_READ_PROXY_BILLING_READ,
      STS_INTERNAL_READ_PROXY_DB_EXPLAIN,
      STS_INTERNAL_READ_PROXY_SENTRY_READ,
      STS_INTERNAL_READ_PROXY_PYLON_READ,
      STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ,
    ]) {
      expect(STS_SCOPE_REGISTRY[entry.audience].scopes).toContain(entry.scope);
      expect(
        policyIndex
          .forEnvironment('production')
          .filter(policy => policy.scopes.includes(entry.scope))
          .map(policy => policy.workload)
          .sort()
      ).toEqual(['kwf-scanner']);
      expect(
        policyIndex
          .forEnvironment('development')
          .filter(policy => policy.scopes.includes(entry.scope))
      ).toEqual([]);
      expect(policyIndex.get('production', 'kwf-fixer')?.scopes ?? []).not.toContain(entry.scope);
    }
  });

  it('grants internal-read-proxy:posthog.read ONLY to kwf-scanner and kwf-fixer-launcher in production', () => {
    const entry = STS_INTERNAL_READ_PROXY_POSTHOG_READ;
    expect(STS_SCOPE_REGISTRY[entry.audience].scopes).toContain(entry.scope);
    expect(
      policyIndex
        .forEnvironment('production')
        .filter(policy => policy.scopes.includes(entry.scope))
        .map(policy => policy.workload)
        .sort()
    ).toEqual(['kwf-fixer-launcher', 'kwf-scanner']);
    expect(
      policyIndex
        .forEnvironment('development')
        .filter(policy => policy.scopes.includes(entry.scope))
    ).toEqual([]);
    expect(policyIndex.get('production', 'kwf-fixer')?.scopes ?? []).not.toContain(entry.scope);
    expect(policyIndex.get('production', 'web')?.scopes ?? []).not.toContain(entry.scope);
  });

  it('grants internal-read-proxy only its read-only upstream credentials, in production only', () => {
    const production = policyIndex.get('production', 'internal-read-proxy');
    expect(production?.identity).toEqual({ kind: 'worker-binding' });
    expect([...(production?.audiences ?? [])].sort()).toEqual(['uts-feed', 'web']);
    expect([...(production?.scopes ?? [])].sort()).toEqual([
      'uts-feed:revocation.read',
      STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ.scope,
    ]);
    expect([...(production?.secrets ?? [])].sort()).toEqual(
      [...INTERNAL_READ_PROXY_SECRET_NAMES].sort()
    );
    expect(production?.dynamic).toEqual([]);
    expect(policyIndex.get('development', 'internal-read-proxy')).toBeNull();
  });
});

describe('AI Attribution admin grants of the shipped web policy', () => {
  const ADMIN_SCOPES = [STS_AI_ATTRIBUTION_ADMIN_READ.scope, STS_AI_ATTRIBUTION_ADMIN_WRITE.scope];

  it('registers the two admin scopes under the ai-attribution audience and no other', () => {
    expect(STS_AI_ATTRIBUTION_ADMIN_READ.audience).toBe('ai-attribution');
    expect(STS_AI_ATTRIBUTION_ADMIN_WRITE.audience).toBe('ai-attribution');
    expect(STS_SCOPE_REGISTRY['ai-attribution'].scopes).toEqual(ADMIN_SCOPES);
  });

  it('grants exactly the two admin scopes to web under their audience in production', () => {
    const production = policyIndex.get('production', 'web');
    expect(production?.audiences).toContain('ai-attribution');
    expect(production?.scopes.filter(scope => scope.startsWith('ai-attribution:'))).toEqual(
      ADMIN_SCOPES
    );
  });

  it('grants the audience and both admin scopes to web alone in production', () => {
    const production = policyIndex.forEnvironment('production');
    expect(
      production
        .filter(policy => policy.audiences.includes('ai-attribution'))
        .map(policy => policy.workload)
    ).toEqual(['web']);
    for (const scope of ADMIN_SCOPES) {
      expect(
        production.filter(policy => policy.scopes.includes(scope)).map(policy => policy.workload)
      ).toEqual(['web']);
    }
  });

  it.each(STS_ENVIRONMENTS.filter(environment => environment !== 'production'))(
    'grants neither the audience nor the admin scopes in %s',
    environment => {
      const policies = policyIndex.forEnvironment(environment);
      expect(policies.filter(policy => policy.audiences.includes('ai-attribution'))).toEqual([]);
      for (const scope of ADMIN_SCOPES) {
        expect(policies.filter(policy => policy.scopes.includes(scope))).toEqual([]);
      }
    }
  );

  it('serves no Web policy outside production, so no other Vercel target names either', () => {
    expect(policyIndex.get('development', 'web')).toBeNull();
  });
});

describe('GitHub App relay STS mint', () => {
  it.each(STS_ENVIRONMENTS)('is not granted by any shipped policy in %s', environment => {
    expect(
      policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(STS_GITHUB_APP_RELAY_STS_MINT.scope))
    ).toEqual([]);
  });
});

describe('policy environment grants', () => {
  const allEnvironments = `
workload: app-one
environments: [development, production]
identity:
  kind: worker-binding
secrets: [APP_ONE_SECRET]
scopes: ['gateway:models.read']
`;
  const developmentGrants = `environmentGrants:
  development:
    scopes: ['o11y:alerts.read', 'gateway:usage.write']
    secrets: [APP_ONE_EXTRA]
`;
  const load = (source: string) =>
    loadPolicies({ 'app-one.yaml': source }, { scopeRegistry: REGISTRY });
  const expectEnvironmentThrow = (source: string, fragment: string) =>
    expect(() => load(source)).toThrow(fragment);

  it('restricts an environment secret to its own folder only in that environment', () => {
    const source = `${allEnvironments}${developmentGrants}`;
    const index = load(`${source}    localOnlySecrets: [APP_ONE_EXTRA]
`);
    expect(index.get('development', 'app-one')?.localOnlySecrets).toEqual(['APP_ONE_EXTRA']);
    expect(index.get('production', 'app-one')?.localOnlySecrets).toBeUndefined();
    const localOnlyIndex = load(`${source}    localOnlySecrets: [APP_ONE_LOCAL]
`);
    expect(localOnlyIndex.get('development', 'app-one')).toMatchObject({
      secrets: ['APP_ONE_SECRET', 'APP_ONE_EXTRA', 'APP_ONE_LOCAL'],
      localOnlySecrets: ['APP_ONE_LOCAL'],
    });
    expect(localOnlyIndex.get('production', 'app-one')?.localOnlySecrets).toBeUndefined();
  });

  it('derives granted secrets from localOnlySecrets without duplicate errors', () => {
    const source = (secrets: string, localOnlySecrets: string, grants = '') => `
workload: app-one
environments: [development, production]
identity:
  kind: worker-binding
${secrets}${localOnlySecrets}scopes: ['gateway:models.read']
${grants}`;
    const onlyLocal = load(source('', 'localOnlySecrets: [APP_ONE_SECRET]\n'));
    expect(onlyLocal.get('production', 'app-one')).toMatchObject({
      secrets: ['APP_ONE_SECRET'],
      localOnlySecrets: ['APP_ONE_SECRET'],
    });
    const repeated = load(
      source('secrets: [APP_ONE_SECRET]\n', 'localOnlySecrets: [APP_ONE_SECRET]\n')
    );
    expect(repeated.get('production', 'app-one')?.secrets).toEqual(['APP_ONE_SECRET']);
    expect(() => load(source('secrets: [APP_ONE_SECRET, APP_ONE_SECRET]\n', ''))).toThrow(
      'secrets contains a duplicate'
    );
    expect(() => load(source('', 'localOnlySecrets: [APP_ONE_SECRET, APP_ONE_SECRET]\n'))).toThrow(
      'localOnlySecrets contains a duplicate'
    );

    // Restricting an already-granted base secret to its own folder in one environment is not a
    // duplicate, and leaves the other environment's grants untouched.
    const restricted = load(
      source(
        'secrets: [APP_ONE_SECRET]\n',
        '',
        'environmentGrants:\n  development:\n    localOnlySecrets: [APP_ONE_SECRET]\n'
      )
    );
    expect(restricted.get('development', 'app-one')).toMatchObject({
      secrets: ['APP_ONE_SECRET'],
      localOnlySecrets: ['APP_ONE_SECRET'],
    });
    expect(restricted.get('production', 'app-one')).toMatchObject({
      secrets: ['APP_ONE_SECRET'],
    });
    expect(restricted.get('production', 'app-one')?.localOnlySecrets).toBeUndefined();

    // An environment-only local secret is granted there, and an explicit environment grant that
    // repeats a base secret is still a duplicate.
    const envLocal = load(
      source('', '', 'environmentGrants:\n  development:\n    localOnlySecrets: [APP_ONE_LOCAL]\n')
    );
    expect(envLocal.get('development', 'app-one')).toMatchObject({
      secrets: ['APP_ONE_LOCAL'],
      localOnlySecrets: ['APP_ONE_LOCAL'],
    });
    expect(envLocal.get('production', 'app-one')?.secrets).toEqual([]);
    expect(() =>
      load(
        source(
          'secrets: [APP_ONE_SECRET]\n',
          '',
          'environmentGrants:\n  development:\n    secrets: [APP_ONE_SECRET]\n'
        )
      )
    ).toThrow('development: secrets contains a duplicate');

    // An explicit environment grant repeating a base secret is still a duplicate even when the
    // same environment also restricts that secret to local-only use.
    expect(() =>
      load(
        source(
          'secrets: [APP_ONE_SECRET]\n',
          '',
          'environmentGrants:\n  development:\n    secrets: [APP_ONE_SECRET]\n    localOnlySecrets: [APP_ONE_SECRET]\n'
        )
      )
    ).toThrow('development: secrets contains a duplicate');
    expect(() =>
      load(
        source(
          'secrets: [APP_ONE_SECRET]\n',
          '',
          'environmentGrants:\n  development:\n    secrets: [APP_ONE_SECRET, APP_ONE_SECRET]\n    localOnlySecrets: [APP_ONE_SECRET]\n'
        )
      )
    ).toThrow('development: secrets contains a duplicate');
  });

  it('adds a development grant where STS runs in development and nowhere else', async () => {
    const index = load(`${allEnvironments}${developmentGrants}`);
    expect(index.get('development', 'app-one')).toMatchObject({
      audiences: ['gateway', 'o11y'],
      scopes: ['gateway:models.read', 'o11y:alerts.read', 'gateway:usage.write'],
      secrets: ['APP_ONE_SECRET', 'APP_ONE_EXTRA'],
      environmentGrants: {},
    });
    expect(index.forEnvironment('development')[0]?.secrets).toContain('APP_ONE_EXTRA');
    const base = load(allEnvironments);
    for (const environment of ['production'] as const) {
      expect(index.get(environment, 'app-one')).toMatchObject({
        audiences: ['gateway'],
        scopes: ['gateway:models.read'],
        secrets: ['APP_ONE_SECRET'],
        environmentGrants: {},
      });
      // The other environment keeps the bundle, snapshot and hash of the policy without the grant.
      expect(await index.workloadHash(environment, 'app-one')).toBe(
        await base.workloadHash(environment, 'app-one')
      );
      expect(index.snapshot(environment)).toEqual(base.snapshot(environment));
      expect(await index.hash(environment)).toBe(await base.hash(environment));
    }
    expect(await index.workloadHash('development', 'app-one')).not.toBe(
      await base.workloadHash('development', 'app-one')
    );
    expect(await index.hash('development')).not.toBe(await base.hash('development'));
  });

  it.each(['[staging]', '[preview]', '[staging, production]'])(
    'refuses a policy whose environments are %s',
    environments => {
      expectEnvironmentThrow(
        allEnvironments.replace(
          'environments: [development, production]',
          `environments: ${environments}`
        ),
        'does not match the policy schema'
      );
    }
  );

  it('refuses a key outside environments, an empty entry, a retired key and an unknown field', () => {
    expectEnvironmentThrow(
      `${valid}environmentGrants:\n  development:\n    secrets: [APP_ONE_EXTRA]\n`,
      'environmentGrants.development names an environment the policy does not list'
    );
    expectEnvironmentThrow(
      `${allEnvironments}environmentGrants:\n  development: {}\n`,
      'environmentGrants.development grants nothing'
    );
    for (const key of ['staging', 'preview', 'custom:env_S1']) {
      expectEnvironmentThrow(
        `${allEnvironments}environmentGrants:\n  ${key}:\n    secrets: [APP_ONE_EXTRA]\n`,
        'does not match the policy schema'
      );
    }
    expectEnvironmentThrow(
      `${allEnvironments}environmentGrants:\n  development:\n    secrets: [APP_ONE_EXTRA]\n    extra: true\n`,
      'does not match the policy schema'
    );
  });

  it('holds an environment grant to every rule of a base grant', () => {
    const grant = (body: string) => `${allEnvironments}environmentGrants:\n  development:\n${body}`;
    expectEnvironmentThrow(
      grant(`    scopes: ['gateway:admin']\n`),
      'development: scope gateway:admin is not in STS_SCOPE_REGISTRY'
    );
    expectEnvironmentThrow(
      grant(`    scopes: ['gateway:models.read']\n`),
      'development: scopes contains a duplicate'
    );
    expectEnvironmentThrow(
      grant(`    secrets: [APP_ONE_SECRET]\n`),
      'development: secrets contains a duplicate'
    );
    expectEnvironmentThrow(
      grant(`    secrets: [APP_ONE_EXTRA_STAGING]\n`),
      'development: secret APP_ONE_EXTRA_STAGING carries an environment suffix'
    );
    expectEnvironmentThrow(
      grant(`    secrets: [CLOUDFLARE_MINTING_TOKEN]\n`),
      'development: secret CLOUDFLARE_MINTING_TOKEN is a minting credential'
    );
  });

  it('refuses the reserved denied probe and its audience inside an environment grant, whatever the registry says', () => {
    // The registry lists the probe, so only its reservation can refuse it.
    const registry = {
      ...REGISTRY,
      canary: { scopes: ['canary:denied-probe', 'canary:other'] },
    };
    const grant = (body: string) => () =>
      loadPolicies(
        { 'app-one.yaml': `${allEnvironments}environmentGrants:\n  development:\n${body}` },
        { scopeRegistry: registry }
      );
    expect(grant(`    scopes: ['canary:denied-probe']\n`)).toThrow(
      'development: scope canary:denied-probe is reserved and no policy may grant it'
    );
    expect(grant(`    scopes: ['canary:other']\n`)).toThrow(
      'development: audience canary is reserved and no policy may grant it'
    );
    // The shipped registry lists the probe too, and the shipped web policy grants it nowhere.
    expect(() =>
      loadPolicies({
        'app-one.yaml': `${allEnvironments.replace(
          "scopes: ['gateway:models.read']\n",
          ''
        )}environmentGrants:\n  development:\n    scopes: ['canary:denied-probe']\n`,
      })
    ).toThrow('development: scope canary:denied-probe is reserved and no policy may grant it');
    for (const environment of STS_ENVIRONMENTS) {
      expect(policyIndex.get(environment, 'web')?.audiences ?? []).not.toContain('canary');
    }
  });

  it('stores the grants of its own environment merged into the lists a rollback reads', () => {
    const index = load(`${allEnvironments}${developmentGrants}`);
    const [entry] = index.snapshot('development');
    expect(entry).toEqual({
      workload: 'app-one',
      environments: ['development', 'production'],
      identity: 'worker-binding',
      secrets: ['APP_ONE_EXTRA', 'APP_ONE_SECRET'],
      audiences: ['gateway', 'o11y'],
      scopes: ['gateway:models.read', 'gateway:usage.write', 'o11y:alerts.read'],
    });
    // The strict snapshot reader of the version before environment grants parses every entry.
    expect(
      PolicySnapshotSchema.safeParse(JSON.parse(JSON.stringify(index.snapshot('development'))))
        .success
    ).toBe(true);
  });

  it('gives production its shipped grants, with no UTS subject or rotation key', () => {
    const shared = {
      workload: 'web',
      environments: ['production'],
      identity: {
        kind: 'vercel-oidc',
        teamSlug: 'kilocode',
        teamId: 'team_ItxRShuUkJaEd9GmXMEEgunb',
        projectId: 'prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR',
        projectName: 'kilocode-app',
        environments: ['production'],
      },
      environmentGrants: {},
    };
    expect(policyIndex.get('development', 'web')).toBeNull();
    const production = policyIndex.get('production', 'web');
    if (production === null) throw new Error('expected the production Web policy');
    const { audiences, scopes, secrets, dynamic, aliases, ...productionIdentity } = production;
    expect(productionIdentity).toEqual(shared);
    expect(aliases).toEqual({
      CALLBACK_TOKEN_SECRET: 'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
      IMPACT_ADVOCATE_ACCOUNT_SID: 'IMPACT_ACCOUNT_SID',
      IMPACT_ADVOCATE_AUTH_TOKEN: 'IMPACT_AUTH_TOKEN',
    });
    // Preserve the ordered production grants, the read-only installation-token grant included.
    expect(JSON.stringify([audiences, scopes, secrets, dynamic])).toBe(
      JSON.stringify([
        WEB_PRODUCTION_AUDIENCES,
        WEB_PRODUCTION_SCOPES,
        WEB_PRODUCTION_SECRETS,
        WEB_PRODUCTION_DYNAMIC,
      ])
    );
  });
});

describe('the UTS grant liveness grant of the shipped policies', () => {
  it.each(STS_ENVIRONMENTS)(
    'grants it to notifications and web, in production only (%s)',
    environment => {
      expect(STS_UTS_GRANTS_LIVE_READ).toEqual({ audience: 'uts', scope: 'uts:grants.live.read' });
      expect(STS_SCOPE_REGISTRY.uts.scopes).toContain(STS_UTS_GRANTS_LIVE_READ.scope);
      const holders = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(STS_UTS_GRANTS_LIVE_READ.scope))
        .map(policy => policy.workload)
        .sort();
      expect(holders).toEqual(environment === 'production' ? ['notifications', 'web'] : []);
    }
  );

  it('adds no other uts scope to notifications', () => {
    const production = policyIndex.get('production', 'notifications');
    expect(production?.scopes.filter(scope => scope.startsWith('uts:'))).toEqual([
      STS_UTS_GRANTS_LIVE_READ.scope,
    ]);
  });
});

describe.each([
  { grant: STS_UTS_WORKFLOW_TOKEN_MINT, productionWorkloads: ['web'] },
  { grant: STS_UTS_WORKFLOW_GRANT_VERIFY, productionWorkloads: [] },
])('shipped $grant.scope policy', ({ grant, productionWorkloads }) => {
  it.each(STS_ENVIRONMENTS)(
    'grants only the intended production workloads access (%s)',
    environment => {
      expect(STS_SCOPE_REGISTRY.uts.scopes).toContain(grant.scope);
      const holders = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(grant.scope))
        .map(policy => policy.workload)
        .sort();
      expect(holders).toEqual(environment === 'production' ? productionWorkloads : []);
    }
  );
});

it('pairs the web workflow-token mint grant with the UTS audience', () => {
  expect(policyIndex.get('production', 'web')?.audiences).toContain('uts');
});

describe('the git-forge migration grant of the shipped policies', () => {
  const SCOPE = STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE.scope;

  it.each(STS_ENVIRONMENTS)('grants it to web alone in production (%s)', environment => {
    expect(STS_SCOPE_REGISTRY.uts.scopes).toContain(SCOPE);
    const holders = policyIndex
      .forEnvironment(environment)
      .filter(policy => policy.scopes.includes(SCOPE))
      .map(policy => policy.workload)
      .sort();
    expect(holders).toEqual(environment === 'production' ? ['web'] : []);
  });
});

describe('the per-script cloudflare deploy map', () => {
  const deploy = (body: string) => `workload: ci-deploy-x
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main]
  events: [workflow_run, schedule, workflow_dispatch]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups: [workersScriptsWrite, workersRoutesWrite, zoneRead]
    zones: [kiloapps.io]
${body}    maxActive: 2
    maxPerHour: 12
`;
  const webTag = 'a'.repeat(32);
  const workerTag = 'b'.repeat(32);
  const routesBody = "    intendedRoutes:\n      - 'ai-attribution.kiloapps.io/*'\n";
  const explicit = `    intendedScripts: [web, worker]
    scriptTags:
      web: '${webTag}'
      worker: '${workerTag}'
    permissionGroupsByScript:
      web: [workersScriptsWrite]
      worker: [workersScriptsWrite, workersRoutesWrite, zoneRead]
    zonesByScript:
      worker: [kiloapps.io]
${routesBody}    intendedRoutesByScript:
      worker: ['ai-attribution.kiloapps.io/*']
`;
  const consolidated = `    intendedScripts: [web, worker]
    scripts:
      web:
        tag: '${webTag}'
        permissionGroups: [workersScriptsWrite]
      worker:
        tag: '${workerTag}'
        permissionGroups: [workersScriptsWrite, workersRoutesWrite, zoneRead]
        zones: [kiloapps.io]
        routes: ['ai-attribution.kiloapps.io/*']
${routesBody}`;

  it('expands each script into the explicit grant maps with the same compiled records and hash', async () => {
    expect(parsePolicySources({ 'ci-deploy-x.yaml': deploy(consolidated) })).toEqual(
      parsePolicySources({ 'ci-deploy-x.yaml': deploy(explicit) })
    );
    const consolidatedIndex = loadPolicies({ 'ci-deploy-x.yaml': deploy(consolidated) });
    const explicitIndex = loadPolicies({ 'ci-deploy-x.yaml': deploy(explicit) });
    expect(consolidatedIndex.snapshot('production')[0]?.dynamic).toEqual(
      explicitIndex.snapshot('production')[0]?.dynamic
    );
    expect(await consolidatedIndex.hash('production')).toBe(await explicitIndex.hash('production'));
  });

  it('refuses a script entry without a tag or a non-empty permissionGroups array', () => {
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    intendedScripts: [web]
    scripts:
      web:
        tag: '${webTag}'
`),
      })
    ).toThrow(/must declare a non-empty permissionGroups array/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    intendedScripts: [web]
    scripts:
      web:
        tag: '${webTag}'
        permissionGroups: []
`),
      })
    ).toThrow(/must declare a non-empty permissionGroups array/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    intendedScripts: [web]
    scripts:
      web:
        permissionGroups: [workersScriptsWrite]
`),
      })
    ).toThrow(/must declare a non-empty tag/);
  });

  it('refuses mixing the scripts map with the parallel maps or scriptTagsFrom', () => {
    const parallel = {
      scriptTags: ` { web: '${webTag}' }`,
      permissionGroupsByScript: ' { web: [workersScriptsWrite] }',
      zonesByScript: ' { web: [kiloapps.io] }',
      intendedRoutesByScript: " { web: ['ai-attribution.kiloapps.io/*'] }",
      scriptTagsFrom: ' web',
    };
    for (const [key, value] of Object.entries(parallel)) {
      expect(() =>
        loadPolicies({
          'ci-deploy-x.yaml': deploy(`    intendedScripts: [web]
    ${key}:${value}
    scripts:
      web:
        tag: '${webTag}'
        permissionGroups: [workersScriptsWrite]
`),
        })
      ).toThrow(new RegExp(`cannot be combined with ${key}`));
    }
  });

  it('refuses unknown keys inside a script entry', () => {
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    intendedScripts: [web]
    scripts:
      web:
        tag: '${webTag}'
        permissionGroups: [workersScriptsWrite]
        extra: true
`),
      })
    ).toThrow(/unknown key extra/);
  });

  it('refuses malformed, empty, and non-object script maps', () => {
    expect(() => loadPolicies({ 'ci-deploy-x.yaml': deploy('    scripts: []\n') })).toThrow(
      /scripts must be a mapping of script names/
    );
    expect(() => loadPolicies({ 'ci-deploy-x.yaml': deploy('    scripts: {}\n') })).toThrow(
      /scripts must declare at least one script/
    );
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    scripts:
      web: []
`),
      })
    ).toThrow(/scripts entry web must be an object/);
  });

  it('refuses empty zones and routes arrays', () => {
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    scripts:
      web:
        tag: '${webTag}'
        permissionGroups: [workersScriptsWrite]
        zones: []
`),
      })
    ).toThrow(/zones must be a non-empty array/);
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    scripts:
      web:
        tag: '${webTag}'
        permissionGroups: [workersScriptsWrite]
        routes: []
`),
      })
    ).toThrow(/routes must be a non-empty array/);
  });

  it('requires zones when a script declares a zone-scoped permission group', () => {
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deploy(`    intendedScripts: [web]
    scripts:
      web:
        tag: '${webTag}'
        permissionGroups: [workersScriptsWrite, zoneRead]
`),
      })
    ).toThrow(/must declare zones because its permissionGroups include zone-scoped groups/);
  });

  it('reports semantic expansion errors with the policy file and without calling them YAML', () => {
    expect(() =>
      parsePolicySources({
        'ci-deploy-x.yaml': deploy(`    scripts:
      web: []
`),
      })
    ).toThrow(/^ci-deploy-x\.yaml: cloudflare-deploy scripts entry web must be an object/);
  });
});
