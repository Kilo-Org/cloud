import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, jest } from '@jest/globals';
import {
  cloud_agent_webhook_triggers as triggers,
  organization_memberships,
} from '@kilocode/db/schema';
import {
  automationWorkspaceId,
  UTS_AUTOMATION_RUNTIME_ADMISSION_PATH,
  UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
  UTS_WORK_GRANT_LINK_SCOPE,
  type AutomationRuntimeSource,
} from '@kilocode/uts-contracts';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';

const mockVerifyServiceToken = jest.fn<() => Promise<{ ok: true; grant: { scope: string } }>>(
  async () => ({ ok: true, grant: { scope: UTS_WORK_GRANT_LINK_SCOPE } })
);
const mockFindUserById = jest.fn(
  async (
    id: string
  ): Promise<{
    id: string;
    is_bot: boolean;
    blocked_at: string | null;
    blocked_reason: string | null;
  }> => ({
    id,
    is_bot: id.startsWith('bot-webhook-'),
    blocked_at: null,
    blocked_reason: null,
  })
);
const mockGetBalanceAndOrgSettings = jest.fn(async () => ({ balance: 10 }));
const mockIsGatewayModelAvailable = jest.fn<(...args: unknown[]) => Promise<boolean>>(
  async () => true
);
const mockComputeBalanceCheckEligibility = jest.fn<
  (
    ...args: unknown[]
  ) => Promise<{ isFree: boolean; hasUserByokAvailable: boolean; reconnectRequired?: string }>
>(async () => ({ isFree: false, hasUserByokAvailable: false }));
type WorkerTriggerConfig = {
  isActive: boolean;
  executionUserId: string | null;
  targetType: 'cloud_agent' | 'cloud_agent_chat';
  githubRepo: string | null;
  cloudAgentSessionId?: string | null;
};
type WorkerTriggerResult =
  | { found: true; config: WorkerTriggerConfig }
  | { found: false }
  | { found: 'error'; error: string; status: number };

const defaultWorkerConfig: WorkerTriggerConfig = {
  isActive: true,
  executionUserId: null,
  targetType: 'cloud_agent',
  githubRepo: 'acme/repo',
};

const mockGetWorkerTrigger = jest.fn<(...args: unknown[]) => Promise<WorkerTriggerResult>>(
  async () => ({
    found: true,
    config: { ...defaultWorkerConfig },
  })
);

const mockWebStsDeployment = jest.fn<() => Promise<{ origin: string } | null>>(async () => ({
  origin: 'https://example.test',
}));
jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: () => mockWebStsDeployment(),
  verifyServiceToken: () => mockVerifyServiceToken(),
}));
jest.mock('../job-link', () => ({ activeFinding: jest.fn(), activeReview: jest.fn() }));
jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  getWorkerTrigger: (...args: unknown[]) => mockGetWorkerTrigger(...args),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (id: string) => mockFindUserById(id),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getBalanceAndOrgSettings: () => mockGetBalanceAndOrgSettings(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/model-validation', () => ({
  isGatewayModelAvailable: (...args: unknown[]) => mockIsGatewayModelAvailable(...args),
}));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: (...args: unknown[]) =>
    mockComputeBalanceCheckEligibility(...args),
}));

const ORIGIN = 'https://example.test';

beforeEach(() => {
  mockVerifyServiceToken.mockResolvedValue({
    ok: true,
    grant: { scope: UTS_WORK_GRANT_LINK_SCOPE },
  });
  mockFindUserById.mockImplementation(async (id: string) => ({
    id,
    is_bot: id.startsWith('bot-webhook-'),
    blocked_at: null,
    blocked_reason: null,
  }));
  mockGetBalanceAndOrgSettings.mockResolvedValue({ balance: 10 });
  mockIsGatewayModelAvailable.mockReset();
  mockIsGatewayModelAvailable.mockResolvedValue(true);
  mockComputeBalanceCheckEligibility.mockReset();
  mockComputeBalanceCheckEligibility.mockResolvedValue({
    isFree: false,
    hasUserByokAvailable: false,
  });
  mockWebStsDeployment.mockReset();
  mockWebStsDeployment.mockResolvedValue({ origin: 'https://example.test' });
  mockGetWorkerTrigger.mockReset();
  mockGetWorkerTrigger.mockResolvedValue({
    found: true,
    config: { ...defaultWorkerConfig },
  });
});

