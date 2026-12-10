import {
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
  STS_ENVIRONMENTS,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_RESERVED_SCOPES,
  STS_SCOPE_REGISTRY,
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_SANDBOX_PAT_LOOKUP,
  STS_UTS_GRANTS_LIVE_READ,
  STS_UTS_RECOVERY_CLEAR,
  STS_UTS_SIGNUP_JA4_WRITE,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
} from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { policyChangedEvent } from '../../src/audit/events';
import { resolveWorkloadSecrets } from '../../src/bundle/resolve';
import { loadPolicies } from '../../src/policy/load';
import { policyIndex } from '../../src/policy';
import { PolicySnapshotSchema, bundleFolder, vercelStsEnvironments } from '../../src/policy/schema';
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

const WEB_STAGING_AUDIENCES = ['usage-ingest', 'o11y', 'uts-feed', 'uts'];
const WEB_STAGING_UTS_SCOPES = [
  'uts:accounts.import',
  'uts:accounts.read',
  'uts:browser-sessions.end',
  'uts:authority.sync',
  'uts:subjects.revoke',
  'uts:device-sessions.end',
  'uts:api-credentials.revoke',
  STS_UTS_SIGNUP_JA4_WRITE.scope,
];
const WEB_STAGING_SCOPES = [
  ...WEB_BASE_SCOPES,
  'uts-feed:revocation.read',
  ...WEB_STAGING_UTS_SCOPES,
];

/** The shipped ai-gateway policy's grants in every environment. */
const GATEWAY_BASE_SCOPES = [
  'usage-ingest:usage.publish',
  'o11y:api-metrics.write',
  'ai-gateway-secure-proxy:request.forward',
];

const GATEWAY_STAGING_SCOPES = [
  ...GATEWAY_BASE_SCOPES,
  'web:usage.region-handoff.record',
  'web:bot-link.validate',
  'uts-feed:revocation.read',
  'uts:pats.lookup',
  'uts:bot-keys.lookup',
];
const GATEWAY_STAGING_AUDIENCES = [
  'usage-ingest',
  'o11y',
  'ai-gateway-secure-proxy',
  'web',
  'uts-feed',
  'uts',
];

/**
 * The four database URLs of decision D67: the primary of packages/db/src/database-url.ts, then
 * the read replicas of packages/web-shared/src/lib/read-replicas.ts. Production grants them to
 * web and ai-gateway; web also grants them in staging, where both read environment values.
 */
const DATABASE_URL_SECRETS = [
  'POSTGRES_URL',
  'POSTGRES_REPLICA_US_URL',
  'POSTGRES_REPLICA_EU_URL',
  'POSTGRES_REPLICA_EU_URL_2',
];

