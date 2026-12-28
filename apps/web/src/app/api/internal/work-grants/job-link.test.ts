import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  agent_configs,
  cloud_agent_code_review_attempts as attempts,
  cloud_agent_code_reviews as reviews,
  github_app_installations,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
  security_analysis_queue,
  security_findings,
} from '@kilocode/db/schema';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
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
const personalConfigId = randomUUID();
const personalReviewConfigId = randomUUID();
const personalIntegrationId = randomUUID();
const personalInstallationId = randomUUID();
const personalProviderInstallationId = '4242424222';
const personalFindingId = randomUUID();
const personalReviewId = randomUUID();
const personalReviewAttemptId = randomUUID();
const personalGrantId = randomUUID();
const personalReviewGrantId = randomUUID();
const personalClaimToken = randomUUID();
const personalRoot = `security-config:${personalConfigId}`;
const personalReviewRoot = `review-installation:${personalIntegrationId}`;

/** Installations GitHub no longer grants the repository to, whatever the stored list says. */
const revokedInstallations = new Set<string>();

let userId: string;
let personalUserId: string;
let activeFinding: typeof JobLink.activeFinding;
let activeReview: typeof JobLink.activeReview;

type CapturedQuery = { text: string; params: unknown[] };

function capturePoolQueries() {
  const queries: CapturedQuery[] = [];
  const original = pool.query.bind(pool);
  const spy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
    const [config, values] = args;
    let text = '';
    let params: unknown[] = [];
    if (typeof config === 'string') {
      text = config;
      if (Array.isArray(values)) params = values;
    } else {
      const queryConfig = config as { text?: string; values?: unknown[] } | undefined;
      text = queryConfig?.text ?? '';
      params = Array.isArray(values) ? values : (queryConfig?.values ?? []);
    }
    queries.push({ text, params });
    return (original as unknown as (...a: unknown[]) => unknown)(...args);
  }) as unknown as typeof pool.query);
  return { queries, restore: () => spy.mockRestore() };
}

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
};

