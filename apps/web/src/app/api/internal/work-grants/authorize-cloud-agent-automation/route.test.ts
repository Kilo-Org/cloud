import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { eq, inArray } from 'drizzle-orm';
import { buildGitLabPlatformRepositoryId } from '@/lib/integrations/platforms/gitlab/instance-url';
import {
  agent_configs,
  cli_sessions_v2,
  cloud_agent_code_review_attempts as attempts,
  cloud_agent_code_reviews as reviews,
  cloud_agent_webhook_triggers as triggers,
  github_app_installations as installations,
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
  platform_integrations as integrations,
  security_analysis_queue,
  security_findings,
} from '@kilocode/db/schema';
import {
  automationWorkspaceId,
  UTS_AUTOMATION_RUNTIME_ADMISSION_PATH,
  UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
  UTS_WORK_GRANT_LINK_SCOPE,
  type AutomationRuntimeAdmission,
  type AutomationRuntimeSource,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import type { isGatewayModelAvailable } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import type {
  getWorkerTrigger as GetWorkerTrigger,
  TriggerConfigResponse,
} from '@/lib/webhook-agent/webhook-agent-client';
import { activeFinding, activeReview } from '../job-link';
import type { POST as AutomationPost } from './route';

jest.mock('@/lib/internal-api-auth', () => {
  const { UTS_WORK_GRANT_LINK_SCOPE: linkScope } = jest.requireActual<{
    UTS_WORK_GRANT_LINK_SCOPE: string;
  }>('@kilocode/uts-contracts');
  return {
    webStsDeployment: async () => ({ origin: 'https://app.example.test' }),
    verifyServiceToken: async (request: Request) => ({
      ok: true,
      grant: { scope: request.headers.get('x-test-grant-scope') ?? linkScope },
    }),
  };
});
jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  verifyGitHubInstallationRepository: jest.fn(),
}));
jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  getWorkerTrigger: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/model-validation', () => ({
  isGatewayModelAvailable: jest.fn(),
}));

const orgId = randomUUID();
const projectId = Math.floor(1 + Math.random() * 1_000_000_000);
const gitlabIntegrationId = randomUUID();
const gitlabConfigId = randomUUID();
const gitlabReviewId = randomUUID();
const gitlabAttemptId = randomUUID();
const gitlabRoot = `review-installation:${gitlabIntegrationId}`;
const gitlabRootGrantId = randomUUID();
const gitlabGrantId = randomUUID();

const githubIntegrationId = randomUUID();
const githubInstallationId = randomUUID();
const githubProviderInstallationId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
const githubConfigId = randomUUID();
const githubReviewId = randomUUID();
const githubAttemptId = randomUUID();
const githubRoot = `review-installation:${githubIntegrationId}`;
const githubRootGrantId = randomUUID();
const githubGrantId = randomUUID();
const githubRepository = {
  id: Math.floor(100_000_000 + Math.random() * 899_999_999),
  name: 'review-repository',
  full_name: 'fixture/review-repository',
  private: false,
};

const securityConfigId = randomUUID();
const securityFindingId = randomUUID();
const securityClaimToken = randomUUID();
const securityAttemptId = createHash('sha256').update(securityClaimToken).digest('hex');
const securityRoot = `security-config:${securityConfigId}`;
const securityRootGrantId = randomUUID();
const securityGrantId = randomUUID();
const securityTarget = `finding:${securityFindingId}:${securityAttemptId}`;

const triggerId = `fixture-trigger-${orgId}`;
const chatTriggerId = `fixture-chat-trigger-${orgId}`;
const chatSessionId = `workspace_${randomUUID()}`;

let POST: typeof AutomationPost;
let getWorkerTrigger: jest.MockedFunction<typeof GetWorkerTrigger>;
let isGatewayModelAvailableMock: jest.MockedFunction<typeof isGatewayModelAvailable>;
let computeEligibilityMock: jest.MockedFunction<
  typeof computeCloudAgentNextBalanceCheckEligibility
>;
let userId = '';
let botUserId = '';

function workerConfig(overrides: Partial<TriggerConfigResponse> = {}): TriggerConfigResponse {
  return {
    triggerId,
    namespace: `org/${orgId}`,
    userId: null,
    orgId,
    executionUserId: userId,
    createdAt: '2026-01-01T00:00:00.000Z',
    isActive: true,
    targetType: 'cloud_agent',
    cloudAgentSessionId: null,
    githubRepo: 'fixture/repo',
    mode: null,
    model: null,
    promptTemplate: '',
    webhookAuthConfigured: false,
    activationMode: 'webhook',
    ...overrides,
  };
}