/** The shared-key and database secrets the web policy grants in staging and production. */
const APP_SECRETS = ['INTERNAL_API_SECRET', ...DATABASE_URL_SECRETS];
const WEB_CUSTOM_STAGING_SECRETS = [
  ...APP_SECRETS,
  'UTS_KILO_WEB_CLIENT_KEY',
  'UTS_BROWSER_COHORT_KEY',
  'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY',
  'GITLAB_PROJECT_WEBHOOK_PREVIOUS_SIGNING_KEY',
];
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
/** Staging STS serves the union of its Vercel targets; only the custom target grants the cohort key. */
const WEB_STAGING_SECRETS = WEB_CUSTOM_STAGING_SECRETS;
const WEB_PRODUCTION_SECRETS = [
  ...APP_SECRETS,
  'CLOUD_AGENT_DISPATCH_HEALTH_SECRET',
  'CODE_REVIEW_HEALTH_SECRET',
  'UPTIME_PROBE_SECRET',
  'ADMIN_ACTIONS_FEED_SLACK_WEBHOOK_URL',
  'AI_GATEWAY_PROVIDER_API_KEY',
  'ANACONDA_CLIENT_SECRET',
  'APPLE_IAP_PRIVATE_KEY',
  'APPLE_PRIVATE_KEY',
  'ARTIFICIAL_ANALYSIS_API_KEY',
  'BITBUCKET_CLIENT_SECRET',
  'BITBUCKET_CODE_REVIEW_WEBHOOK_SIGNING_KEYS',
  'BYOK_ENCRYPTION_KEY',
  'BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY',
  'CALLBACK_TOKEN_SECRET',
  'CF_ANALYTICS_ENGINE_TOKEN',
  'CHURNKEY_API_SECRET',
  'CLAUDE_FEDERATION_PRIVATE_KEY',
  'CLOUDFLARE_ANALYTICS_API_TOKEN',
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
  'GITHUB_CLIENT_SECRET',
  'GITHUB_LITE_APP_CLIENT_SECRET',
  'GITHUB_LITE_APP_PRIVATE_KEY',
  'GITHUB_LITE_APP_WEBHOOK_SECRET',
  'GITLAB_CLIENT_SECRET',
  'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY',
  'GITLAB_PROJECT_WEBHOOK_PREVIOUS_SIGNING_KEY',
  'GIT_TOKEN_SERVICE_WEB_ASSERTION_KEY',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET',
  'GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY',
  'IMPACT_ADVOCATE_AUTH_TOKEN',
  'IMPACT_AUTH_TOKEN',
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
  'QDRANT_API_KEY',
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
  'SLACK_CREDENTIAL_KEYSET_JSON',
  'SLACK_ENCRYPTION_KEY',
  'SLACK_SIGNING_SECRET',
  'SLACK_USER_FEEDBACK_WEBHOOK_URL',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STYTCH_PROJECT_SECRET',
  'SUPABASE_SERVICE_ROLE_KEY',
  'TURNSTILE_SECRET_KEY',
  'UPSTASH_REDIS_REST_TOKEN',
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
  'notifications:internal.call',
  'auto-routing:admin.read',
  'auto-routing:admin.write',
  'auto-routing-benchmark:admin.read',
  'auto-routing-benchmark:admin.write',
  'auto-routing-benchmark:routing-tables.read',
  'kilo-chat:messages.post-as-user',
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
  'uts:accounts.import',
  'uts:accounts.read',
  'uts:ci-bot-account.provision',
  'uts:token-exchange',
  'uts:work-grant.revoke',
  'uts:grants.live.read',
  'uts:workflow-token.mint',
  'uts:workflow-grant.migrate-git-forge',
  'uts:keys.revoke-kid',
  'uts:recovery.clear',
  'uts:browser-sessions.end',
  'uts:authority.sync',
  'uts:subjects.revoke',
  'uts:device-sessions.end',
  'uts:api-credentials.revoke',
  'uts:discord-stream.issue',
  STS_UTS_SIGNUP_JA4_WRITE.scope,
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
  'MISTRAL_API_KEY',
  'NEXTAUTH_SECRET',
  'AI_GATEWAY_PROVIDER_API_KEY',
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

  it('accepts registered scopes under listed audiences', () => {
    const index = loadPolicies(
      {
        'app-one.yaml': withGrants(
          `audiences: [gateway, o11y]\nscopes: ['gateway:models.read', 'o11y:alerts.read']\n`
        ),
      },
      { scopeRegistry: REGISTRY }
    );
    expect(index.get('production', 'app-one')).toMatchObject({
      audiences: ['gateway', 'o11y'],
      scopes: ['gateway:models.read', 'o11y:alerts.read'],
    });
  });

  it('refuses a scope outside the registry, under an unlisted audience, or an audience without a scope', () => {
    expectGrantThrow(
      `audiences: [gateway]\nscopes: ['gateway:admin']\n`,
      'scope gateway:admin is not in STS_SCOPE_REGISTRY'
    );
    expectGrantThrow(
      `audiences: [o11y]\nscopes: ['o11y:alerts.read', 'gateway:models.read']\n`,
      'which audiences does not list'
    );
    expectGrantThrow(
      `audiences: [gateway, o11y]\nscopes: ['gateway:models.read']\n`,
      'audience o11y has no scope'
    );
  });

  it('refuses any policy that grants the reserved denied probe or its audience, whatever the registry says', () => {
    const probe = `audiences: [canary]\nscopes: ['canary:denied-probe']\n`;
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
          'app-one.yaml': withGrants(
            `audiences: [canary, web]\nscopes: ['canary:other', 'web:sts.canary']\n`
          ),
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

  it('refuses an audience equal to the workload, duplicates, and an unknown dynamic grant', () => {
    expect(() =>
      loadPolicies(
        {
          'o11y.yaml': `
workload: o11y
environments: [production]
identity:
  kind: worker-binding
secrets: []
audiences: [o11y]
scopes: ['o11y:alerts.read']
`,
        },
        { scopeRegistry: REGISTRY }
      )
    ).toThrow('audience o11y is the workload itself');
    expectGrantThrow(
      `audiences: [gateway, gateway]\nscopes: ['gateway:models.read']\n`,
      'audiences contains a duplicate'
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
        'app-one.yaml': withGrants(`audiences: [gateway]\nscopes: ['gateway:models.read']\n`),
      })
    ).toThrow('is not in STS_SCOPE_REGISTRY');
  });

  it('lists added and removed audience and scope grants in the policy.changed event', () => {
    const before = loadPolicies(
      {
        'app-one.yaml': withGrants(`audiences: [gateway]\nscopes: ['gateway:models.read']\n`),
      },
      { scopeRegistry: REGISTRY }
    );
    const after = loadPolicies(
      {
        'app-one.yaml': withGrants(
          `audiences: [o11y, gateway]\nscopes: ['gateway:usage.write', 'o11y:alerts.read']\n`
        ),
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
    const stagingDeploy = deploy('ci-deploy-b', 'deploy-b.yml', 'web-b', tag)
      .replace('environments: [production]', 'environments: [staging]')
      .replace('environment: production', 'environment: staging');
    expect(() =>
      loadPolicies({
        'ci-deploy-a.yaml': deploy('ci-deploy-a', 'deploy-a.yml', 'web-a', tag),
        'ci-deploy-b.yaml': stagingDeploy,
      })
    ).toThrow(/map the same Cloudflare script tag/);
  });

  it('moves the policy hash when a migration lease statement timeout changes', async () => {
    const lease = (timeouts: string) => `workload: ci-prod-operator-x
environments: [staging]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: staging-operator-scripts-x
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
    expect(base.snapshot('staging')[0]?.dynamic).not.toEqual(
      defaultChanged.snapshot('staging')[0]?.dynamic
    );
    expect(base.snapshot('staging')[0]?.dynamic).not.toEqual(
      maxChanged.snapshot('staging')[0]?.dynamic
    );
    expect(await base.hash('staging')).not.toBe(await defaultChanged.hash('staging'));
    expect(await base.hash('staging')).not.toBe(await maxChanged.hash('staging'));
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
    const base = loadPolicies({
      'ci-deploy-x.yaml': deploy('Workers Containers Write'),
    });
    const renamed = loadPolicies({
      'ci-deploy-x.yaml': deploy('Workers Routes Write'),
    });
    expect(base.snapshot('production')[0]?.dynamic).not.toEqual(
      renamed.snapshot('production')[0]?.dynamic
    );
    expect(await base.hash('production')).not.toBe(await renamed.hash('production'));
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
    const source = valid.replace('[production]', '[production, staging]');
    const base = loadPolicies({ 'app-one.yaml': source });
    const approved = loadPolicies({
      'app-one.yaml': `${source}environmentGrants:
  production:
    aliases: { APP_ONE_SECRET: CANONICAL }
`,
    });
    expect(approved.get('production', 'app-one')?.aliases).toEqual({ APP_ONE_SECRET: 'CANONICAL' });
    expect(approved.get('staging', 'app-one')?.aliases).toBeUndefined();
    expect(await approved.hash('production')).not.toBe(await base.hash('production'));
    expect(await approved.workloadHash('production', 'app-one')).not.toBe(
      await base.workloadHash('production', 'app-one')
    );
    expect(await approved.workloadHash('staging', 'app-one')).toBe(
      await base.workloadHash('staging', 'app-one')
    );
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
              environments: '[staging]',
              extra: `audiences: [gateway]\nscopes: ['gateway:models.read']\n`,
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
        ['staging as well', 'environments: [production]', 'environments: [production, staging]'],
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

      it('refuses it with a token grant', () => {
        expect(() =>
          loadPolicies(
            {
              'ci-kilocode-app-key-v2.yaml': `${exact}audiences: [gateway]\nscopes: ['gateway:models.read']\n`,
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
    });

    it('allows identity.legacySubject only for Kilo-Org/kilocode with its ids', () => {
      const kilocode = (repository: string, repositoryId: string, ownerId: string) =>
        github({
          repository,
          workflows: `[${repository}/.github/workflows/publish.yml@refs/heads/main]`,
          identity: '\n  legacySubject: true',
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
            environments: '[staging]',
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
          environments: '[staging]',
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
          'ci-release.yaml': github({ environments: '[staging]', events: '[workflow_run]' }),
        })
      ).not.toThrow();
      expectThrow(
        {
          'ci-release.yaml': github({ environments: '[staging]', events: '[workflow_run, push]' }),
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
            environments: '[staging, production]',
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
            environments: '[staging]',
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

    it('loads a project that maps production, preview and a custom environment', () => {
      const index = loadPolicies({
        'web.yaml': vercel({
          environments: '[production, staging]',
          vercelEnvironments: '[production, preview, { customEnvironmentId: env_S1 }]',
        }),
      });
      expect(index.get('production', 'web')?.identity).toMatchObject({
        kind: 'vercel-oidc',
        teamId: 'team_Acme1',
        projectId: 'prj_Web1',
      });
      expect(index.snapshot('production')[0]?.identity).toBe(
        'vercel-oidc|acme|team_Acme1|prj_Web1|acme-web|custom:env_S1,preview,production'
      );
    });

    it('keeps explicit target grants separate and includes their assignment in the staging hash', async () => {
      const source = vercel({
        environments: '[production, staging]',
        vercelEnvironments: '[production, preview, { customEnvironmentId: env_S1 }]',
      });
      const withGrants = (custom: string, preview: string) =>
        loadPolicies({
          'web.yaml': `${source}environmentGrants:
  custom:env_S1:
    secrets: [${custom}]
  preview:
    secrets: [${preview}]
`,
        });
      const index = withGrants('APP_STAGING_KEY', 'APP_PREVIEW_KEY');
      expect(index.get('staging', 'web', 'custom:env_S1')?.secrets).toEqual(['APP_STAGING_KEY']);
      expect(index.get('staging', 'web', 'preview')?.secrets).toEqual(['APP_PREVIEW_KEY']);
      expect(index.get('staging', 'web', 'custom:env_S2')).toBeNull();
      expect(index.get('production', 'web', 'preview')).toBeNull();
      expect(index.get('production', 'web')?.secrets).toEqual(['APP_ONE_SECRET']);
      const swapped = withGrants('APP_PREVIEW_KEY', 'APP_STAGING_KEY');
      expect(await swapped.hash('staging')).not.toBe(await index.hash('staging'));
      expect(await swapped.hash('production')).toBe(await index.hash('production'));
      expect(await swapped.workloadHash('staging', 'web')).toBe(
        await index.workloadHash('staging', 'web')
      );
      expect(await swapped.workloadHash('staging', 'web', 'preview')).not.toBe(
        await index.workloadHash('staging', 'web', 'preview')
      );
    });

    it('hashes Vercel alias assignments without changing the stored audit snapshot', async () => {
      const source = vercel({
        environments: '[staging]',
        vercelEnvironments: '[preview, { customEnvironmentId: env_S1 }]',
      });
      const withGrant = (target: string) => {
        const grants = ['preview', 'custom:env_S1'].map(name => {
          const aliases = name === target ? '\n    aliases: { APP_ONE_SECRET: CANONICAL }' : '';
          return `  ${name}:\n    secrets: [APP_ONE_SECRET]${aliases}\n`;
        });
        return loadPolicies({ 'web.yaml': `${source}environmentGrants:\n${grants.join('')}` });
      };
      const preview = withGrant('preview');
      const custom = withGrant('custom:env_S1');
      expect(preview.snapshot('staging')).toEqual(custom.snapshot('staging'));
      expect(await preview.hash('staging')).not.toBe(await custom.hash('staging'));
      expect(preview.aliasApprovals('staging')).toEqual([
        'staging:web:preview:APP_ONE_SECRET->CANONICAL',
      ]);
      expect(custom.aliasApprovals('staging')).toEqual([
        'staging:web:custom:env_S1:APP_ONE_SECRET->CANONICAL',
      ]);
    });

    it('rejects conflicting aliases on the same manager row across staging targets', () => {
      expectThrow(
        {
          'web.yaml': `${vercel({
            environments: '[staging]',
            vercelEnvironments: '[preview, { customEnvironmentId: env_S1 }]',
          })}environmentGrants:
  preview:
    secrets: [APP_ONE_SECRET]
    aliases: { APP_ONE_SECRET: CANONICAL }
  custom:env_S1:
    secrets: [APP_ONE_SECRET]
    aliases: { APP_ONE_SECRET: OTHER }
`,
        },
        'Vercel staging targets disagree on alias APP_ONE_SECRET'
      );
    });

    it.each([
      ['staging', '[APP_SECRET]', 'must name an exact deployment target'],
      ['custom:env_Other', '[APP_SECRET]', 'does not name a listed Vercel target'],
      ['preview', '[APP_SECRET]', 'does not name a listed Vercel target'],
      ['custom:env_S1', '[]', 'grants nothing'],
      ['custom:env_S1', '[APP_SECRET, APP_SECRET]', 'secrets contains a duplicate'],
    ])('validates the %s grant against the identity and its own lists', (key, secrets, message) => {
      const source = vercel({
        environments: '[staging, production]',
        vercelEnvironments: '[production, { customEnvironmentId: env_S1 }]',
      });
      expectThrow(
        { 'web.yaml': `${source}environmentGrants:\n  ${key}:\n    secrets: ${secrets}\n` },
        message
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

    it('rejects the Vercel development environment, whose tokens belong to a person', () => {
      for (const vercelEnvironments of ['[development]', '[preview, development]']) {
        expectThrow(
          { 'web.yaml': vercel({ environments: '[staging]', vercelEnvironments }) },
          'does not match the policy schema'
        );
      }
    });

    it('rejects unknown fields, malformed ids and a custom environment named by slug', () => {
      for (const source of [
        vercel({
          environments: '[production]',
          vercelEnvironments: '[production]',
          extra: '\n  vercelEnvironments: [production]',
        }),
        vercel({ environments: '[production]', vercelEnvironments: '[staging]' }),
        vercel({
          environments: '[staging]',
          vercelEnvironments: '[{ customEnvironmentSlug: staging }]',
        }),
        vercel({ environments: '[production]', vercelEnvironments: '[]' }),
      ]) {
        expectThrow({ 'web.yaml': source }, 'does not match the policy schema');
      }
      expectThrow(
        {
          'web.yaml': vercel({ environments: '[production]', vercelEnvironments: '[production]' })
            .replace('team_Acme1', 'acme')
            .replace('prj_Web1', 'web'),
        },
        'does not match the policy schema'
      );
    });

    it('lets only Vercel production read production values', () => {
      expectThrow(
        {
          'web.yaml': vercel({
            environments: '[production]',
            vercelEnvironments: '[production, preview]',
          }),
        },
        'Vercel environment preview may only read staging, which the policy does not grant'
      );
      expectThrow(
        {
          'web.yaml': vercel({
            environments: '[production]',
            vercelEnvironments: '[{ customEnvironmentId: env_S1 }]',
          }),
        },
        'no listed Vercel environment may read production'
      );
    });

    it('maps preview and custom environments to staging only', () => {
      // Both read staging, so production STS refuses each.
      expectThrow(
        {
          'web.yaml': vercel({
            environments: '[production]',
            vercelEnvironments: '[preview]',
          }),
        },
        'Vercel environment preview may only read staging, which the policy does not grant'
      );
      expectThrow(
        {
          'web.yaml': vercel({
            environments: '[production]',
            vercelEnvironments: '[{ customEnvironmentId: env_S1 }]',
          }),
        },
        'Vercel environment custom:env_S1 may only read staging, which the policy does not grant'
      );
      // Both can be listed on staging STS; each still requires its own grant.
      expect(() =>
        loadPolicies({
          'web.yaml': vercel({
            environments: '[staging]',
            vercelEnvironments: '[preview, { customEnvironmentId: env_S1 }]',
          }),
        })
      ).not.toThrow();
      // Production values stay Vercel production's alone.
      expectThrow(
        {
          'web.yaml': vercel({
            environments: '[staging]',
            vercelEnvironments: '[production]',
          }),
        },
        'Vercel environment production may only read production, which the policy does not grant'
      );
    });

    it('rejects a duplicate environment entry', () => {
      expectThrow(
        {
          'web.yaml': vercel({
            environments: '[staging]',
            vercelEnvironments:
              '[{ customEnvironmentId: env_S1 }, { customEnvironmentId: env_S1 }]',
          }),
        },
        'identity.environments contains a duplicate'
      );
    });

    it('binds one workload per Vercel project id', () => {
      expectThrow(
        {
          'web.yaml': vercel({ environments: '[production]', vercelEnvironments: '[production]' }),
          'web-preview.yaml': vercel({
            workload: 'web-preview',
            environments: '[staging]',
            vercelEnvironments: '[preview]',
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
environments: [staging]
identity:
  kind: worker-binding
secrets: [APP_TWO_SECRET]
`,
    });
    expect(index.get('production', 'app-one')).not.toBeNull();
    expect(index.get('production', 'app-two')).toBeNull();
    expect(index.get('production', 'missing')).toBeNull();
    expect(index.forEnvironment('staging').map(policy => policy.workload)).toEqual(['app-two']);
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

  it('loads the shipped policies for the workloads STS serves', () => {
    const o11y = policyIndex.get('production', 'o11y');
    expect(o11y?.identity.kind).toBe('worker-binding');
    const o11ySharedSecrets = [
      'O11Y_SLACK_WEBHOOK_PAGE',
      'O11Y_SLACK_WEBHOOK_TICKET',
      'O11Y_CF_CONTAINERS_API_TOKEN',
    ];
    expect(o11y?.secrets).toEqual([...o11ySharedSecrets, 'CF_ANALYTICS_ENGINE_TOKEN']);
    const auditRelay = policyIndex.get('production', 'audit-relay');
    expect([...(auditRelay?.secrets ?? [])].sort()).toEqual([
      'AUDIT_RELAY_AXIOM_TOKEN',
      'INFISICAL_EU_AUDIT_READ_TOKEN',
      'O11Y_SLACK_WEBHOOK_PAGE',
    ]);
    expect(policyIndex.get('staging', 'o11y')?.secrets).toEqual([
      ...o11ySharedSecrets,
      'O11Y_CF_AE_API_TOKEN',
    ]);
    expect(policyIndex.get('staging', 'audit-relay')?.secrets).toEqual([
      'AUDIT_RELAY_AXIOM_TOKEN',
      'INFISICAL_EU_AUDIT_READ_TOKEN',
      'AUDIT_RELAY_SLACK_WEBHOOK_PAGE',
    ]);
    expect(policyIndex.has('audit-relay')).toBe(true);
    // The two runtime reads of services/webhook-agent-ingest/src/secrets.ts, production only.
    expect(policyIndex.get('production', 'cloudflare-webhook-agent-ingest')?.secrets).toEqual([
      'CALLBACK_TOKEN_SECRET',
      'NEXTAUTH_SECRET',
    ]);
    for (const environment of ['staging'] as const) {
      expect(policyIndex.get(environment, 'cloudflare-webhook-agent-ingest')).toBeNull();
    }
    expect(policyIndex.get('production', 'not-a-workload')).toBeNull();
  });

  it('keeps the gateway production and custom staging grants separate', () => {
    const gateway = policyIndex.get('production', 'ai-gateway');
    expect(gateway?.identity).toEqual({
      kind: 'vercel-oidc',
      teamSlug: 'kilocode',
      teamId: 'team_ItxRShuUkJaEd9GmXMEEgunb',
      projectId: 'prj_cFtsRYRBCm4qa8D35LC2j183FohC',
      projectName: 'kilocode-ai-gateway',
      environments: [
        'production',
        'preview',
        { customEnvironmentId: 'env_t9p3Xr8paMqpucgHbz0gg1Xrd4PV' },
      ],
    });
    expect(policyIndex.get('staging', 'ai-gateway')).toMatchObject({
      environments: ['staging', 'production'],
      audiences: GATEWAY_STAGING_AUDIENCES,
      scopes: GATEWAY_STAGING_SCOPES,
      secrets: [],
      dynamic: [],
      environmentGrants: {},
    });
    expect(policyIndex.get('production', 'ai-gateway')).toMatchObject({
      environments: ['staging', 'production'],
      audiences: GATEWAY_PRODUCTION_AUDIENCES,
      scopes: GATEWAY_PRODUCTION_SCOPES,
      secrets: GATEWAY_PRODUCTION_SECRETS,
      dynamic: [],
      environmentGrants: {},
    });
  });

  it.each([
    ['staging', ['ai-gateway', 'web']],
    ['production', ['ai-gateway', 'web']],
  ] as const)(
    'grants the UTS feed read to exactly the expected workloads in %s',
    (environment, expected) => {
      const policies = policyIndex.forEnvironment(environment);
      const audiences = policies.filter(policy => policy.audiences.includes('uts-feed'));
      const scopes = policies.filter(policy => policy.scopes.includes('uts-feed:revocation.read'));
      expect(audiences.map(policy => policy.workload).sort()).toEqual(expected);
      expect(scopes.map(policy => policy.workload).sort()).toEqual(expected);
    }
  );

  it.each(['staging', 'production'] as const)(
    'grants PAT lookup only to Gateway in %s',
    environment => {
      const granted = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(STS_UTS_PAT_LOOKUP.scope));
      expect(granted.map(policy => policy.workload)).toEqual(['ai-gateway']);
      expect(granted[0]?.audiences).toContain(STS_UTS_PAT_LOOKUP.audience);
    }
  );

  it.each(['staging', 'production'] as const)(
    'grants org bot key lookup only to Gateway in %s',
    environment => {
      const granted = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(STS_UTS_BOT_KEY_LOOKUP.scope));
      expect(granted.map(policy => policy.workload)).toEqual(['ai-gateway']);
      expect(granted[0]?.audiences).toContain(STS_UTS_BOT_KEY_LOOKUP.audience);
    }
  );

  it.each(['staging', 'production'] as const)(
    'grants the sandbox PAT lookup only to Cloud Agent in production, never to Gateway, in %s',
    environment => {
      const granted = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(STS_UTS_SANDBOX_PAT_LOOKUP.scope));
      expect(granted.map(policy => policy.workload)).toEqual(
        environment === 'production' ? ['cloud-agent-next'] : []
      );
      expect(
        granted.every(policy => policy.audiences.includes(STS_UTS_SANDBOX_PAT_LOOKUP.audience))
      ).toBe(true);
      // Neither lookup may ride the other workload's grant.
      for (const scope of [STS_UTS_PAT_LOOKUP.scope, STS_UTS_BOT_KEY_LOOKUP.scope]) {
        expect(
          policyIndex
            .forEnvironment(environment)
            .filter(policy => policy.scopes.includes(scope))
            .map(policy => policy.workload)
        ).toEqual(['ai-gateway']);
      }
    }
  );
});