async function postAdmission(
  body: unknown,
  signal?: AbortSignal,
  extraHeaders: Record<string, string> = {}
) {
  const { POST } = await import('./route');
  return POST(
    new Request(`${ORIGIN}${UTS_AUTOMATION_RUNTIME_ADMISSION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })
  );
}

function lastWorkerSignal(): AbortSignal | undefined {
  const call = mockGetWorkerTrigger.mock.calls.at(-1);
  return (call?.[3] as { signal?: AbortSignal } | undefined)?.signal;
}

function authorizeRuntimeAdmission() {
  mockVerifyServiceToken.mockResolvedValue({
    ok: true,
    grant: { scope: UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE },
  });
}

function personalSource(userId: string, triggerId: string): AutomationRuntimeSource {
  return {
    scope: 'cloud-agent-next:webhook.personal.execute',
    grantId: randomUUID(),
    subject: userId,
    organizationId: null,
    requestId: randomUUID(),
    target: `user/${userId}/${triggerId}`,
  };
}

function organizationSource(
  organizationId: string,
  subject: string,
  triggerId: string,
  scope:
    | 'cloud-agent-next:webhook.creator.execute'
    | 'cloud-agent-next:webhook.org-bot.execute' = 'cloud-agent-next:webhook.creator.execute'
): AutomationRuntimeSource {
  return {
    scope,
    grantId: randomUUID(),
    subject,
    organizationId,
    requestId: randomUUID(),
    target: `org/${organizationId}/${triggerId}`,
  };
}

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
  'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Rows'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
};

async function explainLookup(query: CapturedQuery) {
  const result = await pool.query({
    text: `EXPLAIN (ANALYZE, FORMAT JSON) ${query.text}`,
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

function expectUniqueIndexLookup(
  nodes: PlanNode[],
  { indexName, ownerColumn }: { indexName: string; ownerColumn: string }
) {
  const indexScan = nodes.find(node => node['Index Name'] === indexName);
  expect(indexScan).toBeDefined();
  expect(indexScan?.['Node Type']).toMatch(/^Index (Only )?Scan$/);
  expect(indexScan?.['Index Cond']).toContain(ownerColumn);
  expect(indexScan?.['Index Cond']).toContain('trigger_id');
  expect(indexScan?.['Actual Rows']).toBe(1);
  expect(indexScan?.['Rows Removed by Filter'] ?? 0).toBe(0);
  expect(nodes.some(node => node['Node Type'] === 'Seq Scan')).toBe(false);
  expect(nodes.some(node => node['Node Type'] === 'Bitmap Heap Scan')).toBe(false);
}

it.each([
  { active: true, status: 204 },
  { active: false, status: 403 },
])(
  'returns $status for a security-analysis lease when the finding is active=$active',
  async ({ active, status }) => {
    // Load the route and collaborator only after Jest registers their mocks.
    const { activeFinding } = await import('../job-link');
    const { POST } = await import('./route');
    jest.mocked(activeFinding).mockResolvedValueOnce(active);
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      `security-analysis-${randomUUID()}`,
      owner.id,
      0
    );
    const source = {
      scope: 'cloud-agent-next:security-analysis.control',
      grantId: '00000000-0000-4000-8000-000000000001',
      rootGrantId: '00000000-0000-4000-8000-000000000002',
      organizationId: organization.id,
      subject: owner.id,
      target: `finding:00000000-0000-4000-8000-000000000004:${'a'.repeat(64)}`,
    } satisfies AutomationRuntimeSource;
    const response = await POST(
      new Request(`http://localhost:3000${UTS_AUTOMATION_RUNTIME_ADMISSION_PATH}`, {
        method: 'POST',
        body: JSON.stringify({
          source,
          phase: 'lease',
          cloudAgentSessionId: await automationWorkspaceId(source),
        }),
      })
    );
    expect(response.status).toBe(status);
  }
);

it('admits a personal webhook trigger for an OAuth user ID containing a slash and uses the user/trigger unique index', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/provider-${randomUUID()}`;
  await insertTestUser({ id: userId });
  await db.execute(sql`
    INSERT INTO cloud_agent_webhook_triggers (trigger_id, user_id, github_repo, is_active)
    SELECT 'bulk-' || g, ${userId}, 'acme/repo', true FROM generate_series(1, 2000) AS g
  `);
  await db.execute(sql.raw('ANALYZE cloud_agent_webhook_triggers'));
  const source = personalSource(userId, 'bulk-1500');
  const capture = capturePoolQueries();
  const response = await postAdmission({
    source,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(source),
    repository: { platform: 'github', identity: 'acme/repo' },
  }).finally(() => capture.restore());
  expect(response.status).toBe(204);
  const lookup = capture.queries.find(query =>
    query.text.includes('from "cloud_agent_webhook_triggers"')
  );
  expect(lookup).toBeDefined();
  const plan = await explainLookup(lookup!);
  expectUniqueIndexLookup(plan, {
    indexName: 'UQ_cloud_agent_webhook_triggers_user_trigger',
    ownerColumn: 'user_id',
  });
});

it('admits creator and org-bot webhook triggers with the organization/trigger unique index', async () => {
  authorizeRuntimeAdmission();
  const owner = await insertTestUser();
  const organization = await createTestOrganization(`automation-org-${randomUUID()}`, owner.id, 0);
  await db.execute(sql`
    INSERT INTO cloud_agent_webhook_triggers (trigger_id, organization_id, github_repo, is_active)
    SELECT 'bulk-' || g, ${organization.id}, 'acme/repo', true FROM generate_series(1, 2000) AS g
  `);
  await db.execute(sql.raw('ANALYZE cloud_agent_webhook_triggers'));

  const creator = organizationSource(organization.id, owner.id, 'bulk-1500');
  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig, executionUserId: owner.id },
  });
  const creatorCapture = capturePoolQueries();
  const creatorResponse = await postAdmission({
    source: creator,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(creator),
    repository: { platform: 'github', identity: 'acme/repo' },
  }).finally(() => creatorCapture.restore());
  expect(creatorResponse.status).toBe(204);

  const botSubject = `bot-webhook-${organization.id}`;
  await db.insert(organization_memberships).values({
    organization_id: organization.id,
    kilo_user_id: botSubject,
    role: 'member',
  });
  const bot = organizationSource(
    organization.id,
    botSubject,
    'bulk-1500',
    'cloud-agent-next:webhook.org-bot.execute'
  );
  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig },
  });
  const botResponse = await postAdmission({
    source: bot,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(bot),
    repository: { platform: 'github', identity: 'acme/repo' },
  });
  expect(botResponse.status).toBe(204);

  const lookup = creatorCapture.queries.find(query =>
    query.text.includes('from "cloud_agent_webhook_triggers"')
  );
  expect(lookup).toBeDefined();
  const plan = await explainLookup(lookup!);
  expectUniqueIndexLookup(plan, {
    indexName: 'UQ_cloud_agent_webhook_triggers_org_trigger',
    ownerColumn: 'organization_id',
  });
});

it('continues a cloud_agent_chat webhook trigger only when the workspace differs from the source', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/chat-${randomUUID()}`;
  await insertTestUser({ id: userId });
  const chatSessionId = `workspace_${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: 'chat-trigger',
    user_id: userId,
    target_type: 'cloud_agent_chat',
    cloud_agent_session_id: chatSessionId,
    is_active: true,
  });
  const source = personalSource(userId, 'chat-trigger');
  mockGetWorkerTrigger.mockResolvedValue({
    found: true,
    config: {
      ...defaultWorkerConfig,
      githubRepo: null,
      targetType: 'cloud_agent_chat',
      cloudAgentSessionId: chatSessionId,
    },
  });

  const continueResponse = await postAdmission({
    source,
    phase: 'continue',
    cloudAgentSessionId: chatSessionId,
  });
  expect(continueResponse.status).toBe(204);

  const workspaceResponse = await postAdmission({
    source,
    phase: 'continue',
    cloudAgentSessionId: await automationWorkspaceId(source),
  });
  expect(workspaceResponse.status).toBe(403);
});

it('rejects inactive, mismatched, cross-owner, and non-github webhook triggers', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/scope-${randomUUID()}`;
  await insertTestUser({ id: userId });
  await db.insert(triggers).values([
    {
      trigger_id: 'active-trigger',
      user_id: userId,
      target_type: 'cloud_agent',
      github_repo: 'acme/repo',
      is_active: true,
    },
    {
      trigger_id: 'inactive-trigger',
      user_id: userId,
      target_type: 'cloud_agent',
      github_repo: 'acme/repo',
      is_active: false,
    },
  ]);

  const prepare = async (
    source: AutomationRuntimeSource,
    repository = { platform: 'github', identity: 'acme/repo' }
  ) =>
    postAdmission({
      source,
      phase: 'prepare',
      cloudAgentSessionId: await automationWorkspaceId(source),
      repository,
    });

  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig, isActive: false },
  });
  const inactive = await prepare(personalSource(userId, 'inactive-trigger'));
  expect(inactive.status).toBe(403);
  const mismatched = await prepare(personalSource(userId, 'missing-trigger'));
  expect(mismatched.status).toBe(403);
  const crossOwner = await prepare(personalSource(`oauth/other-${randomUUID()}`, 'active-trigger'));
  expect(crossOwner.status).toBe(403);
  const nonGithub = await prepare(personalSource(userId, 'active-trigger'), {
    platform: 'gitlab',
    identity: 'acme/repo',
  });
  expect(nonGithub.status).toBe(403);
});

