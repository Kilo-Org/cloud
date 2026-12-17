import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, jest } from '@jest/globals';
import { cloud_agent_webhook_triggers as triggers } from '@kilocode/db/schema';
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
import { sql } from 'drizzle-orm';

const mockVerifyServiceToken = jest.fn<() => Promise<{ ok: true; grant: { scope: string } }>>(
  async () => ({ ok: true, grant: { scope: UTS_WORK_GRANT_LINK_SCOPE } })
);
const mockFindUserById = jest.fn(async () => ({
  id: 'payer',
  blocked_at: null,
  blocked_reason: null,
}));
const mockGetBalanceAndOrgSettings = jest.fn(async () => ({ balance: 10 }));

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: async () => ({ origin: 'http://localhost:3000' }),
  verifyServiceToken: () => mockVerifyServiceToken(),
}));
jest.mock('../job-link', () => ({ activeFinding: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: () => mockFindUserById(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getBalanceAndOrgSettings: () => mockGetBalanceAndOrgSettings(),
}));

const ORIGIN = 'https://example.test';

beforeEach(() => {
  mockVerifyServiceToken.mockResolvedValue({
    ok: true,
    grant: { scope: UTS_WORK_GRANT_LINK_SCOPE },
  });
  mockFindUserById.mockResolvedValue({ id: 'payer', blocked_at: null, blocked_reason: null });
  mockGetBalanceAndOrgSettings.mockResolvedValue({ balance: 10 });
});

async function postAdmission(body: unknown) {
  const { POST } = await import('./route');
  return POST(
    new Request(`${ORIGIN}${UTS_AUTOMATION_RUNTIME_ADMISSION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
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
    const source = {
      scope: 'cloud-agent-next:security-analysis.control',
      grantId: '00000000-0000-4000-8000-000000000001',
      rootGrantId: '00000000-0000-4000-8000-000000000002',
      organizationId: '00000000-0000-4000-8000-000000000003',
      subject: 'security-analysis-payer',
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

  const creator = organizationSource(organization.id, 'org-creator', 'bulk-1500');
  const creatorCapture = capturePoolQueries();
  const creatorResponse = await postAdmission({
    source: creator,
    phase: 'prepare',
    cloudAgentSessionId: await automationWorkspaceId(creator),
    repository: { platform: 'github', identity: 'acme/repo' },
  }).finally(() => creatorCapture.restore());
  expect(creatorResponse.status).toBe(204);

  const bot = organizationSource(
    organization.id,
    `bot-webhook-${organization.id}`,
    'bulk-1500',
    'cloud-agent-next:webhook.org-bot.execute'
  );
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