describe('dual-accept grants of the shipped policies', () => {
  /** Each dual-accept scope and the one set of workloads its receiver admits (default deny). */
  const CALLERS: Readonly<Record<string, readonly string[]>> = {
    'web:usage.record': ['usage-ingest'],
    'usage-ingest:usage.publish': ['ai-gateway', 'web'],
    'o11y:api-metrics.write': ['ai-gateway', 'web'],
    'o11y:alerting.read': ['web'],
    'o11y:alerting.write': ['web'],
    'ai-gateway-secure-proxy:request.forward': ['ai-gateway'],
  };

  it.each(STS_ENVIRONMENTS)(
    'grants each scope to exactly its callers and to no other policy in %s',
    environment => {
      const policies = policyIndex.forEnvironment(environment);
      for (const [scope, callers] of Object.entries(CALLERS)) {
        expect(
          policies
            .filter(policy => policy.scopes.includes(scope))
            .map(policy => policy.workload)
            .sort()
        ).toEqual(callers);
      }
    }
  );

  it.each(['staging', 'production'] as const)(
    'grants the callers only their shipped scopes and audiences in %s',
    environment => {
      const production = environment === 'production';
      expect(policyIndex.get(environment, 'usage-ingest')).toMatchObject({
        audiences: ['web'],
        scopes: ['web:sts.canary', 'web:usage.record'],
        secrets: [],
      });
      expect(policyIndex.get(environment, 'web')).toMatchObject({
        audiences: production ? WEB_PRODUCTION_AUDIENCES : WEB_STAGING_AUDIENCES,
        scopes: production ? WEB_PRODUCTION_SCOPES : WEB_STAGING_SCOPES,
        secrets: production ? WEB_PRODUCTION_SECRETS : WEB_STAGING_SECRETS,
      });
      expect(policyIndex.get(environment, 'ai-gateway')).toMatchObject({
        audiences: production ? GATEWAY_PRODUCTION_AUDIENCES : GATEWAY_STAGING_AUDIENCES,
        scopes: production ? GATEWAY_PRODUCTION_SCOPES : GATEWAY_STAGING_SCOPES,
        secrets: production ? GATEWAY_PRODUCTION_SECRETS : [],
      });
    }
  );

  it('grants exactly the production Web secrets the reader enrolls', () => {
    const granted = policyIndex.get('production', 'web')?.secrets ?? [];
    expect([...granted].sort()).toEqual([...WEB_PRODUCTION_SECRET_NAMES].sort());
  });

  it('grants exactly the production Gateway secrets the reader enrolls', () => {
    const granted = policyIndex.get('production', 'ai-gateway')?.secrets ?? [];
    expect([...granted].sort()).toEqual(
      [...GATEWAY_PRODUCTION_SECRET_NAMES, ...GATEWAY_OPTIONAL_SECRET_NAMES].sort()
    );
  });

  it('grants the cohort key in production and only the staging custom target', () => {
    expect(policyIndex.get('production', 'web')?.secrets).toContain('UTS_BROWSER_COHORT_KEY');
    expect(policyIndex.get('production', 'web')?.secrets).toContain('UTS_KILO_WEB_CLIENT_KEY');
    expect(
      policyIndex.get('staging', 'web', 'custom:env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b')?.secrets
    ).toEqual(WEB_CUSTOM_STAGING_SECRETS);
    // The staging policy is its targets' union; the preview target grants nothing.
    expect(policyIndex.get('staging', 'web')?.secrets).toEqual(WEB_STAGING_SECRETS);
    expect(policyIndex.get('staging', 'web', 'preview')).toBeNull();
  });

  it.each(
    STS_ENVIRONMENTS.flatMap(environment =>
      (['UTS_BROWSER_COHORT_KEY', 'UTS_KILO_WEB_CLIENT_KEY'] as const).map(
        key => [key, environment] as const
      )
    )
  )('grants %s to Web alone in %s', (key, environment) => {
    const holders = policyIndex
      .forEnvironment(environment)
      .filter(policy => policy.secrets.includes(key))
      .map(policy => policy.workload);
    expect(holders).toEqual(['web']);
  });
});