it('treats PostgreSQL projection drift as non-authoritative during admission', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/drift-${randomUUID()}`;
  await insertTestUser({ id: userId });
  await db.insert(triggers).values({
    trigger_id: 'drift-trigger',
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, 'drift-trigger');
  const prepare = async () =>
    postAdmission({
      source,
      phase: 'prepare',
      cloudAgentSessionId: await automationWorkspaceId(source),
      repository: { platform: 'github', identity: 'acme/repo' },
    });

  for (const config of [
    { ...defaultWorkerConfig, isActive: false },
    { ...defaultWorkerConfig, targetType: 'cloud_agent_chat' as const },
    { ...defaultWorkerConfig, githubRepo: 'other/repo' },
    { ...defaultWorkerConfig, executionUserId: 'someone-else' },
  ]) {
    mockGetWorkerTrigger.mockResolvedValueOnce({ found: true, config });
    expect((await prepare()).status).toBe(403);
  }
  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig },
  });
  expect((await prepare()).status).toBe(204);
});

it('rejects missing or blocked payers before the early 204 return', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/payer-${randomUUID()}`;
  await insertTestUser({ id: userId });
  await db.insert(triggers).values({
    trigger_id: 'payer-trigger',
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, 'payer-trigger');
  const body = {
    source,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(source),
    repository: { platform: 'github', identity: 'acme/repo' },
  };

  mockFindUserById.mockResolvedValueOnce(null as never);
  expect((await postAdmission(body)).status).toBe(403);

  mockFindUserById.mockResolvedValueOnce({
    id: userId,
    is_bot: false,
    blocked_at: '2024-01-01T00:00:00.000Z',
    blocked_reason: null,
  });
  expect((await postAdmission(body)).status).toBe(403);

  mockFindUserById.mockResolvedValueOnce({
    id: userId,
    is_bot: false,
    blocked_at: null,
    blocked_reason: 'deleted',
  });
  expect((await postAdmission(body)).status).toBe(403);
});

it('rejects deleted organizations, non-members, and mismatched creator bindings before 204', async () => {
  authorizeRuntimeAdmission();
  const owner = await insertTestUser();
  const organization = await createTestOrganization(`binding-org-${randomUUID()}`, owner.id, 0);
  await db.insert(triggers).values({
    trigger_id: 'org-trigger',
    organization_id: organization.id,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = organizationSource(organization.id, owner.id, 'org-trigger');
  const body = {
    source,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(source),
    repository: { platform: 'github', identity: 'acme/repo' },
  };

  try {
    await db.execute(
      sql`UPDATE organizations SET deleted_at = '2024-01-01T00:00:00Z' WHERE id = ${organization.id}`
    );
    expect((await postAdmission(body)).status).toBe(403);
  } finally {
    await db.execute(sql`UPDATE organizations SET deleted_at = NULL WHERE id = ${organization.id}`);
  }

  const nonMember = organizationSource(
    organization.id,
    `non-member-${randomUUID()}`,
    'org-trigger'
  );
  expect(
    (
      await postAdmission({
        ...body,
        source: nonMember,
        cloudAgentSessionId: await automationWorkspaceId(nonMember),
      })
    ).status
  ).toBe(403);
  expect(lastWorkerSignal()?.aborted).toBe(true);

  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig, executionUserId: 'someone-else' },
  });
  expect((await postAdmission(body)).status).toBe(403);

  mockGetWorkerTrigger.mockResolvedValueOnce({ found: false });
  expect((await postAdmission(body)).status).toBe(403);

  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig, executionUserId: owner.id, isActive: false },
  });
  expect((await postAdmission(body)).status).toBe(403);

  mockGetWorkerTrigger.mockResolvedValueOnce({ found: 'error', error: 'unavailable', status: 500 });
  expect((await postAdmission(body)).status).toBe(503);

  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig, executionUserId: owner.id },
  });
  expect((await postAdmission(body)).status).toBe(204);
});