function reviewSource(overrides: Partial<AutomationRuntimeSource>): AutomationRuntimeSource {
  return {
    scope: 'cloud-agent-next:review-session.start',
    grantId: gitlabGrantId,
    rootGrantId: gitlabRootGrantId,
    organizationId: orgId,
    subject: userId,
    target: `review-attempt:${gitlabAttemptId}`,
    ...overrides,
  } as AutomationRuntimeSource;
}

type AdmissionPhase = 'lease' | 'renew' | 'health' | 'prepare' | 'initiate' | 'continue' | 'credit';

async function admit(
  source: AutomationRuntimeSource,
  phase: AdmissionPhase,
  options: {
    repository?: { platform: 'github' | 'gitlab' | 'bitbucket'; identity: string };
    cloudAgentSessionId?: string;
    modelId?: string;
  } = {}
) {
  const issuerCall = phase === 'lease' || phase === 'renew';
  const unbound = phase === 'credit' || phase === 'prepare' || phase === 'lease';
  const cloudAgentSessionId =
    options.cloudAgentSessionId ?? (unbound ? await automationWorkspaceId(source) : chatSessionId);
  return POST(
    new Request(`https://app.example.test${UTS_AUTOMATION_RUNTIME_ADMISSION_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-grant-scope': issuerCall
          ? UTS_WORK_GRANT_LINK_SCOPE
          : UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
      },
      body: JSON.stringify({
        source,
        phase,
        cloudAgentSessionId,
        ...(options.repository === undefined ? {} : { repository: options.repository }),
        ...(options.modelId === undefined ? {} : { modelId: options.modelId }),
      }),
    })
  );
}

async function setGithubReviewState(state: 'queued' | 'running', sessionId: string | null) {
  const running = state === 'running';
  await db
    .update(reviews)
    .set({
      status: state,
      session_id: sessionId,
      cli_session_id: running ? 'fixture-cli-session' : null,
    })
    .where(eq(reviews.id, githubReviewId));
  await db
    .update(attempts)
    .set({
      status: running ? 'running' : 'pending',
      session_id: sessionId,
      cli_session_id: running ? 'fixture-cli-session' : null,
    })
    .where(eq(attempts.id, githubAttemptId));
}

beforeAll(async () => {
  POST = (await import('./route')).POST;
  getWorkerTrigger = jest.mocked(
    (await import('@/lib/webhook-agent/webhook-agent-client')).getWorkerTrigger
  ) as jest.MockedFunction<typeof GetWorkerTrigger>;
  isGatewayModelAvailableMock = jest.mocked(
    (await import('@kilocode/web-shared/lib/ai-gateway/handlers/model-validation'))
      .isGatewayModelAvailable
  );
  computeEligibilityMock = jest.mocked(
    (await import('@/lib/cloud-agent-next/balance-check-eligibility'))
      .computeCloudAgentNextBalanceCheckEligibility
  );

  const user = await insertTestUser({ created_at: '2000-01-01T00:00:00.000Z' });
  userId = user.id;
  const bot = await insertTestUser({ id: `bot-webhook-${orgId}`, is_bot: true });
  botUserId = bot.id;
  await db.insert(organizations).values({ id: orgId, name: 'Automation admission fixture' });
  await db.insert(organization_memberships).values([
    { organization_id: orgId, kilo_user_id: userId, role: 'owner' },
    { organization_id: orgId, kilo_user_id: botUserId, role: 'owner' },
  ]);

  const gitlabRepositoryId = buildGitLabPlatformRepositoryId({ projectId });
  await db.insert(installations).values({
    id: githubInstallationId,
    github_app_type: 'standard',
    installation_id: githubProviderInstallationId,
    lifecycle_state: 'active',
    repositories: [githubRepository],
  });
  await db.insert(integrations).values([
    {
      id: gitlabIntegrationId,
      owned_by_organization_id: orgId,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: projectId, name: 'repo', full_name: 'fixture/repo', private: false }],
    },
    {
      id: githubIntegrationId,
      owned_by_organization_id: orgId,
      platform: 'github',
      integration_type: 'app',
      platform_installation_id: githubProviderInstallationId,
      github_installation_id: githubInstallationId,
      github_app_type: 'standard',
      github_connection_role: 'workflow',
      integration_status: 'active',
      repositories: [githubRepository],
    },
  ]);
  await db.insert(agent_configs).values([
    {
      id: gitlabConfigId,
      owned_by_organization_id: orgId,
      agent_type: 'code_review',
      platform: 'gitlab',
      is_enabled: true,
      created_by: userId,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [projectId] },
      runtime_state: {
        uts_work_grants: { [gitlabRoot]: gitlabRootGrantId },
        uts_work_grant_integrations: { [gitlabRoot]: gitlabIntegrationId },
        uts_work_grant_authorizers: { [gitlabRoot]: userId },
      },
    },
    {
      id: githubConfigId,
      owned_by_organization_id: orgId,
      agent_type: 'code_review',
      platform: 'github',
      is_enabled: true,
      created_by: userId,
      config: { repository_selection_mode: 'all' },
      runtime_state: {
        uts_work_grants: { [githubRoot]: githubRootGrantId },
        uts_work_grant_integrations: { [githubRoot]: githubIntegrationId },
        uts_work_grant_authorizers: { [githubRoot]: userId },
      },
    },
    {
      id: securityConfigId,
      owned_by_organization_id: orgId,
      agent_type: 'security_scan',
      platform: 'github',
      is_enabled: true,
      created_by: userId,
      config: { auto_analysis_enabled: true, repository_selection_mode: 'all' },
      runtime_state: {
        uts_work_grants: { [securityRoot]: securityRootGrantId },
        uts_work_grant_integrations: { [securityRoot]: githubIntegrationId },
      },
    },
  ]);
  await db.insert(reviews).values([
    {
      id: gitlabReviewId,
      owned_by_organization_id: orgId,
      owned_by_user_id: null,
      platform: 'gitlab',
      platform_integration_id: gitlabIntegrationId,
      provider_repository_id: gitlabRepositoryId,
      platform_project_id: projectId,
      trigger_source: 'webhook',
      repo_full_name: 'fixture/repo',
      pr_number: 5001,
      pr_url: 'https://example.test/pull/5001',
      pr_title: 'Fixture review',
      pr_author: 'fixture',
      base_ref: 'main',
      head_ref: 'feature/fixture',
      head_sha: 'fixture-sha',
      status: 'queued',
      dispatch_reservation_id: 'fixture-reservation',
    },
    {
      id: githubReviewId,
      owned_by_organization_id: orgId,
      owned_by_user_id: null,
      platform: 'github',
      platform_integration_id: githubIntegrationId,
      provider_repository_id: String(githubRepository.id),
      trigger_source: 'webhook',
      repo_full_name: githubRepository.full_name,
      pr_number: 5002,
      pr_url: 'https://example.test/pull/5002',
      pr_title: 'Fixture review',
      pr_author: 'fixture',
      base_ref: 'main',
      head_ref: 'feature/github',
      head_sha: 'fixture-github-sha',
      status: 'queued',
      dispatch_reservation_id: 'fixture-reservation',
    },
  ]);
  await db.insert(attempts).values([
    { id: gitlabAttemptId, code_review_id: gitlabReviewId, attempt_number: 1 },
    { id: githubAttemptId, code_review_id: githubReviewId, attempt_number: 1 },
  ]);
  await db.insert(triggers).values([
    {
      trigger_id: triggerId,
      organization_id: orgId,
      target_type: 'cloud_agent',
      github_repo: 'fixture/repo',
      is_active: true,
    },
    {
      trigger_id: chatTriggerId,
      organization_id: orgId,
      target_type: 'cloud_agent_chat',
      cloud_agent_session_id: chatSessionId,
      is_active: true,
    },
  ]);

  const rawAlert = {
    number: 1,
    state: 'open',
    dependency: {
      package: { ecosystem: 'npm', name: 'lodash' },
      manifest_path: 'package.json',
      scope: 'runtime',
    },
    security_advisory: {
      ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
      cve_id: null,
      summary: 'Fixture advisory',
      description: 'Fixture advisory description',
      severity: 'high',
    },
    security_vulnerability: { vulnerable_version_range: '<1.0.0' },
    created_at: '2026-01-15T00:00:00.000Z',
    updated_at: '2026-01-15T00:00:00.000Z',
    fixed_at: null,
    dismissed_at: null,
    html_url: 'https://example.test/alerts/1',
    url: 'https://api.example.test/alerts/1',
    github_repository_id: githubRepository.id,
  } as unknown as NonNullable<(typeof security_findings.$inferInsert)['raw_data']>;
  await db.insert(security_findings).values({
    id: securityFindingId,
    owned_by_organization_id: orgId,
    owned_by_user_id: null,
    platform_integration_id: githubIntegrationId,
    repo_full_name: githubRepository.full_name,
    provider_repository_id: String(githubRepository.id),
    source: 'dependabot',
    source_id: randomUUID(),
    severity: 'high',
    package_name: 'lodash',
    package_ecosystem: 'npm',
    title: 'Fixture finding',
    status: 'open',
    raw_data: rawAlert,
  });
  await db.insert(security_analysis_queue).values({
    finding_id: securityFindingId,
    owned_by_organization_id: orgId,
    owned_by_user_id: null,
    queue_status: 'pending',
    severity_rank: 1,
    claim_token: securityClaimToken,
    queued_at: new Date().toISOString(),
  });
});

describe('automation admission', () => {
  it('admits a valid organization review lease and rejects early phases for blocked payers, deleted organizations, removed members, and disabled service accounts', async () => {
    const source = reviewSource({});
    expect((await admit(source, 'lease')).status).toBe(204);

    const user = eq(kilocode_users.id, userId);
    const organization = eq(organizations.id, orgId);
    const membership = eq(organization_memberships.kilo_user_id, userId);
    try {
      await db.update(kilocode_users).set({ blocked_at: '2026-01-01T00:00:00.000Z' }).where(user);
      expect((await admit(source, 'lease')).status).toBe(403);
    } finally {
      await db.update(kilocode_users).set({ blocked_at: null }).where(user);
    }

    try {
      await db
        .update(organizations)
        .set({ deleted_at: '2026-01-01T00:00:00.000Z' })
        .where(organization);
      expect((await admit(source, 'lease')).status).toBe(403);
    } finally {
      await db.update(organizations).set({ deleted_at: null }).where(organization);
    }

    try {
      await db.delete(organization_memberships).where(membership);
      expect((await admit(source, 'lease')).status).toBe(403);
    } finally {
      await db
        .insert(organization_memberships)
        .values({ organization_id: orgId, kilo_user_id: userId, role: 'owner' });
    }

    const serviceAccount = {
      organization_id: orgId,
      kilo_user_id: userId,
      name: 'fixture-service-account',
      status: 'suspended' as const,
    };
    try {
      await db.insert(organization_service_accounts).values(serviceAccount);
      expect((await admit(source, 'lease')).status).toBe(403);
      await db
        .update(organization_service_accounts)
        .set({ status: 'active', deleted_at: '2026-01-01T00:00:00.000Z' })
        .where(eq(organization_service_accounts.kilo_user_id, userId));
      expect((await admit(source, 'lease')).status).toBe(403);
    } finally {
      await db
        .delete(organization_service_accounts)
        .where(eq(organization_service_accounts.kilo_user_id, userId));
    }

    const githubSource = reviewSource({
      grantId: githubGrantId,
      rootGrantId: githubRootGrantId,
      target: `review-attempt:${githubAttemptId}`,
    });
    const repository = { platform: 'github' as const, identity: githubRepository.full_name };
    expect((await admit(githubSource, 'prepare', { repository })).status).toBe(204);
    try {
      await db.update(kilocode_users).set({ blocked_reason: 'blocked' }).where(user);
      expect((await admit(githubSource, 'prepare', { repository })).status).toBe(403);
    } finally {
      await db.update(kilocode_users).set({ blocked_reason: null }).where(user);
    }
    try {
      await db
        .update(organizations)
        .set({ deleted_at: '2026-01-01T00:00:00.000Z' })
        .where(organization);
      expect((await admit(githubSource, 'prepare', { repository })).status).toBe(403);
    } finally {
      await db.update(organizations).set({ deleted_at: null }).where(organization);
    }
    try {
      await db.delete(organization_memberships).where(membership);
      expect((await admit(githubSource, 'prepare', { repository })).status).toBe(403);
    } finally {
      await db
        .insert(organization_memberships)
        .values({ organization_id: orgId, kilo_user_id: userId, role: 'owner' });
    }
  });

  it('enforces payer and organization access on renew and health phases before admitting', async () => {
    const sessionId = `workspace_${randomUUID()}`;
    await setGithubReviewState('running', sessionId);
    try {
      const source = reviewSource({
        scope: 'cloud-agent-next:review-session.start',
        grantId: githubGrantId,
        rootGrantId: githubRootGrantId,
        target: `review-attempt:${githubAttemptId}`,
      });
      expect((await admit(source, 'renew', { cloudAgentSessionId: sessionId })).status).toBe(204);

      const user = eq(kilocode_users.id, userId);
      try {
        await db.update(kilocode_users).set({ blocked_at: '2026-01-01T00:00:00.000Z' }).where(user);
        expect((await admit(source, 'renew', { cloudAgentSessionId: sessionId })).status).toBe(403);
      } finally {
        await db.update(kilocode_users).set({ blocked_at: null }).where(user);
      }

      const resumeSource = reviewSource({
        scope: 'cloud-agent-next:review-session.resume',
        grantId: githubGrantId,
        rootGrantId: githubRootGrantId,
        target: `review-attempt:${githubAttemptId}`,
      });
      expect((await admit(resumeSource, 'health', { cloudAgentSessionId: sessionId })).status).toBe(
        204
      );

      const organization = eq(organizations.id, orgId);
      try {
        await db
          .update(organizations)
          .set({ deleted_at: '2026-01-01T00:00:00.000Z' })
          .where(organization);
        expect(
          (await admit(resumeSource, 'health', { cloudAgentSessionId: sessionId })).status
        ).toBe(403);
      } finally {
        await db.update(organizations).set({ deleted_at: null }).where(organization);
      }

      const membership = eq(organization_memberships.kilo_user_id, userId);
      try {
        await db.delete(organization_memberships).where(membership);
        expect(
          (await admit(resumeSource, 'health', { cloudAgentSessionId: sessionId })).status
        ).toBe(403);
      } finally {
        await db
          .insert(organization_memberships)
          .values({ organization_id: orgId, kilo_user_id: userId, role: 'owner' });
      }
    } finally {
      await setGithubReviewState('queued', null);
    }
  });

  it('enforces workflow GitHub installation health, app type, and connection role on organization reviews', async () => {
    const source = reviewSource({
      grantId: githubGrantId,
      rootGrantId: githubRootGrantId,
      target: `review-attempt:${githubAttemptId}`,
    });
    expect((await admit(source, 'lease')).status).toBe(204);

    const integration = eq(integrations.id, githubIntegrationId);
    const installation = eq(installations.id, githubInstallationId);
    const config = eq(agent_configs.id, githubConfigId);
    try {
      await db
        .update(integrations)
        .set({ suspended_at: '2026-01-01T00:00:00.000Z' })
        .where(integration);
      expect((await admit(source, 'lease')).status).toBe(403);
    } finally {
      await db.update(integrations).set({ suspended_at: null }).where(integration);
    }

    try {
      await db
        .update(installations)
        .set({ suspended_at: '2026-01-01T00:00:00.000Z' })
        .where(installation);
      expect((await admit(source, 'lease')).status).toBe(403);
    } finally {
      await db.update(installations).set({ suspended_at: null }).where(installation);
    }

    try {
      await db.update(integrations).set({ github_app_type: 'lite' }).where(integration);
      expect((await admit(source, 'lease')).status).toBe(403);
    } finally {
      await db.update(integrations).set({ github_app_type: 'standard' }).where(integration);
    }

    try {
      await db
        .update(integrations)
        .set({ github_connection_role: 'agent_only' })
        .where(integration);
      expect((await admit(source, 'lease')).status).toBe(403);
    } finally {
      await db.update(integrations).set({ github_connection_role: 'workflow' }).where(integration);
    }

    try {
      await db
        .update(agent_configs)
        .set({
          runtime_state: {
            uts_work_grants: { [githubRoot]: githubRootGrantId },
            uts_work_grant_integrations: { [githubRoot]: githubIntegrationId },
            uts_work_grant_authorizers: { [githubRoot]: 'another-user' },
          },
        })
        .where(config);
      expect((await admit(source, 'lease')).status).toBe(403);
    } finally {
      await db
        .update(agent_configs)
        .set({
          runtime_state: {
            uts_work_grants: { [githubRoot]: githubRootGrantId },
            uts_work_grant_integrations: { [githubRoot]: githubIntegrationId },
            uts_work_grant_authorizers: { [githubRoot]: userId },
          },
        })
        .where(config);
    }
  });

  it('rejects organization webhook creator and bot triggers when the authoritative trigger config rejects admission', async () => {
    const creatorSource = {
      scope: 'cloud-agent-next:webhook.creator.execute',
      grantId: randomUUID(),
      requestId: randomUUID(),
      organizationId: orgId,
      subject: userId,
      target: `org/${orgId}/${triggerId}`,
    } satisfies AutomationRuntimeSource;
    const repository = { platform: 'github' as const, identity: 'fixture/repo' };

    getWorkerTrigger.mockResolvedValue({ found: false });
    expect((await admit(creatorSource, 'prepare', { repository })).status).toBe(403);

    getWorkerTrigger.mockResolvedValue({ found: 'error', error: 'unavailable', status: 503 });
    expect((await admit(creatorSource, 'prepare', { repository })).status).toBe(503);

    getWorkerTrigger.mockResolvedValue({
      found: true,
      config: workerConfig({ executionUserId: 'another-user' }),
    });
    expect((await admit(creatorSource, 'prepare', { repository })).status).toBe(403);

    getWorkerTrigger.mockResolvedValue({
      found: true,
      config: workerConfig({ isActive: false }),
    });
    expect((await admit(creatorSource, 'prepare', { repository })).status).toBe(403);

    getWorkerTrigger.mockResolvedValue({
      found: true,
      config: workerConfig({ executionUserId: userId }),
    });
    expect((await admit(creatorSource, 'prepare', { repository })).status).toBe(204);

    const botSource = {
      scope: 'cloud-agent-next:webhook.org-bot.execute',
      grantId: randomUUID(),
      requestId: randomUUID(),
      organizationId: orgId,
      subject: botUserId,
      target: `org/${orgId}/${triggerId}`,
    } satisfies AutomationRuntimeSource;
    await db.update(kilocode_users).set({ is_bot: false }).where(eq(kilocode_users.id, botUserId));
    try {
      getWorkerTrigger.mockResolvedValue({
        found: true,
        config: workerConfig({ executionUserId: null }),
      });
      expect((await admit(botSource, 'prepare', { repository })).status).toBe(403);
    } finally {
      await db.update(kilocode_users).set({ is_bot: true }).where(eq(kilocode_users.id, botUserId));
    }

    await db
      .update(organization_memberships)
      .set({ role: 'billing_manager' })
      .where(eq(organization_memberships.kilo_user_id, botUserId));
    try {
      getWorkerTrigger.mockResolvedValue({
        found: true,
        config: workerConfig({ executionUserId: null }),
      });
      expect((await admit(botSource, 'prepare', { repository })).status).toBe(403);
    } finally {
      await db
        .update(organization_memberships)
        .set({ role: 'owner' })
        .where(eq(organization_memberships.kilo_user_id, botUserId));
    }

    getWorkerTrigger.mockResolvedValue({
      found: true,
      config: workerConfig({ executionUserId: userId }),
    });
    expect((await admit(botSource, 'prepare', { repository })).status).toBe(403);

    getWorkerTrigger.mockResolvedValue({
      found: true,
      config: workerConfig({ executionUserId: null }),
    });
    expect((await admit(botSource, 'prepare', { repository })).status).toBe(204);

    const botChatSource = {
      ...botSource,
      grantId: randomUUID(),
      requestId: randomUUID(),
      target: `org/${orgId}/${chatTriggerId}`,
    } satisfies AutomationRuntimeSource;
    getWorkerTrigger.mockResolvedValue({
      found: true,
      config: workerConfig({
        triggerId: chatTriggerId,
        executionUserId: null,
        targetType: 'cloud_agent_chat',
        cloudAgentSessionId: chatSessionId,
        githubRepo: null,
      }),
    });
    expect((await admit(botChatSource, 'continue')).status).toBe(403);
  });

  it('enforces authoritative webhook target type, session id, and accessible chat continuations', async () => {
    const creatorChatSource = {
      scope: 'cloud-agent-next:webhook.creator.execute',
      grantId: randomUUID(),
      requestId: randomUUID(),
      organizationId: orgId,
      subject: userId,
      target: `org/${orgId}/${chatTriggerId}`,
    } satisfies AutomationRuntimeSource;
    const freeModel = 'kilo/free-model';
    isGatewayModelAvailableMock.mockResolvedValue(true);
    computeEligibilityMock.mockResolvedValue({ isFree: true, hasUserByokAvailable: false });

    const cliSessionId = randomUUID();
    const driftSessionId = `workspace_${randomUUID()}`;
    const driftCliSessionId = randomUUID();
    await db.insert(cli_sessions_v2).values([
      {
        session_id: cliSessionId,
        kilo_user_id: userId,
        organization_id: orgId,
        cloud_agent_session_id: chatSessionId,
      },
      {
        session_id: driftCliSessionId,
        kilo_user_id: userId,
        organization_id: orgId,
        cloud_agent_session_id: driftSessionId,
      },
    ]);
    try {
      getWorkerTrigger.mockResolvedValue({
        found: true,
        config: workerConfig({
          triggerId: chatTriggerId,
          executionUserId: null,
          targetType: 'cloud_agent_chat',
          cloudAgentSessionId: chatSessionId,
          githubRepo: null,
        }),
      });
      const botChatSource = {
        ...creatorChatSource,
        scope: 'cloud-agent-next:webhook.org-bot.execute',
        subject: botUserId,
      } satisfies AutomationRuntimeSource;
      expect((await admit(botChatSource, 'continue', { modelId: freeModel })).status).toBe(403);

      getWorkerTrigger.mockResolvedValue({
        found: true,
        config: workerConfig({
          triggerId: chatTriggerId,
          executionUserId: userId,
          targetType: 'cloud_agent_chat',
          cloudAgentSessionId: chatSessionId,
          githubRepo: null,
        }),
      });
      expect((await admit(creatorChatSource, 'continue', { modelId: freeModel })).status).toBe(204);

      getWorkerTrigger.mockResolvedValue({
        found: true,
        config: workerConfig({
          triggerId: chatTriggerId,
          executionUserId: userId,
          targetType: 'cloud_agent',
          cloudAgentSessionId: null,
          githubRepo: null,
        }),
      });
      expect((await admit(creatorChatSource, 'continue', { modelId: freeModel })).status).toBe(403);

      await db
        .update(triggers)
        .set({ cloud_agent_session_id: driftSessionId })
        .where(eq(triggers.trigger_id, chatTriggerId));
      try {
        getWorkerTrigger.mockResolvedValue({
          found: true,
          config: workerConfig({
            triggerId: chatTriggerId,
            executionUserId: userId,
            targetType: 'cloud_agent_chat',
            cloudAgentSessionId: chatSessionId,
            githubRepo: null,
          }),
        });
        expect(
          (
            await admit(creatorChatSource, 'continue', {
              cloudAgentSessionId: driftSessionId,
              modelId: freeModel,
            })
          ).status
        ).toBe(403);
      } finally {
        await db
          .update(triggers)
          .set({ cloud_agent_session_id: chatSessionId })
          .where(eq(triggers.trigger_id, chatTriggerId));
      }

      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, cliSessionId));
      getWorkerTrigger.mockResolvedValue({
        found: true,
        config: workerConfig({
          triggerId: chatTriggerId,
          executionUserId: userId,
          targetType: 'cloud_agent_chat',
          cloudAgentSessionId: chatSessionId,
          githubRepo: null,
        }),
      });
      expect((await admit(creatorChatSource, 'continue', { modelId: freeModel })).status).toBe(403);
    } finally {
      await db
        .delete(cli_sessions_v2)
        .where(inArray(cli_sessions_v2.session_id, [cliSessionId, driftCliSessionId]));
    }
  });

  it('checks payer and organization access before free/BYOK short-circuits and balance responses', async () => {
    const source = {
      scope: 'cloud-agent-next:webhook.creator.execute',
      grantId: randomUUID(),
      requestId: randomUUID(),
      organizationId: orgId,
      subject: userId,
      target: `org/${orgId}/${triggerId}`,
    } satisfies AutomationRuntimeSource;
    const modelId = 'paid/model';
    getWorkerTrigger.mockResolvedValue({
      found: true,
      config: workerConfig({ executionUserId: userId }),
    });
    isGatewayModelAvailableMock.mockResolvedValue(true);

    computeEligibilityMock.mockResolvedValue({ isFree: true, hasUserByokAvailable: false });
    expect((await admit(source, 'initiate', { modelId })).status).toBe(204);

    computeEligibilityMock.mockResolvedValue({ isFree: false, hasUserByokAvailable: true });
    expect((await admit(source, 'initiate', { modelId })).status).toBe(204);

    computeEligibilityMock.mockResolvedValue({ isFree: false, hasUserByokAvailable: false });
    expect((await admit(source, 'initiate', { modelId })).status).toBe(402);

    const user = eq(kilocode_users.id, userId);
    const organization = eq(organizations.id, orgId);
    const membership = eq(organization_memberships.kilo_user_id, userId);
    try {
      await db.update(kilocode_users).set({ blocked_reason: 'blocked' }).where(user);
      computeEligibilityMock.mockResolvedValue({ isFree: true, hasUserByokAvailable: false });
      expect((await admit(source, 'initiate', { modelId })).status).toBe(403);
      computeEligibilityMock.mockResolvedValue({ isFree: false, hasUserByokAvailable: false });
      expect((await admit(source, 'initiate', { modelId })).status).toBe(403);
    } finally {
      await db.update(kilocode_users).set({ blocked_reason: null }).where(user);
    }

    try {
      await db
        .update(organizations)
        .set({ deleted_at: '2026-01-01T00:00:00.000Z' })
        .where(organization);
      computeEligibilityMock.mockResolvedValue({ isFree: true, hasUserByokAvailable: false });
      expect((await admit(source, 'initiate', { modelId })).status).toBe(403);
    } finally {
      await db.update(organizations).set({ deleted_at: null }).where(organization);
    }

    try {
      await db.delete(organization_memberships).where(membership);
      computeEligibilityMock.mockResolvedValue({ isFree: true, hasUserByokAvailable: false });
      expect((await admit(source, 'initiate', { modelId })).status).toBe(403);
      computeEligibilityMock.mockResolvedValue({ isFree: false, hasUserByokAvailable: false });
      expect((await admit(source, 'initiate', { modelId })).status).toBe(403);
    } finally {
      await db
        .insert(organization_memberships)
        .values({ organization_id: orgId, kilo_user_id: userId, role: 'owner' });
    }
  });

  it('enforces organization security finding admission and GitHub workflow predicates', async () => {
    const source = {
      scope: 'cloud-agent-next:security-analysis.control',
      grantId: securityGrantId,
      rootGrantId: securityRootGrantId,
      organizationId: orgId,
      subject: userId,
      target: securityTarget,
    } satisfies AutomationRuntimeSource;
    const repository = { platform: 'github' as const, identity: githubRepository.full_name };
    expect((await admit(source, 'prepare', { repository })).status).toBe(204);

    const link = {
      grant_id: securityRootGrantId,
      org: orgId,
      scope: source.scope,
      target: source.target,
    };
    const runtime = {
      source,
      phase: 'prepare',
      cloudAgentSessionId: await automationWorkspaceId(source),
      repository,
    } as AutomationRuntimeAdmission;
    expect(await activeFinding(link, runtime)).toBe(true);

    const organization = eq(organizations.id, orgId);
    const integration = eq(integrations.id, githubIntegrationId);
    const installation = eq(installations.id, githubInstallationId);
    const membership = eq(organization_memberships.kilo_user_id, userId);

    try {
      await db
        .update(organizations)
        .set({ deleted_at: '2026-01-01T00:00:00.000Z' })
        .where(organization);
      expect(await activeFinding(link, runtime)).toBe(false);
    } finally {
      await db.update(organizations).set({ deleted_at: null }).where(organization);
    }

    try {
      await db
        .update(integrations)
        .set({ suspended_at: '2026-01-01T00:00:00.000Z' })
        .where(integration);
      expect(await activeFinding(link, runtime)).toBe(false);
    } finally {
      await db.update(integrations).set({ suspended_at: null }).where(integration);
    }

    try {
      await db
        .update(installations)
        .set({ suspended_at: '2026-01-01T00:00:00.000Z' })
        .where(installation);
      expect(await activeFinding(link, runtime)).toBe(false);
    } finally {
      await db.update(installations).set({ suspended_at: null }).where(installation);
    }

    try {
      await db
        .update(integrations)
        .set({ github_connection_role: 'agent_only' })
        .where(integration);
      expect(await activeFinding(link, runtime)).toBe(false);
    } finally {
      await db.update(integrations).set({ github_connection_role: 'workflow' }).where(integration);
    }

    try {
      await db.update(organization_memberships).set({ role: 'billing_manager' }).where(membership);
      expect(await activeFinding(link, runtime)).toBe(false);
      expect((await admit(source, 'prepare', { repository })).status).toBe(403);
    } finally {
      await db.update(organization_memberships).set({ role: 'owner' }).where(membership);
    }
  });

  it('enforces live organization, membership, authorizer, and service account checks in activeReview', async () => {
    const source = reviewSource({});
    const link = {
      grant_id: gitlabRootGrantId,
      org: orgId,
      scope: source.scope,
      target: source.target,
    };
    const runtime = {
      source,
      phase: 'prepare',
      cloudAgentSessionId: await automationWorkspaceId(source),
    } as AutomationRuntimeAdmission;
    expect(await activeReview(link, runtime)).toBe(true);

    const organization = eq(organizations.id, orgId);
    const config = eq(agent_configs.id, gitlabConfigId);
    const membership = eq(organization_memberships.kilo_user_id, userId);

    try {
      await db
        .update(organizations)
        .set({ deleted_at: '2026-01-01T00:00:00.000Z' })
        .where(organization);
      expect(await activeReview(link, runtime)).toBe(false);
    } finally {
      await db.update(organizations).set({ deleted_at: null }).where(organization);
    }

    try {
      await db.insert(organization_service_accounts).values({
        organization_id: orgId,
        kilo_user_id: userId,
        name: 'active-review-service-account',
        status: 'suspended',
      });
      expect(await activeReview(link, runtime)).toBe(false);
    } finally {
      await db
        .delete(organization_service_accounts)
        .where(eq(organization_service_accounts.kilo_user_id, userId));
    }

    try {
      await db.delete(organization_memberships).where(membership);
      expect(await activeReview(link, runtime)).toBe(false);
    } finally {
      await db
        .insert(organization_memberships)
        .values({ organization_id: orgId, kilo_user_id: userId, role: 'owner' });
    }

    try {
      await db
        .update(agent_configs)
        .set({
          runtime_state: {
            uts_work_grants: { [gitlabRoot]: gitlabRootGrantId },
            uts_work_grant_integrations: { [gitlabRoot]: gitlabIntegrationId },
            uts_work_grant_authorizers: { [gitlabRoot]: 'another-user' },
          },
        })
        .where(config);
      expect(await activeReview(link, runtime)).toBe(false);
    } finally {
      await db
        .update(agent_configs)
        .set({
          runtime_state: {
            uts_work_grants: { [gitlabRoot]: gitlabRootGrantId },
            uts_work_grant_integrations: { [gitlabRoot]: gitlabIntegrationId },
            uts_work_grant_authorizers: { [gitlabRoot]: userId },
          },
        })
        .where(config);
    }
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, userId));
    await db
      .delete(security_analysis_queue)
      .where(eq(security_analysis_queue.owned_by_organization_id, orgId));
    await db.delete(security_findings).where(eq(security_findings.owned_by_organization_id, orgId));
    await db
      .delete(attempts)
      .where(inArray(attempts.code_review_id, [gitlabReviewId, githubReviewId]));
    await db.delete(reviews).where(inArray(reviews.id, [gitlabReviewId, githubReviewId]));
    await db.delete(triggers).where(eq(triggers.organization_id, orgId));
    await db.delete(agent_configs).where(eq(agent_configs.owned_by_organization_id, orgId));
    await db.delete(integrations).where(eq(integrations.owned_by_organization_id, orgId));
    await db.delete(installations).where(eq(installations.id, githubInstallationId));
    await db
      .delete(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, orgId));
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, [userId, botUserId]));
  });
});
