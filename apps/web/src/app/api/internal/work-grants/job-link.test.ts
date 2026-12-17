import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import { eq } from 'drizzle-orm';
import {
  agent_configs,
  cloud_agent_code_review_attempts as attempts,
  cloud_agent_code_reviews as reviews,
  github_app_installations,
  organization_memberships,
  organizations,
  platform_integrations,
  security_analysis_queue,
  security_findings,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as JobLink from './job-link';

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  verifyGitHubInstallationRepository: jest.fn(),
}));

const org = randomUUID();
const configId = randomUUID();
const reviewConfigId = randomUUID();
const integrationId = randomUUID();
const installationId = randomUUID();
const providerInstallationId = '4242424111';
const findingId = randomUUID();
const reviewId = randomUUID();
const reviewAttemptId = randomUUID();
const grantId = randomUUID();
const reviewGrantId = randomUUID();
const claimToken = randomUUID();
const root = `security-config:${configId}`;
const reviewRoot = `review-installation:${integrationId}`;
const repository = { id: 64431, full_name: 'fixture/repo', name: 'repo', private: true };

let userId: string;
let activeFinding: typeof JobLink.activeFinding;
let activeReview: typeof JobLink.activeReview;

beforeAll(async () => {
  const user = await insertTestUser();
  userId = user.id;
  await db.insert(organizations).values({ id: org, name: 'Work grant job link fixture' });
  await db
    .insert(organization_memberships)
    .values({ organization_id: org, kilo_user_id: userId, role: 'owner' });
  await db.insert(github_app_installations).values({
    id: installationId,
    installation_id: providerInstallationId,
    github_app_type: 'standard',
    lifecycle_state: 'active',
    repositories: [repository],
  });
  await db.insert(platform_integrations).values({
    id: integrationId,
    owned_by_organization_id: org,
    platform: 'github',
    integration_type: 'app',
    integration_status: 'active',
    platform_installation_id: providerInstallationId,
    github_installation_id: installationId,
    github_app_type: 'standard',
    github_connection_role: 'workflow',
  });
  await db.insert(agent_configs).values([
    {
      id: configId,
      owned_by_organization_id: org,
      agent_type: 'security_scan',
      platform: 'github',
      is_enabled: true,
      created_by: userId,
      config: { auto_analysis_enabled: true },
      runtime_state: {
        uts_work_grants: { [root]: grantId },
        uts_work_grant_integrations: { [root]: integrationId },
      },
    },
    {
      id: reviewConfigId,
      owned_by_organization_id: org,
      agent_type: 'code_review',
      platform: 'github',
      is_enabled: true,
      created_by: userId,
      runtime_state: { uts_work_grants: { [reviewRoot]: reviewGrantId } },
    },
  ]);
  await db.insert(security_findings).values({
    id: findingId,
    owned_by_organization_id: org,
    platform_integration_id: integrationId,
    repo_full_name: repository.full_name,
    raw_data: { github_repository_id: repository.id } as never,
    source: 'dependabot',
    source_id: findingId,
    severity: 'low',
    package_name: 'fixture-package',
    package_ecosystem: 'npm',
    title: 'Fixture finding',
    status: 'open',
  });
  await db.insert(security_analysis_queue).values({
    finding_id: findingId,
    owned_by_organization_id: org,
    queue_status: 'pending',
    claim_token: claimToken,
    severity_rank: 1,
    queued_at: new Date().toISOString(),
  });
  await db.insert(reviews).values({
    id: reviewId,
    owned_by_user_id: null,
    owned_by_organization_id: org,
    platform: 'github',
    platform_integration_id: integrationId,
    provider_repository_id: String(repository.id),
    trigger_source: 'webhook',
    repo_full_name: repository.full_name,
    pr_number: 5000,
    pr_url: 'https://example.test/pull/5000',
    pr_title: 'Fixture review',
    pr_author: 'fixture',
    base_ref: 'main',
    head_ref: 'feature/fixture',
    head_sha: 'fixture-sha',
    status: 'queued',
    dispatch_reservation_id: 'fixture-reservation',
  });
  await db.insert(attempts).values({
    id: reviewAttemptId,
    code_review_id: reviewId,
    attempt_number: 1,
    status: 'pending',
  });
  const verifyRepository = jest.mocked(
    (await import('@/lib/integrations/platforms/github/adapter')).verifyGitHubInstallationRepository
  );
  verifyRepository.mockImplementation(
    async candidate =>
      candidate.integrationId === integrationId &&
      candidate.installationId === providerInstallationId &&
      candidate.repositoryId === repository.id &&
      candidate.repositoryFullName === repository.full_name
  );
  ({ activeFinding, activeReview } = await import('./job-link'));
});

afterAll(() => {
  jest.restoreAllMocks();
});

it('rejects findings and reviews for soft-deleted organizations with and without runtime admission', async () => {
  const findingLink = {
    root,
    grant_id: grantId,
    org,
    target: `finding:${findingId}:${createHash('sha256').update(claimToken).digest('hex')}`,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  const runtime = {
    source: {
      scope: 'cloud-agent-next:security-analysis.control' as const,
      grantId,
      rootGrantId: randomUUID(),
      organizationId: org,
      subject: userId,
      target: findingLink.target,
    },
    cloudAgentSessionId: `workspace_${randomUUID()}` as `workspace_${string}`,
    phase: 'lease' as const,
  };
  const reviewLink = {
    root: reviewRoot,
    grant_id: reviewGrantId,
    org,
    target: `review-attempt:${reviewAttemptId}`,
    scope: 'cloud-agent-next:review-session.start',
  };

  expect(await activeFinding(findingLink)).toBe(true);
  expect(await activeFinding(findingLink, runtime)).toBe(true);
  expect(await activeReview(reviewLink)).toBe(true);

  const orgRow = eq(organizations.id, org);
  try {
    await db.update(organizations).set({ deleted_at: '2024-01-01T00:00:00Z' }).where(orgRow);
    expect(await activeFinding(findingLink)).toBe(false);
    expect(await activeFinding(findingLink, runtime)).toBe(false);
    expect(await activeReview(reviewLink)).toBe(false);
  } finally {
    await db.update(organizations).set({ deleted_at: null }).where(orgRow);
  }
});