it('enforces org-bot identity, execution binding, and rejects cloud_agent_chat continuations', async () => {
  authorizeRuntimeAdmission();
  const owner = await insertTestUser();
  const organization = await createTestOrganization(`bot-org-${randomUUID()}`, owner.id, 0);
  const botSubject = `bot-webhook-${organization.id}`;
  await db.insert(organization_memberships).values({
    organization_id: organization.id,
    kilo_user_id: botSubject,
    role: 'member',
  });
  const chatSessionId = `workspace_${randomUUID()}`;
  await db.insert(triggers).values([
    {
      trigger_id: 'bot-trigger',
      organization_id: organization.id,
      target_type: 'cloud_agent',
      github_repo: 'acme/repo',
      is_active: true,
    },
    {
      trigger_id: 'bot-chat-trigger',
      organization_id: organization.id,
      target_type: 'cloud_agent_chat',
      cloud_agent_session_id: chatSessionId,
      is_active: true,
    },
  ]);
  const source = organizationSource(
    organization.id,
    botSubject,
    'bot-trigger',
    'cloud-agent-next:webhook.org-bot.execute'
  );
  const body = {
    source,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(source),
    repository: { platform: 'github', identity: 'acme/repo' },
  };

  mockFindUserById.mockResolvedValueOnce({
    id: botSubject,
    is_bot: false,
    blocked_at: null,
    blocked_reason: null,
  });
  expect((await postAdmission(body)).status).toBe(403);

  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig, executionUserId: botSubject },
  });
  expect((await postAdmission(body)).status).toBe(403);

  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig },
  });
  expect((await postAdmission(body)).status).toBe(204);

  const chatSource = organizationSource(
    organization.id,
    botSubject,
    'bot-chat-trigger',
    'cloud-agent-next:webhook.org-bot.execute'
  );
  expect(
    (
      await postAdmission({
        source: chatSource,
        phase: 'continue',
        cloudAgentSessionId: chatSessionId,
      })
    ).status
  ).toBe(403);
});

it('rejects missing or blocked payers, deleted organizations, non-members, and disallowed roles on lease, renew, and health before 204', async () => {
  const { activeFinding, activeReview } = await import('../job-link');
  const owner = await insertTestUser();
  const organization = await createTestOrganization(`early-phase-org-${randomUUID()}`, owner.id, 0);
  const securitySource = {
    scope: 'cloud-agent-next:security-analysis.control',
    grantId: randomUUID(),
    rootGrantId: randomUUID(),
    organizationId: organization.id,
    subject: owner.id,
    target: `finding:${randomUUID()}:${'a'.repeat(64)}`,
  } satisfies AutomationRuntimeSource;
  const reviewSource = {
    scope: 'cloud-agent-next:review-session.resume',
    grantId: randomUUID(),
    rootGrantId: randomUUID(),
    organizationId: organization.id,
    subject: owner.id,
    target: `review-attempt:${randomUUID()}`,
  } satisfies AutomationRuntimeSource;
  jest.mocked(activeFinding).mockResolvedValue(true);
  jest.mocked(activeReview).mockResolvedValue(true);
  const organizationRow = sql`organizations.id = ${organization.id}`;
  const ownerMembership = sql`organization_memberships.organization_id = ${organization.id} AND organization_memberships.kilo_user_id = ${owner.id}`;

  for (const phase of ['lease', 'renew'] as const) {
    const body = {
      source: securitySource,
      phase,
      cloudAgentSessionId: await automationWorkspaceId(securitySource),
    };
    expect((await postAdmission(body)).status).toBe(204);

    mockFindUserById.mockResolvedValueOnce(null as never);
    expect((await postAdmission(body)).status).toBe(403);

    mockFindUserById.mockResolvedValueOnce({
      id: owner.id,
      is_bot: false,
      blocked_at: '2024-01-01T00:00:00.000Z',
      blocked_reason: null,
    });
    expect((await postAdmission(body)).status).toBe(403);

    try {
      await db.execute(
        sql`UPDATE organizations SET deleted_at = '2024-01-01T00:00:00Z' WHERE ${organizationRow}`
      );
      expect((await postAdmission(body)).status).toBe(403);
    } finally {
      await db.execute(sql`UPDATE organizations SET deleted_at = NULL WHERE ${organizationRow}`);
    }

    const nonMember = { ...securitySource, subject: `non-member-${randomUUID()}` };
    expect((await postAdmission({ ...body, source: nonMember })).status).toBe(403);

    try {
      await db.execute(
        sql`UPDATE organization_memberships SET role = 'admin' WHERE ${ownerMembership}`
      );
      expect((await postAdmission(body)).status).toBe(403);
    } finally {
      await db.execute(
        sql`UPDATE organization_memberships SET role = 'owner' WHERE ${ownerMembership}`
      );
    }
  }

  authorizeRuntimeAdmission();
  const healthBody = {
    source: reviewSource,
    phase: 'health',
    cloudAgentSessionId: await automationWorkspaceId(reviewSource),
  };
  expect((await postAdmission(healthBody)).status).toBe(204);

  mockFindUserById.mockResolvedValueOnce({
    id: owner.id,
    is_bot: false,
    blocked_at: null,
    blocked_reason: 'blocked',
  });
  expect((await postAdmission(healthBody)).status).toBe(403);

  try {
    await db.execute(
      sql`UPDATE organizations SET deleted_at = '2024-01-01T00:00:00Z' WHERE ${organizationRow}`
    );
    expect((await postAdmission(healthBody)).status).toBe(403);
  } finally {
    await db.execute(sql`UPDATE organizations SET deleted_at = NULL WHERE ${organizationRow}`);
  }

  const nonMemberHealth = { ...reviewSource, subject: `non-member-${randomUUID()}` };
  expect((await postAdmission({ ...healthBody, source: nonMemberHealth })).status).toBe(403);
});