async function explainQuery(query: CapturedQuery) {
  const result = await pool.query({
    text: `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query.text}`,
    values: query.params,
  });
  const raw = (result.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const root = (parsed as [{ Plan: PlanNode }])[0].Plan;
  const nodes: PlanNode[] = [];
  const visit = (node: PlanNode) => {
    nodes.push(node);
    node.Plans?.forEach(visit);
  };
  visit(root);
  return nodes;
}

function expectAgentConfigIndexLookup(nodes: PlanNode[], indexName: string) {
  const agentConfigNodes = nodes.filter(node => node['Relation Name'] === 'agent_configs');
  const indexScan = agentConfigNodes.find(node => node['Index Name'] === indexName);
  expect(indexScan).toBeDefined();
  expect(indexScan?.['Node Type']).toMatch(/^Index (Only )?Scan$/);
  expect(indexScan?.['Actual Rows']).toBe(1);
  expect(indexScan?.['Rows Removed by Filter'] ?? 0).toBe(0);
  expect(
    agentConfigNodes.some(
      node => node['Node Type'] === 'Seq Scan' || node['Node Type'] === 'Bitmap Heap Scan'
    )
  ).toBe(false);
}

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

  const personalUser = await insertTestUser();
  personalUserId = personalUser.id;
  await db.insert(github_app_installations).values({
    id: personalInstallationId,
    installation_id: personalProviderInstallationId,
    github_app_type: 'standard',
    lifecycle_state: 'active',
    repositories: [repository],
  });
  await db.insert(platform_integrations).values({
    id: personalIntegrationId,
    owned_by_user_id: personalUserId,
    platform: 'github',
    integration_type: 'app',
    integration_status: 'active',
    platform_installation_id: personalProviderInstallationId,
    github_installation_id: personalInstallationId,
    github_app_type: 'standard',
    github_connection_role: 'workflow',
  });
  await db.insert(agent_configs).values([
    {
      id: personalConfigId,
      owned_by_user_id: personalUserId,
      agent_type: 'security_scan',
      platform: 'github',
      is_enabled: true,
      created_by: personalUserId,
      config: { auto_analysis_enabled: true },
      runtime_state: {
        uts_work_grants: { [personalRoot]: personalGrantId },
        uts_work_grant_integrations: { [personalRoot]: personalIntegrationId },
      },
    },
    {
      id: personalReviewConfigId,
      owned_by_user_id: personalUserId,
      agent_type: 'code_review',
      platform: 'github',
      is_enabled: true,
      created_by: personalUserId,
      runtime_state: { uts_work_grants: { [personalReviewRoot]: personalReviewGrantId } },
    },
  ]);
  await db.insert(security_findings).values({
    id: personalFindingId,
    owned_by_user_id: personalUserId,
    platform_integration_id: personalIntegrationId,
    repo_full_name: repository.full_name,
    raw_data: { github_repository_id: repository.id } as never,
    source: 'dependabot',
    source_id: personalFindingId,
    severity: 'low',
    package_name: 'fixture-package',
    package_ecosystem: 'npm',
    title: 'Fixture personal finding',
    status: 'open',
  });
  await db.insert(security_analysis_queue).values({
    finding_id: personalFindingId,
    owned_by_user_id: personalUserId,
    queue_status: 'pending',
    claim_token: personalClaimToken,
    severity_rank: 1,
    queued_at: new Date().toISOString(),
  });
  await db.insert(reviews).values({
    id: personalReviewId,
    owned_by_user_id: personalUserId,
    owned_by_organization_id: null,
    platform: 'github',
    platform_integration_id: personalIntegrationId,
    provider_repository_id: String(repository.id),
    trigger_source: 'webhook',
    repo_full_name: repository.full_name,
    pr_number: 5001,
    pr_url: 'https://example.test/pull/5001',
    pr_title: 'Fixture personal review',
    pr_author: 'fixture',
    base_ref: 'main',
    head_ref: 'feature/fixture',
    head_sha: 'fixture-sha',
    status: 'queued',
    dispatch_reservation_id: 'fixture-reservation-2',
  });
  await db.insert(attempts).values({
    id: personalReviewAttemptId,
    code_review_id: personalReviewId,
    attempt_number: 1,
    status: 'pending',
  });

  const verifyRepository = jest.mocked(
    (await import('@/lib/integrations/platforms/github/adapter')).verifyGitHubInstallationRepository
  );
  verifyRepository.mockImplementation(
    async candidate =>
      !revokedInstallations.has(candidate.installationId) &&
      ((candidate.integrationId === integrationId &&
        candidate.installationId === providerInstallationId) ||
        (candidate.integrationId === personalIntegrationId &&
          candidate.installationId === personalProviderInstallationId)) &&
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

it('rejects jobs whose repository access was revoked at GitHub after the stored list was synced', async () => {
  const findingLink = {
    root,
    grant_id: grantId,
    org,
    target: `finding:${findingId}:${createHash('sha256').update(claimToken).digest('hex')}`,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  const reviewLink = {
    root: reviewRoot,
    grant_id: reviewGrantId,
    org,
    target: `review-attempt:${reviewAttemptId}`,
    scope: 'cloud-agent-next:review-session.start',
  };
  expect(await activeFinding(findingLink)).toBe(true);
  expect(await activeReview(reviewLink)).toBe(true);

  revokedInstallations.add(providerInstallationId);
  try {
    expect(await activeFinding(findingLink)).toBe(false);
    expect(await activeReview(reviewLink)).toBe(false);
  } finally {
    revokedInstallations.clear();
  }
});

it('rejects suspended, non-app, mismatched app-type, and downgraded GitHub connections', async () => {
  const findingLink = {
    root,
    grant_id: grantId,
    org,
    target: `finding:${findingId}:${createHash('sha256').update(claimToken).digest('hex')}`,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  const reviewLink = {
    root: reviewRoot,
    grant_id: reviewGrantId,
    org,
    target: `review-attempt:${reviewAttemptId}`,
    scope: 'cloud-agent-next:review-session.start',
  };
  const integrationRow = eq(platform_integrations.id, integrationId);
  const installationRow = eq(github_app_installations.id, installationId);

  expect(await activeFinding(findingLink)).toBe(true);
  expect(await activeReview(reviewLink)).toBe(true);

  try {
    await db
      .update(platform_integrations)
      .set({ suspended_at: '2024-01-01T00:00:00Z' })
      .where(integrationRow);
    expect(await activeFinding(findingLink)).toBe(false);
    expect(await activeReview(reviewLink)).toBe(false);

    await db.update(platform_integrations).set({ suspended_at: null }).where(integrationRow);
    await db
      .update(platform_integrations)
      .set({ integration_type: 'oauth', github_connection_role: null })
      .where(integrationRow);
    expect(await activeFinding(findingLink)).toBe(false);
    expect(await activeReview(reviewLink)).toBe(false);

    await db
      .update(platform_integrations)
      .set({ integration_type: 'app', github_connection_role: 'workflow' })
      .where(integrationRow);
    await db.update(platform_integrations).set({ github_app_type: 'lite' }).where(integrationRow);
    expect(await activeFinding(findingLink)).toBe(false);
    expect(await activeReview(reviewLink)).toBe(false);

    await db
      .update(platform_integrations)
      .set({ github_app_type: 'standard' })
      .where(integrationRow);
    await db
      .update(platform_integrations)
      .set({ github_connection_role: 'agent_only' })
      .where(integrationRow);
    expect(await activeFinding(findingLink)).toBe(false);
    expect(await activeReview(reviewLink)).toBe(false);

    await db
      .update(platform_integrations)
      .set({ github_connection_role: 'workflow' })
      .where(integrationRow);
    await db
      .update(github_app_installations)
      .set({ suspended_at: '2024-01-01T00:00:00Z' })
      .where(installationRow);
    expect(await activeFinding(findingLink)).toBe(false);
    expect(await activeReview(reviewLink)).toBe(false);
  } finally {
    await db
      .update(platform_integrations)
      .set({
        suspended_at: null,
        integration_type: 'app',
        github_app_type: 'standard',
        github_connection_role: 'workflow',
      })
      .where(integrationRow);
    await db.update(github_app_installations).set({ suspended_at: null }).where(installationRow);
  }
});

it('enforces runtime organization membership, authorizer matching, and unblocked subjects', async () => {
  const findingLink = {
    root,
    grant_id: grantId,
    org,
    target: `finding:${findingId}:${createHash('sha256').update(claimToken).digest('hex')}`,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  const reviewLink = {
    root: reviewRoot,
    grant_id: reviewGrantId,
    org,
    target: `review-attempt:${reviewAttemptId}`,
    scope: 'cloud-agent-next:review-session.start',
  };
  const findingRuntime = {
    source: {
      scope: 'cloud-agent-next:security-analysis.control' as const,
      grantId,
      rootGrantId: randomUUID(),
      organizationId: org,
      subject: userId,
      target: findingLink.target as `finding:${string}:${string}`,
    },
    cloudAgentSessionId: `workspace_${randomUUID()}` as `workspace_${string}`,
    phase: 'lease' as const,
  };
  const runtime = {
    source: {
      scope: 'cloud-agent-next:review-session.start' as const,
      grantId: reviewGrantId,
      rootGrantId: randomUUID(),
      organizationId: org,
      subject: userId,
      target: reviewLink.target as `review-attempt:${string}`,
    },
    cloudAgentSessionId: `workspace_${randomUUID()}` as `workspace_${string}`,
    phase: 'lease' as const,
  };
  const reviewLinkWithoutRoot = {
    grant_id: reviewGrantId,
    org,
    target: reviewLink.target,
    scope: reviewLink.scope,
  };
  const [reviewConfig] = await db
    .select({ runtime_state: agent_configs.runtime_state })
    .from(agent_configs)
    .where(eq(agent_configs.id, reviewConfigId));
  const reviewConfigRow = eq(agent_configs.id, reviewConfigId);
  const userRow = eq(kilocode_users.id, userId);
  const nonMember = await insertTestUser();
  const nonMemberRuntime = {
    ...runtime,
    source: {
      ...runtime.source,
      subject: nonMember.id,
    },
  };

  expect(await activeReview(reviewLink, runtime)).toBe(true);
  expect(await activeReview(reviewLinkWithoutRoot, runtime)).toBe(true);
  expect(await activeFinding(findingLink, findingRuntime)).toBe(true);
  expect(await activeReview(reviewLink, nonMemberRuntime)).toBe(false);
  expect(
    await activeFinding(findingLink, {
      ...findingRuntime,
      source: { ...findingRuntime.source, subject: nonMember.id },
    })
  ).toBe(false);

  try {
    await db
      .update(agent_configs)
      .set({
        runtime_state: {
          uts_work_grants: { [reviewRoot]: reviewGrantId },
          uts_work_grant_authorizers: { [reviewRoot]: 'another-authorizer' },
        },
      })
      .where(reviewConfigRow);
    expect(await activeReview(reviewLink, runtime)).toBe(false);
    expect(await activeReview(reviewLinkWithoutRoot, runtime)).toBe(false);

    await db
      .update(agent_configs)
      .set({ runtime_state: reviewConfig?.runtime_state ?? {} })
      .where(reviewConfigRow);
    expect(await activeReview(reviewLink, runtime)).toBe(true);
    expect(await activeReview(reviewLinkWithoutRoot, runtime)).toBe(true);

    await db.update(kilocode_users).set({ blocked_at: '2024-01-01T00:00:00Z' }).where(userRow);
    expect(await activeReview(reviewLink, runtime)).toBe(false);
    expect(await activeFinding(findingLink, findingRuntime)).toBe(false);
    await db
      .update(kilocode_users)
      .set({ blocked_at: null, blocked_reason: 'blocked' })
      .where(userRow);
    expect(await activeReview(reviewLink, runtime)).toBe(false);
    expect(await activeFinding(findingLink, findingRuntime)).toBe(false);
  } finally {
    await db
      .update(agent_configs)
      .set({ runtime_state: reviewConfig?.runtime_state ?? {} })
      .where(reviewConfigRow);
    await db.update(kilocode_users).set({ blocked_at: null, blocked_reason: null }).where(userRow);
  }
});

it('enforces unblocked personal owners for findings and reviews with runtime admission', async () => {
  const findingLink = {
    root: personalRoot,
    grant_id: personalGrantId,
    org: null,
    target: `finding:${personalFindingId}:${createHash('sha256').update(personalClaimToken).digest('hex')}`,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  const reviewLink = {
    root: personalReviewRoot,
    grant_id: personalReviewGrantId,
    org: null,
    target: `review-attempt:${personalReviewAttemptId}`,
    scope: 'cloud-agent-next:review-session.resume',
  };
  const findingRuntime = {
    source: {
      scope: 'cloud-agent-next:security-analysis.control' as const,
      grantId: personalGrantId,
      rootGrantId: randomUUID(),
      organizationId: null,
      subject: personalUserId,
      target: findingLink.target as `finding:${string}:${string}`,
    },
    cloudAgentSessionId: `workspace_${randomUUID()}` as `workspace_${string}`,
    phase: 'lease' as const,
  };
  const reviewRuntime = {
    source: {
      scope: 'cloud-agent-next:review-session.resume' as const,
      grantId: personalReviewGrantId,
      rootGrantId: randomUUID(),
      organizationId: null,
      subject: personalUserId,
      target: reviewLink.target as `review-attempt:${string}`,
    },
    cloudAgentSessionId: `workspace_${randomUUID()}` as `workspace_${string}`,
    phase: 'lease' as const,
  };
  const otherUser = await insertTestUser();
  const userRow = eq(kilocode_users.id, personalUserId);

  expect(await activeFinding(findingLink, findingRuntime)).toBe(true);
  expect(await activeReview(reviewLink, reviewRuntime)).toBe(true);
  expect(
    await activeFinding(findingLink, {
      ...findingRuntime,
      source: { ...findingRuntime.source, subject: otherUser.id },
    })
  ).toBe(false);
  expect(
    await activeReview(reviewLink, {
      ...reviewRuntime,
      source: { ...reviewRuntime.source, subject: otherUser.id },
    })
  ).toBe(false);

  try {
    await db.update(kilocode_users).set({ blocked_at: '2024-01-01T00:00:00Z' }).where(userRow);
    expect(await activeFinding(findingLink, findingRuntime)).toBe(false);
    expect(await activeReview(reviewLink, reviewRuntime)).toBe(false);
    await db
      .update(kilocode_users)
      .set({ blocked_at: null, blocked_reason: 'blocked' })
      .where(userRow);
    expect(await activeFinding(findingLink, findingRuntime)).toBe(false);
    expect(await activeReview(reviewLink, reviewRuntime)).toBe(false);
  } finally {
    await db.update(kilocode_users).set({ blocked_at: null, blocked_reason: null }).where(userRow);
  }
});

it('plans unique agent_configs index lookups for findings and reviews', async () => {
  const runId = randomUUID();
  await db.execute(sql`
    INSERT INTO kilocode_users (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id)
    SELECT 'bulk-' || ${runId} || '-' || g, 'bulk-' || g || '-' || ${runId} || '@example.test',
      'bulk', 'https://example.test/avatar.png', 'cus_' || ${runId} || '_' || g
    FROM generate_series(1, 400) AS g
  `);
  await db.execute(sql`
    INSERT INTO agent_configs (id, owned_by_user_id, agent_type, platform, is_enabled, created_by, config, runtime_state)
    SELECT gen_random_uuid(), 'bulk-' || ${runId} || '-' || g, t.agent_type, 'github', true, 'bulk',
      '{}'::jsonb, '{}'::jsonb
    FROM generate_series(1, 400) AS g
    CROSS JOIN (VALUES ('security_scan'), ('code_review')) AS t(agent_type)
  `);
  await db.execute(sql`
    WITH created AS (
      INSERT INTO organizations (id, name)
      SELECT gen_random_uuid(), 'bulk-org-' || ${runId} || '-' || g
      FROM generate_series(1, 400) AS g
      RETURNING id
    )
    INSERT INTO agent_configs (id, owned_by_organization_id, agent_type, platform, is_enabled, created_by, config, runtime_state)
    SELECT gen_random_uuid(), created.id, t.agent_type, 'github', true, 'bulk', '{}'::jsonb, '{}'::jsonb
    FROM created
    CROSS JOIN (VALUES ('security_scan'), ('code_review')) AS t(agent_type)
  `);
  await db.execute(sql.raw('ANALYZE agent_configs'));

  const orgFindingLink = {
    grant_id: grantId,
    org,
    target: `finding:${findingId}:${createHash('sha256').update(claimToken).digest('hex')}`,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  const personalFindingLink = {
    grant_id: personalGrantId,
    org: null,
    target: `finding:${personalFindingId}:${createHash('sha256').update(personalClaimToken).digest('hex')}`,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  const orgReviewLink = {
    grant_id: reviewGrantId,
    org,
    target: `review-attempt:${reviewAttemptId}`,
    scope: 'cloud-agent-next:review-session.start',
  };
  const personalReviewLink = {
    grant_id: personalReviewGrantId,
    org: null,
    target: `review-attempt:${personalReviewAttemptId}`,
    scope: 'cloud-agent-next:review-session.start',
  };

  const cases: { queryText: string; indexName: string; run: () => Promise<boolean> }[] = [
    {
      queryText: 'from "security_findings"',
      indexName: 'UQ_agent_configs_org_agent_platform',
      run: () => activeFinding(orgFindingLink),
    },
    {
      queryText: 'from "security_findings"',
      indexName: 'UQ_agent_configs_user_agent_platform',
      run: () => activeFinding(personalFindingLink),
    },
    {
      queryText: 'from "cloud_agent_code_review_attempts"',
      indexName: 'UQ_agent_configs_org_agent_platform',
      run: () => activeReview(orgReviewLink),
    },
    {
      queryText: 'from "cloud_agent_code_review_attempts"',
      indexName: 'UQ_agent_configs_user_agent_platform',
      run: () => activeReview(personalReviewLink),
    },
  ];

  for (const testCase of cases) {
    const capture = capturePoolQueries();
    try {
      expect(await testCase.run()).toBe(true);
    } finally {
      capture.restore();
    }
    const lookup = capture.queries.find(query => query.text.includes(testCase.queryText));
    expect(lookup).toBeDefined();
    const plan = await explainQuery(lookup!);
    expectAgentConfigIndexLookup(plan, testCase.indexName);
  }
});

it('rejects cross-owner agent configs for personal findings and reviews', async () => {
  const otherUser = await insertTestUser();
  const findingLink = {
    root: personalRoot,
    grant_id: personalGrantId,
    org: null,
    target: `finding:${personalFindingId}:${createHash('sha256').update(personalClaimToken).digest('hex')}`,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  const reviewLink = {
    root: personalReviewRoot,
    grant_id: personalReviewGrantId,
    org: null,
    target: `review-attempt:${personalReviewAttemptId}`,
    scope: 'cloud-agent-next:review-session.start',
  };
  const configRow = eq(agent_configs.id, personalConfigId);
  const reviewConfigRow = eq(agent_configs.id, personalReviewConfigId);

  expect(await activeFinding(findingLink)).toBe(true);
  expect(await activeReview(reviewLink)).toBe(true);
  try {
    await db.update(agent_configs).set({ owned_by_user_id: otherUser.id }).where(configRow);
    expect(await activeFinding(findingLink)).toBe(false);
    await db.update(agent_configs).set({ owned_by_user_id: otherUser.id }).where(reviewConfigRow);
    expect(await activeReview(reviewLink)).toBe(false);
  } finally {
    await db.update(agent_configs).set({ owned_by_user_id: personalUserId }).where(configRow);
    await db.update(agent_configs).set({ owned_by_user_id: personalUserId }).where(reviewConfigRow);
  }
  expect(await activeFinding(findingLink)).toBe(true);
  expect(await activeReview(reviewLink)).toBe(true);
});

it('admits runtime subjects only for the oldest unblocked owner with member fallback', async () => {
  const findingLink = {
    root,
    grant_id: grantId,
    org,
    target: `finding:${findingId}:${createHash('sha256').update(claimToken).digest('hex')}`,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  const runtimeFor = (subject: string) => ({
    source: {
      scope: 'cloud-agent-next:security-analysis.control' as const,
      grantId,
      rootGrantId: randomUUID(),
      organizationId: org,
      subject,
      target: findingLink.target as `finding:${string}:${string}`,
    },
    cloudAgentSessionId: `workspace_${randomUUID()}` as `workspace_${string}`,
    phase: 'lease' as const,
  });
  const olderOwner = await insertTestUser({ created_at: '2022-01-01T00:00:00Z' });
  const newerOwner = await insertTestUser({ created_at: '2023-01-01T00:00:00Z' });
  const oldestMember = await insertTestUser({ created_at: '2021-01-01T00:00:00Z' });
  const addedUserIds = [olderOwner.id, newerOwner.id, oldestMember.id];
  await db.insert(organization_memberships).values([
    { organization_id: org, kilo_user_id: olderOwner.id, role: 'owner' },
    { organization_id: org, kilo_user_id: newerOwner.id, role: 'owner' },
    { organization_id: org, kilo_user_id: oldestMember.id, role: 'member' },
  ]);

  try {
    expect(await activeFinding(findingLink, runtimeFor(olderOwner.id))).toBe(true);
    expect(await activeFinding(findingLink, runtimeFor(newerOwner.id))).toBe(false);
    expect(await activeFinding(findingLink, runtimeFor(oldestMember.id))).toBe(false);
    expect(await activeFinding(findingLink, runtimeFor(userId))).toBe(false);

    await db
      .update(kilocode_users)
      .set({ blocked_at: '2024-01-01T00:00:00Z' })
      .where(inArray(kilocode_users.id, [olderOwner.id, newerOwner.id, userId]));
    expect(await activeFinding(findingLink, runtimeFor(oldestMember.id))).toBe(true);
    expect(await activeFinding(findingLink, runtimeFor(olderOwner.id))).toBe(false);

    await db
      .update(kilocode_users)
      .set({ blocked_at: '2024-01-01T00:00:00Z' })
      .where(eq(kilocode_users.id, oldestMember.id));
    expect(await activeFinding(findingLink, runtimeFor(oldestMember.id))).toBe(false);
  } finally {
    await db
      .update(kilocode_users)
      .set({ blocked_at: null })
      .where(inArray(kilocode_users.id, [olderOwner.id, newerOwner.id, userId, oldestMember.id]));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.kilo_user_id, addedUserIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, addedUserIds));
  }
});