describe('database URL grants of the shipped policies (decision D67)', () => {
  it('grants the four database URLs to web alone in staging', () => {
    expect(
      policyIndex.get('staging', 'web')?.secrets.filter(name => name.startsWith('POSTGRES_'))
    ).toEqual(DATABASE_URL_SECRETS);
    // The gateway enrolls bundle names only on its confirmed production target.
    expect(policyIndex.get('staging', 'ai-gateway')?.secrets).toEqual([]);
    expect(
      policyIndex
        .forEnvironment('staging')
        .filter(policy => policy.secrets.some(name => DATABASE_URL_SECRETS.includes(name)))
        .map(policy => policy.workload)
    ).toEqual(['web']);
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
    'uts:sandbox-pats.lookup',
    'uts:preview-session.issue',
    'uts:preview-session.verify',
  ],
};

describe('phase 2 C1 grants of the shipped policies', () => {
  /**
   * Each phase 2 C1 scope and its exact senders, as documented in scopes.ts.
   */
  const SENDERS: Readonly<Record<string, readonly string[]>> = {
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
    'security-auto-analysis:analysis.callback': ['cloud-agent-next'],
    'security-auto-analysis:remediation.callback': ['cloud-agent-next'],
    'session-sync:hosted-lifecycle.write': ['cloud-agent-next', 'session-ingest'],
    'session-sync:summaries.read': ['cloud-agent-next', 'session-ingest', 'web'],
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
    'security-sync:manual-sync.enqueue': ['web'],
    'security-sync:dismiss-finding.enqueue': ['web'],
    'security-auto-analysis:internal.call': ['web'],
    'model-eval-ingest:internal.call': ['web'],
    'webhook-agent-ingest:internal.call': ['web'],
    'session-sync:internal.call': ['web'],
    'notifications:internal.call': ['web'],
    'notifications:low-balance.dispatch': ['ai-gateway'],
    'kilo-chat:messages.post-as-user': ['web'],
    'auto-routing:admin.read': ['web'],
    'auto-routing:admin.write': ['web'],
    'auto-routing:decide': ['ai-gateway'],
    'auto-routing-benchmark:admin.read': ['web'],
    'auto-routing-benchmark:admin.write': ['web'],
    'auto-routing-benchmark:routing-tables.read': ['ai-gateway', 'auto-routing', 'web'],
    'auto-routing-benchmark:case-inference': ['ai-gateway'],
    'auto-routing-benchmark:client-eval.execute': ['auto-routing'],
    'ai-gateway:auto-routing.denied-models.read': ['auto-routing'],
    'ai-gateway:benchmark-case.inference': ['auto-routing-benchmark'],
    'web:bot-token.watch.mint': ['bouncer-watch'],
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
    [STS_UTS_PAT_LOOKUP.scope]: 'UTS Gateway PAT lookup',
    [STS_UTS_BOT_KEY_LOOKUP.scope]: 'UTS Gateway org bot key lookup',
    [STS_UTS_SANDBOX_PAT_LOOKUP.scope]: 'UTS sandbox PAT lookup',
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
    'web:uts-sso.resolve': 'UTS live organization SSO authority',
    'web:uts-orgs.list': 'UTS live organization picker',
    'uts:bot-token.mint': 'UTS',
    'uts:ci-bot-account.provision': 'UTS',
    'uts:accounts.import': 'UTS',
    'uts:accounts.read': 'UTS',
    'uts:grants.live.read': 'UTS',
    'uts:workflow-token.mint': 'UTS',
    'uts:workflow-grant.migrate-git-forge': 'UTS',
    'uts:keys.revoke-kid': 'UTS',
    'uts:recovery.clear': 'UTS credential-recovery clear',
    [STS_UTS_SIGNUP_JA4_WRITE.scope]: 'UTS Web sign-up JA4 registration',
    'uts:sandbox-grant.issue': 'UTS sandbox grant; no shipped grant',
    'uts:sandbox-token.mint': 'UTS sandbox broker mint; no shipped grant',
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
    'web:pages-auth.exchange': 'U1 Pages sign-in exchange',
    'web:pages-auth.organization-members.read': 'U1 Pages member search',
    [STS_GITHUB_APP_RELAY_STS_MINT.scope]:
      'STS internal relay mint; never granted to external policies',
    'audit-relay:credential-issuance.publish': 'C4 receipt ingress; no mint grant until enrollment',
    [STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope]:
      'internal-read-proxy token management; granted to web in production only',
    [STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE.scope]:
      'internal-read-proxy demotion revocation; granted to web in production only',
  };
  /** Registered scopes that no shipped policy grants, with the reason for each omission. */
  const UNGRANTED: Readonly<Record<string, string>> = {
    'web:bot-token.benchmark.mint': 'retired Web bot-mint bridge; no shipped grant',
    'cloud-agent-next:org-pending-interactions.forward': 'dormant organization read receiver',
    'uts:selected-organization-grants.current': 'dormant organization grant lookup',
    'github-egress-git:cloud-agent-next':
      'no cloud-agent-next caller; sandbox traffic keeps its provider route',
    [STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ.scope]:
      'reverse eligibility callback; granted to internal-read-proxy in PR 2',
  };

  it('grants Security Sync the Web dispatch audience and the two egress audiences', () => {
    const policy = policyIndex.get('production', 'cloudflare-security-sync');
    expect(policy?.audiences).toEqual(['web', 'github-egress-rest', 'github-egress-git']);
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

  it.each(Object.keys(UNGRANTED))('grants the ungranted C1 scope %s to no policy', scope => {
    for (const environment of STS_ENVIRONMENTS) {
      expect(
        policyIndex.forEnvironment(environment).filter(policy => policy.scopes.includes(scope))
      ).toEqual([]);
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

  it.each(['staging'] as const)(
    'grants only the C1 scopes with a sender and receiver in %s',
    environment => {
      for (const policy of policyIndex.forEnvironment(environment)) {
        expect(policy.scopes.filter(scope => Object.hasOwn(SENDERS, scope))).toEqual(
          environment === 'staging' && policy.workload === 'ai-gateway'
            ? ['web:usage.region-handoff.record']
            : []
        );
      }
    }
  );

  it.each(ACTIVATED)('serves %s as a production-only worker binding', workload => {
    expect(policyIndex.registered()).not.toContain(workload);
    expect(policyIndex.get('production', workload)).toMatchObject({
      environments: ['production'],
      identity: { kind: 'worker-binding' },
    });
    expect(policyIndex.get('staging', workload)).toBeNull();
  });

  it('grants each activated Worker only its own C1 and Cloud Agent runtime scopes', () => {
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
          'uts:discord-stream.redeem'
        );
      }
      expect(policyIndex.get('production', workload)?.scopes).toEqual(own);
    }
  });
});

describe('MCP catalog token mint grants of the shipped policies', () => {
  it.each(STS_ENVIRONMENTS)('grants the CI scope only to the catalog jobs in %s', environment => {
    expect(
      policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes('web:mcp-catalog-token.mint'))
        .map(policy => policy.workload)
        .sort()
    ).toEqual(
      environment === 'production'
        ? ['ci-cloud-catalog-merge', 'ci-kilo-app-changelog-history', 'ci-kilo-app-release-notes']
        : []
    );
  });
});

describe('Bouncer Watch credentials', () => {
  it('grants only the Watch Worker its production bot mint scopes and replica URL, with no alias or dynamic grant', () => {
    const mintScopes = ['uts:bot-token.mint', 'web:bot-token.watch.mint'];
    const production = policyIndex.get('production', 'bouncer-watch');
    expect(production).toMatchObject({
      audiences: ['uts', 'web'],
      scopes: mintScopes,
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
    expect(policyIndex.get('staging', 'bouncer-watch')).toBeNull();
    const productionHolders: Readonly<Record<string, readonly string[]>> = {
      'uts:bot-token.mint': [
        'auto-routing-benchmark',
        'bouncer-watch',
        'ci-handbook-kilo-review',
        'ci-handbook-weekly-digest',
        'ci-kilo-bench-deepswe',
        'ci-kilo-bench-eval',
        'ci-kilo-bench-frontier',
        'ci-kilo-bench-smoke',
        'ci-kilocode-docs-sync',
        'ci-kilocode-landing-review-bot',
        'ci-kilocode-publish-version',
        'ci-kilocode-v2-port-tracker',
        'kwf-bot-token-refresh',
      ],
      'web:bot-token.watch.mint': ['bouncer-watch'],
    };
    for (const environment of STS_ENVIRONMENTS) {
      for (const scope of mintScopes) {
        const holders = policyIndex
          .forEnvironment(environment)
          .filter(policy => policy.scopes.includes(scope))
          .map(policy => policy.workload);
        expect(holders.sort()).toEqual(
          environment === 'production' ? productionHolders[scope] : []
        );
      }
    }
  });
});

describe('the shipped kilo-mcp policy', () => {
  it('grants exactly the broker exchange in production: no secret, no dynamic grant, no staging', () => {
    expect(policyIndex.get('production', 'kilo-mcp')).toEqual({
      workload: 'kilo-mcp',
      environments: ['production'],
      identity: { kind: 'worker-binding' },
      secrets: [],
      audiences: ['uts'],
      scopes: ['uts:token-exchange'],
      dynamic: [],
      environmentGrants: {},
    });
    expect(policyIndex.get('staging', 'kilo-mcp')).toBeNull();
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
  const WEB_UTS_SCOPES = [
    ...WEB_STAGING_UTS_SCOPES,
    CI_BOT_PROVISION_SCOPE,
    'uts:workflow-grant.migrate-git-forge',
  ];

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
      'uts:workflow-token.mint',
      'uts:workflow-grant.migrate-git-forge',
      'uts:keys.revoke-kid',
      STS_UTS_RECOVERY_CLEAR.scope,
      'uts:browser-sessions.end',
      'uts:authority.sync',
      'uts:subjects.revoke',
      'uts:device-sessions.end',
      'uts:api-credentials.revoke',
      'uts:discord-stream.issue',
      STS_UTS_SIGNUP_JA4_WRITE.scope,
    ]);
  });

  it.each(STS_ENVIRONMENTS)('grants them to web alone in %s', environment => {
    const holders = policyIndex
      .forEnvironment(environment)
      .filter(policy => WEB_UTS_SCOPES.some(scope => policy.scopes.includes(scope)))
      .map(policy => policy.workload);
    expect(holders).toEqual(['web']);
  });

  it.each(STS_ENVIRONMENTS)('registers but does not grant sandbox authority in %s', environment => {
    const sandbox = ['uts:sandbox-grant.issue', 'uts:sandbox-token.mint'];
    expect(STS_SCOPE_REGISTRY.uts.scopes).toEqual(expect.arrayContaining(sandbox));
    expect(
      policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.some(scope => sandbox.includes(scope)))
    ).toEqual([]);
  });

  it.each([
    'uts:runtime-handle.issue',
    'uts:runtime-handle.verify',
    'uts:preview-session.issue',
    'uts:preview-session.verify',
    'uts:sandbox-pats.lookup',
  ])('binds %s only to Cloud Agent in production', scope => {
    for (const environment of STS_ENVIRONMENTS) {
      const callers = policyIndex
        .forEnvironment(environment)
        .filter(policy => policy.scopes.includes(scope))
        .map(policy => policy.workload);
      expect(callers).toEqual(environment === 'production' ? ['cloud-agent-next'] : []);
    }
  });

  it('grants only the declared UTS scopes in custom staging', () => {
    const staging = policyIndex.get('staging', 'web', 'custom:env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b');
    expect(staging?.audiences).toContain('uts');
    expect(staging?.scopes.filter(scope => scope.startsWith('uts:'))).toEqual(
      WEB_STAGING_UTS_SCOPES
    );
    expect(policyIndex.get('staging', 'web', 'preview')).toBeNull();
  });

  it('grants Web sign-up JA4 only in custom staging and production, not in previews', () => {
    const { audience, scope } = STS_UTS_SIGNUP_JA4_WRITE;
    expect(STS_SCOPE_REGISTRY[audience].scopes).toContain(scope);
    expect(
      policyIndex.get('staging', 'web', 'custom:env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b')?.scopes
    ).toContain(scope);
    expect(policyIndex.get('production', 'web')?.scopes).toContain(scope);
    expect(policyIndex.get('staging', 'web', 'preview')?.scopes ?? []).not.toContain(scope);
    expect(policyIndex.get('production', 'web', 'preview')?.scopes ?? []).not.toContain(scope);
  });

  it('grants internal-read-proxy scopes only to web in production, never staging or previews', () => {
    for (const entry of [
      STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
      STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
    ]) {
      expect(STS_SCOPE_REGISTRY[entry.audience].scopes).toContain(entry.scope);
      expect(policyIndex.get('production', 'web')?.scopes).toContain(entry.scope);
      expect(
        policyIndex.get('staging', 'web', 'custom:env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b')?.scopes ?? []
      ).not.toContain(entry.scope);
      expect(policyIndex.get('staging', 'web', 'preview')?.scopes ?? []).not.toContain(entry.scope);
      expect(policyIndex.get('production', 'web', 'preview')?.scopes ?? []).not.toContain(
        entry.scope
      );
      expect(
        policyIndex
          .forEnvironment('production')
          .filter(policy => policy.scopes.includes(entry.scope))
          .map(policy => policy.workload)
      ).toEqual(['web']);
      expect(
        policyIndex
          .forEnvironment('staging')
          .filter(policy => policy.scopes.includes(entry.scope))
      ).toEqual([]);
    }
  });
});

describe('AI Attribution admin grants of the shipped web policy', () => {
  const ADMIN_SCOPES = [STS_AI_ATTRIBUTION_ADMIN_READ.scope, STS_AI_ATTRIBUTION_ADMIN_WRITE.scope];
  const WEB_PREVIEW = { customEnvironmentId: 'env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b' } as const;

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

  it('keeps every other Web target on the staging grant, which names neither', () => {
    for (const environment of ['preview', WEB_PREVIEW] as const) {
      expect(vercelStsEnvironments(environment)).toEqual(['staging']);
    }
    const staging = policyIndex.get('staging', 'web');
    expect(staging?.audiences ?? []).not.toContain('ai-attribution');
    expect(staging?.scopes.filter(scope => scope.startsWith('ai-attribution:'))).toEqual([]);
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

describe('policy registrations', () => {
  const registration = `
workload: app-two
registered: true
secrets: []
`;
  const ENVIRONMENTS = ['staging', 'production'] as const;

  it('reserves a name that STS serves, admits, bundles, audits and hashes nothing for', async () => {
    const policiesOnly = loadPolicies({ 'app-one.yaml': valid });
    const index = loadPolicies({ 'app-one.yaml': valid, 'app-two.yaml': registration });
    expect(index.registered()).toEqual(['app-two']);
    expect(index.all()).toEqual(policiesOnly.all());
    expect(index.has('app-two')).toBe(false);
    for (const environment of ENVIRONMENTS) {
      expect(index.get(environment, 'app-two')).toBeNull();
      expect(index.forEnvironment(environment)).toEqual(policiesOnly.forEnvironment(environment));
      expect(index.snapshot(environment)).toEqual(policiesOnly.snapshot(environment));
      expect(await index.hash(environment)).toBe(await policiesOnly.hash(environment));
      for (const workload of ['app-one', 'app-two']) {
        expect(await index.workloadHash(environment, workload)).toBe(
          await policiesOnly.workloadHash(environment, workload)
        );
      }
    }
  });

  it('refuses any environment, identity, grant or secret, and registered other than true', () => {
    const refused = 'does not match the registration schema';
    for (const extra of [
      'environments: [production]\n',
      'identity:\n  kind: worker-binding\n',
      'audiences: [gateway]\n',
      "scopes: ['gateway:models.read']\n",
      'dynamic: []\n',
      'environmentGrants: {}\n',
      'owner: someone\n',
    ]) {
      expectThrow({ 'app-two.yaml': `${registration}${extra}` }, refused);
    }
    expectThrow(
      { 'app-two.yaml': registration.replace('secrets: []', 'secrets: [APP_TWO_SECRET]') },
      refused
    );
    expectThrow({ 'app-two.yaml': registration.replace('secrets: []\n', '') }, refused);
    expectThrow(
      { 'app-two.yaml': registration.replace('registered: true', 'registered: false') },
      refused
    );
    // A policy that also sets `registered` is read as a registration, so it is refused whole.
    expectThrow({ 'app-one.yaml': `${valid}registered: true\n` }, refused);
  });

  it('rejects a file whose name is not its workload', () => {
    expectThrow({ 'other.yaml': registration }, 'must be named app-two.yaml');
  });

  it('turns into a policy only by passing every policy check', () => {
    const converted = valid.replaceAll('app-one', 'app-two').replace('APP_ONE', 'APP_TWO');
    expect(loadPolicies({ 'app-two.yaml': converted }).get('production', 'app-two')).toMatchObject({
      secrets: ['APP_TWO_SECRET'],
    });
    expectThrow(
      { 'app-two.yaml': converted.replace('APP_TWO_SECRET', 'APP_TWO_SECRET_PROD') },
      'carries an environment suffix'
    );
  });

  it('refuses every shipped registration in every environment and keeps it out of the policies', () => {
    const active = policyIndex.all().map(policy => policy.workload);
    for (const workload of policyIndex.registered()) {
      expect(active).not.toContain(workload);
      expect(policyIndex.has(workload)).toBe(false);
      for (const environment of ENVIRONMENTS) {
        expect(policyIndex.get(environment, workload)).toBeNull();
        expect(
          policyIndex.forEnvironment(environment).map(policy => policy.workload)
        ).not.toContain(workload);
        expect(policyIndex.snapshot(environment).map(entry => entry.workload)).not.toContain(
          workload
        );
      }
    }
  });
});

describe('policy environment grants', () => {
  const allEnvironments = `
workload: app-one
environments: [staging, production]
identity:
  kind: worker-binding
secrets: [APP_ONE_SECRET]
audiences: [gateway]
scopes: ['gateway:models.read']
`;
  const stagingGrants = `environmentGrants:
  staging:
    audiences: [o11y]
    scopes: ['o11y:alerts.read', 'gateway:usage.write']
    secrets: [APP_ONE_EXTRA]
`;
  const load = (source: string) =>
    loadPolicies({ 'app-one.yaml': source }, { scopeRegistry: REGISTRY });
  const expectEnvironmentThrow = (source: string, fragment: string) =>
    expect(() => load(source)).toThrow(fragment);

  it('adds a staging grant where STS runs in staging and nowhere else', async () => {
    const index = load(`${allEnvironments}${stagingGrants}`);
    expect(index.get('staging', 'app-one')).toMatchObject({
      audiences: ['gateway', 'o11y'],
      scopes: ['gateway:models.read', 'o11y:alerts.read', 'gateway:usage.write'],
      secrets: ['APP_ONE_SECRET', 'APP_ONE_EXTRA'],
      environmentGrants: {},
    });
    expect(index.forEnvironment('staging')[0]?.secrets).toContain('APP_ONE_EXTRA');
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
    expect(await index.workloadHash('staging', 'app-one')).not.toBe(
      await base.workloadHash('staging', 'app-one')
    );
    expect(await index.hash('staging')).not.toBe(await base.hash('staging'));
  });

  it('refuses a key outside environments, an empty entry, the removed development key and an unknown field', () => {
    expectEnvironmentThrow(
      `${valid}environmentGrants:\n  staging:\n    secrets: [APP_ONE_EXTRA]\n`,
      'environmentGrants.staging names an environment the policy does not list'
    );
    expectEnvironmentThrow(
      `${allEnvironments}environmentGrants:\n  staging: {}\n`,
      'environmentGrants.staging grants nothing'
    );
    expectEnvironmentThrow(
      `${allEnvironments}environmentGrants:\n  preview:\n    secrets: [APP_ONE_EXTRA]\n`,
      'does not name a listed Vercel target'
    );
    expectEnvironmentThrow(
      `${allEnvironments}environmentGrants:\n  development:\n    secrets: [APP_ONE_EXTRA]\n`,
      'does not match the policy schema'
    );
  });

  it('holds an environment grant to every rule of a base grant', () => {
    const grant = (body: string) => `${allEnvironments}environmentGrants:\n  staging:\n${body}`;
    expectEnvironmentThrow(
      grant(`    scopes: ['gateway:admin']\n`),
      'staging: scope gateway:admin is not in STS_SCOPE_REGISTRY'
    );
    expectEnvironmentThrow(
      grant(`    scopes: ['o11y:alerts.read']\n`),
      'staging: scope o11y:alerts.read belongs to audience o11y, which audiences does not list'
    );
    expectEnvironmentThrow(grant(`    audiences: [o11y]\n`), 'staging: audience o11y has no scope');
    expectEnvironmentThrow(
      grant(`    audiences: [app-one]\n    scopes: ['app-one:read']\n`),
      'staging: audience app-one is the workload itself'
    );
    expectEnvironmentThrow(
      grant(`    scopes: ['gateway:models.read']\n`),
      'staging: scopes contains a duplicate'
    );
    expectEnvironmentThrow(
      grant(`    secrets: [APP_ONE_SECRET]\n`),
      'staging: secrets contains a duplicate'
    );
    expectEnvironmentThrow(
      grant(`    secrets: [APP_ONE_EXTRA_STAGING]\n`),
      'staging: secret APP_ONE_EXTRA_STAGING carries an environment suffix'
    );
    expectEnvironmentThrow(
      grant(`    secrets: [CLOUDFLARE_MINTING_TOKEN]\n`),
      'staging: secret CLOUDFLARE_MINTING_TOKEN is a minting credential'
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
        { 'app-one.yaml': `${allEnvironments}environmentGrants:\n  staging:\n${body}` },
        { scopeRegistry: registry }
      );
    expect(grant(`    audiences: [canary]\n    scopes: ['canary:denied-probe']\n`)).toThrow(
      'staging: scope canary:denied-probe is reserved and no policy may grant it'
    );
    expect(grant(`    audiences: [canary]\n    scopes: ['canary:other']\n`)).toThrow(
      'staging: audience canary is reserved and no policy may grant it'
    );
    // The shipped registry lists the probe too, and the shipped web policy grants it nowhere.
    expect(() =>
      loadPolicies({
        'app-one.yaml': `${allEnvironments.replace(
          "audiences: [gateway]\nscopes: ['gateway:models.read']\n",
          ''
        )}environmentGrants:\n  staging:\n    audiences: [canary]\n    scopes: ['canary:denied-probe']\n`,
      })
    ).toThrow('staging: scope canary:denied-probe is reserved and no policy may grant it');
    for (const environment of STS_ENVIRONMENTS) {
      expect(policyIndex.get(environment, 'web')?.audiences).not.toContain('canary');
    }
  });

  it('stores the grants of its own environment merged into the lists a rollback reads', () => {
    const index = load(`${allEnvironments}${stagingGrants}`);
    const [entry] = index.snapshot('staging');
    expect(entry).toEqual({
      workload: 'app-one',
      environments: ['production', 'staging'],
      identity: 'worker-binding',
      secrets: ['APP_ONE_EXTRA', 'APP_ONE_SECRET'],
      audiences: ['gateway', 'o11y'],
      scopes: ['gateway:models.read', 'gateway:usage.write', 'o11y:alerts.read'],
    });
    // The strict snapshot reader of the version before environment grants parses every entry.
    expect(
      PolicySnapshotSchema.safeParse(JSON.parse(JSON.stringify(index.snapshot('staging')))).success
    ).toBe(true);
  });

  it('gives staging and production their shipped grants, with no UTS subject or rotation key', () => {
    const shared = {
      workload: 'web',
      environments: ['staging', 'production'],
      identity: {
        kind: 'vercel-oidc',
        teamSlug: 'kilocode',
        teamId: 'team_ItxRShuUkJaEd9GmXMEEgunb',
        projectId: 'prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR',
        projectName: 'kilocode-app',
        environments: [
          'production',
          'preview',
          { customEnvironmentId: 'env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b' },
        ],
      },
      environmentGrants: {},
    };
    expect(policyIndex.get('staging', 'web')).toEqual({
      ...shared,
      audiences: WEB_STAGING_AUDIENCES,
      scopes: WEB_STAGING_SCOPES,
      secrets: WEB_STAGING_SECRETS,
      dynamic: [],
    });
    const production = policyIndex.get('production', 'web');
    if (production === null) throw new Error('expected the production Web policy');
    const { audiences, scopes, secrets, dynamic, aliases, ...productionIdentity } = production;
    expect(productionIdentity).toEqual(shared);
    expect(aliases).toEqual({
      CALLBACK_TOKEN_SECRET: 'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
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

describe('the workflow-token mint grant of the shipped policies', () => {
  const SCOPE = 'uts:workflow-token.mint';

  it.each(STS_ENVIRONMENTS)('grants it to Web in production only (%s)', environment => {
    expect(STS_SCOPE_REGISTRY.uts.scopes).toContain(SCOPE);
    const holders = policyIndex
      .forEnvironment(environment)
      .filter(policy => policy.scopes.includes(SCOPE))
      .map(policy => policy.workload)
      .sort();
    expect(holders).toEqual(environment === 'production' ? ['web'] : []);
  });

  it('pairs it with the uts audience the Web mint presents', () => {
    expect(policyIndex.get('production', 'web')).toMatchObject({
      audiences: expect.arrayContaining(['uts']),
      scopes: expect.arrayContaining([SCOPE]),
    });
  });
});

describe('the audited git-forge migration grant of the shipped policies', () => {
  const SCOPE = 'uts:workflow-grant.migrate-git-forge';

  it.each(STS_ENVIRONMENTS)('grants it to Web in production only (%s)', environment => {
    expect(STS_SCOPE_REGISTRY.uts.scopes).toContain(SCOPE);
    const holders = policyIndex
      .forEnvironment(environment)
      .filter(policy => policy.scopes.includes(SCOPE))
      .map(policy => policy.workload)
      .sort();
    expect(holders).toEqual(environment === 'production' ? ['web'] : []);
  });

  it('keeps it out of every custom staging target', () => {
    for (const policy of policyIndex.forEnvironment('staging')) {
      expect(policy.scopes).not.toContain(SCOPE);
    }
  });
});