it('rejects bot payers and disallowed membership roles for creator triggers', async () => {
  authorizeRuntimeAdmission();
  const owner = await insertTestUser();
  const organization = await createTestOrganization(`role-org-${randomUUID()}`, owner.id, 0);
  await db.insert(triggers).values({
    trigger_id: 'role-trigger',
    organization_id: organization.id,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const admin = await insertTestUser();
  await db.insert(organization_memberships).values({
    organization_id: organization.id,
    kilo_user_id: admin.id,
    role: 'admin',
  });
  const admission = async (subject: string) => {
    const source = organizationSource(organization.id, subject, 'role-trigger');
    return {
      source,
      phase: 'prepare',
      cloudAgentSessionId: await automationWorkspaceId(source),
      repository: { platform: 'github', identity: 'acme/repo' },
    };
  };

  mockFindUserById.mockResolvedValueOnce({
    id: admin.id,
    is_bot: true,
    blocked_at: null,
    blocked_reason: null,
  });
  expect((await postAdmission(await admission(admin.id))).status).toBe(403);
  expect(lastWorkerSignal()?.aborted).toBe(true);

  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig, executionUserId: admin.id },
  });
  expect((await postAdmission(await admission(admin.id))).status).toBe(204);

  const billing = await insertTestUser();
  await db.insert(organization_memberships).values({
    organization_id: organization.id,
    kilo_user_id: billing.id,
    role: 'billing_manager',
  });
  expect((await postAdmission(await admission(billing.id))).status).toBe(403);
  expect(lastWorkerSignal()?.aborted).toBe(true);
  expect(mockGetWorkerTrigger).toHaveBeenCalledTimes(3);
});

it('dispatches the independent admission checks concurrently', async () => {
  authorizeRuntimeAdmission();
  const owner = await insertTestUser();
  const organization = await createTestOrganization(`parallel-org-${randomUUID()}`, owner.id, 0);
  const { activeReview } = await import('../job-link');
  const source = {
    scope: 'cloud-agent-next:review-session.resume',
    grantId: randomUUID(),
    rootGrantId: randomUUID(),
    organizationId: organization.id,
    subject: owner.id,
    target: `review-attempt:${randomUUID()}`,
  } satisfies AutomationRuntimeSource;
  const body = {
    source,
    phase: 'continue',
    cloudAgentSessionId: await automationWorkspaceId(source),
  };

  let releasePayer: (() => void) | undefined;
  const payerGate = new Promise<void>(resolve => {
    releasePayer = resolve;
  });
  let payerFinished = false;
  let reviewStartedBeforePayerFinished = false;
  const fallback = setTimeout(() => releasePayer?.(), 1000);
  mockFindUserById.mockImplementationOnce(async (id: string) => {
    await payerGate;
    payerFinished = true;
    return { id, is_bot: false, blocked_at: null, blocked_reason: null };
  });
  jest.mocked(activeReview).mockImplementationOnce(async () => {
    reviewStartedBeforePayerFinished = !payerFinished;
    releasePayer?.();
    return true;
  });
  const controller = new AbortController();

  try {
    expect((await postAdmission(body, controller.signal)).status).toBe(204);
    expect(reviewStartedBeforePayerFinished).toBe(true);
    const reviewCalls = jest.mocked(activeReview).mock.calls;
    const forwardedSignal = reviewCalls[reviewCalls.length - 1]?.[2];
    expect(forwardedSignal).toBeInstanceOf(AbortSignal);
    expect(forwardedSignal?.aborted).toBe(false);
    controller.abort();
    expect(forwardedSignal?.aborted).toBe(true);
  } finally {
    clearTimeout(fallback);
  }
});

it('dispatches worker trigger lookup concurrently and aborts it when admission checks refuse', async () => {
  authorizeRuntimeAdmission();
  const owner = await insertTestUser();
  const organization = await createTestOrganization(`gate-org-${randomUUID()}`, owner.id, 0);
  const triggerId = `gate-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    organization_id: organization.id,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = organizationSource(organization.id, owner.id, triggerId);
  const body = {
    source,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(source),
    repository: { platform: 'github', identity: 'acme/repo' },
  };

  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mockFindUserById.mockResolvedValueOnce({
      id: owner.id,
      is_bot: false,
      blocked_at: '2024-01-01T00:00:00.000Z',
      blocked_reason: null,
    });
    expect((await postAdmission(body)).status).toBe(403);
    expect(lastWorkerSignal()?.aborted).toBe(true);

    const nonMember = organizationSource(organization.id, `non-member-${randomUUID()}`, triggerId);
    expect(
      (
        await postAdmission({
          ...body,
          source: nonMember,
          cloudAgentSessionId: await automationWorkspaceId(nonMember),
        })
      ).status
    ).toBe(403);
    expect(lastWorkerSignal()?.aborted).toBe(true);

    const missingSource = organizationSource(organization.id, owner.id, `missing-${randomUUID()}`);
    expect(
      (
        await postAdmission({
          ...body,
          source: missingSource,
          cloudAgentSessionId: await automationWorkspaceId(missingSource),
        })
      ).status
    ).toBe(403);
    expect(lastWorkerSignal()?.aborted).toBe(true);

    mockFindUserById.mockResolvedValueOnce({
      id: owner.id,
      is_bot: false,
      blocked_at: '2024-01-01T00:00:00.000Z',
      blocked_reason: null,
    });
    mockGetWorkerTrigger.mockRejectedValueOnce(new Error('worker unavailable'));
    expect((await postAdmission(body)).status).toBe(403);
    expect(lastWorkerSignal()?.aborted).toBe(true);
    await Promise.resolve();
    expect(errorSpy).not.toHaveBeenCalled();

    let releasePayer: (() => void) | undefined;
    const payerGate = new Promise<void>(resolve => {
      releasePayer = resolve;
    });
    let payerFinished = false;
    let workerStartedBeforePayerFinished = false;
    let workerSignalAborted = true;
    const fallback = setTimeout(() => releasePayer?.(), 1000);
    mockFindUserById.mockImplementationOnce(async (id: string) => {
      await payerGate;
      payerFinished = true;
      return { id, is_bot: false, blocked_at: null, blocked_reason: null };
    });
    mockGetWorkerTrigger.mockImplementationOnce(async () => {
      workerStartedBeforePayerFinished = !payerFinished;
      releasePayer?.();
      return { found: true, config: { ...defaultWorkerConfig, executionUserId: owner.id } };
    });

    try {
      expect((await postAdmission(body)).status).toBe(204);
      expect(workerStartedBeforePayerFinished).toBe(true);
      workerSignalAborted = lastWorkerSignal()?.aborted ?? true;
      expect(workerSignalAborted).toBe(false);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      clearTimeout(fallback);
    }
  } finally {
    errorSpy.mockRestore();
  }
});

it('bounds the worker trigger lookup to the admission request budget', async () => {
  authorizeRuntimeAdmission();
  const owner = await insertTestUser();
  const organization = await createTestOrganization(`bounded-org-${randomUUID()}`, owner.id, 0);
  const triggerId = `bounded-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    organization_id: organization.id,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = organizationSource(organization.id, owner.id, triggerId);
  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: true,
    config: { ...defaultWorkerConfig, executionUserId: owner.id },
  });
  const controller = new AbortController();

  const response = await postAdmission(
    {
      source,
      phase: 'prepare',
      cloudAgentSessionId: await automationWorkspaceId(source),
      repository: { platform: 'github', identity: 'acme/repo' },
    },
    controller.signal
  );

  expect(response.status).toBe(204);
  const options = mockGetWorkerTrigger.mock.calls[0]?.[3] as
    | { budgetMs?: number; signal?: AbortSignal }
    | undefined;
  expect(options?.budgetMs).toBeGreaterThan(0);
  expect(options?.budgetMs).toBeLessThan(4_000);
  expect(options?.signal).toBeDefined();
});

it('preserves admission precedence over later worker failures and rejections', async () => {
  authorizeRuntimeAdmission();
  const owner = await insertTestUser();
  const organization = await createTestOrganization(`precedence-org-${randomUUID()}`, owner.id, 0);
  await db.insert(triggers).values({
    trigger_id: 'precedence-trigger',
    organization_id: organization.id,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = organizationSource(organization.id, owner.id, 'precedence-trigger');
  const body = {
    source,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(source),
    repository: { platform: 'github', identity: 'acme/repo' },
  };

  mockFindUserById.mockResolvedValueOnce({
    id: owner.id,
    is_bot: false,
    blocked_at: '2024-01-01T00:00:00.000Z',
    blocked_reason: null,
  });
  expect((await postAdmission(body)).status).toBe(403);
  expect(lastWorkerSignal()?.aborted).toBe(true);

  try {
    await db.execute(
      sql`UPDATE organizations SET deleted_at = '2024-01-01T00:00:00Z' WHERE id = ${organization.id}`
    );
    expect((await postAdmission(body)).status).toBe(403);
  } finally {
    await db.execute(sql`UPDATE organizations SET deleted_at = NULL WHERE id = ${organization.id}`);
  }
  expect(lastWorkerSignal()?.aborted).toBe(true);

  const missingSource = organizationSource(organization.id, owner.id, 'missing-trigger');
  expect(
    (
      await postAdmission({
        ...body,
        source: missingSource,
        cloudAgentSessionId: await automationWorkspaceId(missingSource),
      })
    ).status
  ).toBe(403);
  expect(lastWorkerSignal()?.aborted).toBe(true);

  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mockFindUserById.mockResolvedValueOnce({
      id: owner.id,
      is_bot: false,
      blocked_at: '2024-01-01T00:00:00.000Z',
      blocked_reason: null,
    });
    mockGetWorkerTrigger.mockRejectedValueOnce(new Error('worker unavailable'));
    expect((await postAdmission(body)).status).toBe(403);
    await Promise.resolve();
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }

  mockGetWorkerTrigger.mockRejectedValueOnce(new Error('worker unavailable'));
  expect((await postAdmission(body)).status).toBe(503);
});

it('logs worker trigger lookup errors before returning 503', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/worker-error-${randomUUID()}`;
  await insertTestUser({ id: userId });
  const triggerId = `worker-error-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, triggerId);
  mockGetWorkerTrigger.mockResolvedValueOnce({
    found: 'error',
    error: 'UNCONFIGURED',
    status: 503,
  });
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await postAdmission({
      source,
      phase: 'prepare',
      cloudAgentSessionId: await automationWorkspaceId(source),
      repository: { platform: 'github', identity: 'acme/repo' },
    });

    expect(response.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledWith(
      '[cloud-agent-automation-admission] worker trigger lookup failed',
      {
        phase: 'prepare',
        sourceScope: 'cloud-agent-next:webhook.personal.execute',
        status: 503,
        error: 'UNCONFIGURED',
      }
    );
  } finally {
    errorSpy.mockRestore();
  }
});

it('logs unexpected dependency errors without leaking error messages', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/worker-throw-${randomUUID()}`;
  await insertTestUser({ id: userId });
  const triggerId = `worker-throw-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, triggerId);
  const error = Object.assign(new Error('secret-token-value'), {
    name: 'PostgresError',
    code: '57014',
  });
  mockGetWorkerTrigger.mockRejectedValueOnce(error);
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await postAdmission({
      source,
      phase: 'prepare',
      cloudAgentSessionId: await automationWorkspaceId(source),
      repository: { platform: 'github', identity: 'acme/repo' },
    });

    expect(response.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledWith(
      '[cloud-agent-automation-admission] dependency unavailable',
      {
        phase: 'prepare',
        sourceScope: 'cloud-agent-next:webhook.personal.execute',
        errorName: 'PostgresError',
        errorCode: '57014',
      }
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret-token-value');
  } finally {
    errorSpy.mockRestore();
  }
});

it('does not log expected TRPC refusals as dependency failures', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/worker-trpc-${randomUUID()}`;
  await insertTestUser({ id: userId });
  const triggerId = `worker-trpc-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, triggerId);
  const body = {
    source,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(source),
    repository: { platform: 'github', identity: 'acme/repo' },
  };
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const code of ['FORBIDDEN', 'NOT_FOUND'] as const) {
      mockGetWorkerTrigger.mockRejectedValueOnce(new TRPCError({ code, message: 'refused' }));
      expect((await postAdmission(body)).status).toBe(403);
    }
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});

it('runs model admission checks concurrently and keeps model refusal precedence', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/model-${randomUUID()}`;
  await insertTestUser({ id: userId });
  await db.insert(triggers).values({
    trigger_id: 'model-trigger',
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, 'model-trigger');
  const body = {
    source,
    phase: 'initiate',
    cloudAgentSessionId: await automationWorkspaceId(source),
    modelId: 'anthropic/claude',
  };

  let resolveModel!: (available: boolean) => void;
  let resolveEligibility!: (eligibility: {
    isFree: boolean;
    hasUserByokAvailable: boolean;
  }) => void;
  const modelGate = new Promise<boolean>(resolve => {
    resolveModel = resolve;
  });
  const eligibilityGate = new Promise<{
    isFree: boolean;
    hasUserByokAvailable: boolean;
  }>(resolve => {
    resolveEligibility = resolve;
  });
  let markModelCalled!: () => void;
  let markEligibilityCalled!: () => void;
  const modelCalled = new Promise<void>(resolve => {
    markModelCalled = resolve;
  });
  const eligibilityCalled = new Promise<void>(resolve => {
    markEligibilityCalled = resolve;
  });
  mockIsGatewayModelAvailable.mockImplementationOnce(() => {
    markModelCalled();
    return modelGate;
  });
  mockComputeBalanceCheckEligibility.mockImplementationOnce(() => {
    markEligibilityCalled();
    return eligibilityGate;
  });

  const pending = postAdmission(body);
  await Promise.all([modelCalled, eligibilityCalled]);
  resolveModel(false);
  resolveEligibility({ isFree: true, hasUserByokAvailable: false });
  expect((await pending).status).toBe(403);

  mockIsGatewayModelAvailable.mockResolvedValueOnce(true);
  mockComputeBalanceCheckEligibility.mockResolvedValueOnce({
    isFree: true,
    hasUserByokAvailable: false,
  });
  expect((await postAdmission(body)).status).toBe(204);

  mockIsGatewayModelAvailable.mockResolvedValueOnce(true);
  mockComputeBalanceCheckEligibility.mockResolvedValueOnce({
    isFree: false,
    hasUserByokAvailable: false,
    reconnectRequired: 'claude_billing',
  });
  expect((await postAdmission(body)).status).toBe(403);
});

it('starts model and eligibility checks before findUserById resolves', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/early-model-${randomUUID()}`;
  await insertTestUser({ id: userId });
  const triggerId = `early-model-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, triggerId);
  const body = {
    source,
    phase: 'initiate',
    cloudAgentSessionId: await automationWorkspaceId(source),
    modelId: 'anthropic/claude',
  };

  let releasePayer: (() => void) | undefined;
  const payerGate = new Promise<void>(resolve => {
    releasePayer = resolve;
  });
  let payerFinished = false;
  let modelStartedBeforePayerFinished = false;
  let eligibilityStartedBeforePayerFinished = false;
  const fallback = setTimeout(() => releasePayer?.(), 1000);
  mockFindUserById.mockImplementationOnce(async (id: string) => {
    await payerGate;
    payerFinished = true;
    return { id, is_bot: false, blocked_at: null, blocked_reason: null };
  });
  mockIsGatewayModelAvailable.mockImplementationOnce(async () => {
    modelStartedBeforePayerFinished = !payerFinished;
    return true;
  });
  mockComputeBalanceCheckEligibility.mockImplementationOnce(async () => {
    eligibilityStartedBeforePayerFinished = !payerFinished;
    releasePayer?.();
    return { isFree: false, hasUserByokAvailable: false };
  });

  try {
    expect((await postAdmission(body)).status).toBe(204);
    expect(modelStartedBeforePayerFinished).toBe(true);
    expect(eligibilityStartedBeforePayerFinished).toBe(true);
    expect(mockIsGatewayModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'anthropic/claude',
        payer: { kiloUserId: userId, organizationId: null },
      })
    );
    expect(mockComputeBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({
        user: { id: userId },
        modelId: 'anthropic/claude',
      })
    );
  } finally {
    clearTimeout(fallback);
  }
});

it('starts getWorkerTrigger before slow model and eligibility checks resolve on webhook initiate', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/worker-model-${randomUUID()}`;
  await insertTestUser({ id: userId });
  const triggerId = `worker-model-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, triggerId);
  const body = {
    source,
    phase: 'initiate',
    cloudAgentSessionId: await automationWorkspaceId(source),
    modelId: 'anthropic/claude',
  };

  let resolveModel: ((available: boolean) => void) | undefined;
  let resolveEligibility:
    | ((eligibility: { isFree: boolean; hasUserByokAvailable: boolean }) => void)
    | undefined;
  const modelGate = new Promise<boolean>(resolve => {
    resolveModel = resolve;
  });
  const eligibilityGate = new Promise<{ isFree: boolean; hasUserByokAvailable: boolean }>(
    resolve => {
      resolveEligibility = resolve;
    }
  );
  let checksSettled = false;
  let workerStartedBeforeChecksSettled = false;
  const fallback = setTimeout(() => {
    resolveModel?.(true);
    resolveEligibility?.({ isFree: false, hasUserByokAvailable: false });
  }, 1000);
  mockIsGatewayModelAvailable.mockImplementationOnce(async () => {
    const available = await modelGate;
    checksSettled = true;
    return available;
  });
  mockComputeBalanceCheckEligibility.mockImplementationOnce(async () => {
    const eligibility = await eligibilityGate;
    checksSettled = true;
    return eligibility;
  });
  mockGetWorkerTrigger.mockImplementationOnce(async () => {
    workerStartedBeforeChecksSettled = !checksSettled;
    resolveModel?.(true);
    resolveEligibility?.({ isFree: false, hasUserByokAvailable: false });
    return { found: true, config: { ...defaultWorkerConfig } };
  });

  try {
    expect((await postAdmission(body)).status).toBe(204);
    expect(workerStartedBeforeChecksSettled).toBe(true);
  } finally {
    clearTimeout(fallback);
  }
});

it('preserves payer and worker refusal precedence and observes model eligibility rejections', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/rejection-${randomUUID()}`;
  await insertTestUser({ id: userId });
  const triggerId = `rejection-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, triggerId);
  const body = {
    source,
    phase: 'initiate',
    cloudAgentSessionId: await automationWorkspaceId(source),
    modelId: 'anthropic/claude',
  };

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  process.on('unhandledRejection', onUnhandled);
  try {
    mockIsGatewayModelAvailable.mockRejectedValueOnce(new Error('model unavailable'));
    mockComputeBalanceCheckEligibility.mockRejectedValueOnce(new Error('eligibility unavailable'));
    mockFindUserById.mockResolvedValueOnce({
      id: userId,
      is_bot: false,
      blocked_at: '2024-01-01T00:00:00.000Z',
      blocked_reason: null,
    });
    expect((await postAdmission(body)).status).toBe(403);
    expect(lastWorkerSignal()?.aborted).toBe(true);

    mockIsGatewayModelAvailable.mockRejectedValueOnce(new Error('model unavailable'));
    mockComputeBalanceCheckEligibility.mockRejectedValueOnce(new Error('eligibility unavailable'));
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: 'error',
      error: 'UNCONFIGURED',
      status: 503,
    });
    expect((await postAdmission(body)).status).toBe(503);

    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
  } finally {
    errorSpy.mockRestore();
    process.off('unhandledRejection', onUnhandled);
  }
});

it('skips model and eligibility checks when modelId is omitted', async () => {
  authorizeRuntimeAdmission();
  const userId = `oauth/no-model-${randomUUID()}`;
  await insertTestUser({ id: userId });
  const triggerId = `no-model-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, triggerId);

  const response = await postAdmission({
    source,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(source),
    repository: { platform: 'github', identity: 'acme/repo' },
  });

  expect(response.status).toBe(204);
  expect(mockIsGatewayModelAvailable).not.toHaveBeenCalled();
  expect(mockComputeBalanceCheckEligibility).not.toHaveBeenCalled();
});

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

async function seedPersonalAdmission() {
  authorizeRuntimeAdmission();
  const userId = `oauth/trace-${randomUUID()}`;
  await insertTestUser({ id: userId });
  const triggerId = `trace-trigger-${randomUUID()}`;
  await db.insert(triggers).values({
    trigger_id: triggerId,
    user_id: userId,
    target_type: 'cloud_agent',
    github_repo: 'acme/repo',
    is_active: true,
  });
  const source = personalSource(userId, triggerId);
  return {
    source,
    body: {
      source,
      phase: 'prepare',
      cloudAgentSessionId: await automationWorkspaceId(source),
      repository: { platform: 'github', identity: 'acme/repo' },
    },
  };
}

it('forwards validated W3C trace context to the worker trigger lookup', async () => {
  const { body } = await seedPersonalAdmission();
  const response = await postAdmission(body, undefined, {
    traceparent: TRACEPARENT,
    tracestate: 'rojo=00f067aa0ba902b7,venus=foo',
  });

  expect(response.status).toBe(204);
  expect(mockGetWorkerTrigger.mock.calls[0]?.[3]).toMatchObject({
    traceContext: {
      traceparent: TRACEPARENT,
      tracestate: 'rojo=00f067aa0ba902b7,venus=foo',
      traceId: TRACE_ID,
    },
  });
});

it('drops malformed tracestate while keeping a valid traceparent', async () => {
  const { body } = await seedPersonalAdmission();
  const response = await postAdmission(body, undefined, {
    traceparent: TRACEPARENT,
    tracestate: 'a'.repeat(513),
  });

  expect(response.status).toBe(204);
  const options = mockGetWorkerTrigger.mock.calls[0]?.[3] as {
    traceContext?: Record<string, unknown>;
  };
  expect(options.traceContext).toEqual({ traceparent: TRACEPARENT, traceId: TRACE_ID });
  expect(options.traceContext).not.toHaveProperty('tracestate');
});

it('drops the entire trace context for a malformed traceparent', async () => {
  const { body } = await seedPersonalAdmission();
  const response = await postAdmission(body, undefined, {
    traceparent: `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
    tracestate: 'rojo=00f067aa0ba902b7',
  });

  expect(response.status).toBe(204);
  expect(mockGetWorkerTrigger.mock.calls[0]?.[3]).not.toHaveProperty('traceContext');
});

it('omits the trace context option when the request is untraced', async () => {
  const { body } = await seedPersonalAdmission();
  const response = await postAdmission(body);

  expect(response.status).toBe(204);
  expect(mockGetWorkerTrigger.mock.calls[0]?.[3]).not.toHaveProperty('traceContext');
});

it('correlates worker lookup and dependency failures with the incoming trace id', async () => {
  const { body } = await seedPersonalAdmission();
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: 'error',
      error: 'UNCONFIGURED',
      status: 503,
    });
    expect((await postAdmission(body, undefined, { traceparent: TRACEPARENT })).status).toBe(503);
    expect(errorSpy).toHaveBeenCalledWith(
      '[cloud-agent-automation-admission] worker trigger lookup failed',
      expect.objectContaining({ traceId: TRACE_ID })
    );

    errorSpy.mockClear();
    mockGetWorkerTrigger.mockRejectedValueOnce(new Error('dependency down'));
    expect((await postAdmission(body, undefined, { traceparent: TRACEPARENT })).status).toBe(503);
    expect(errorSpy).toHaveBeenCalledWith(
      '[cloud-agent-automation-admission] dependency unavailable',
      expect.objectContaining({ traceId: TRACE_ID })
    );
  } finally {
    errorSpy.mockRestore();
  }
});

it('correlates STS deployment unavailable logs with the trace id without changing untraced args', async () => {
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mockWebStsDeployment.mockResolvedValueOnce(null);
    const traced = await postAdmission({}, undefined, { traceparent: TRACEPARENT });
    expect(traced.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledWith(
      '[cloud-agent-automation-admission] STS deployment unavailable',
      { traceId: TRACE_ID }
    );

    errorSpy.mockClear();
    mockWebStsDeployment.mockResolvedValueOnce(null);
    const untraced = await postAdmission({});
    expect(untraced.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]).toHaveLength(1);
  } finally {
    errorSpy.mockRestore();
  }
});
