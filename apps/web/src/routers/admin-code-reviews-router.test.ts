import { db, pool, readDb } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createSessionCallerForRouter } from '@/routers/router-test-caller';
import { adminCodeReviewsRouter } from '@/routers/admin-code-reviews-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  admin_action_audit_logs,
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  kilocode_users,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';

const mockRedisGet = jest.fn();
const mockRedisSet = jest.fn();

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: async () => ({ get: mockRedisGet, set: mockRedisSet }),
}));

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ codeReviews: adminCodeReviewsRouter }),
});

const REPO = `test-org/admin-code-review-wait-${Date.now()}`;
const START_DATE = '2035-01-01T00:00:00.000Z';
const END_DATE = '2035-01-20T00:00:00.000Z';

type ReviewOwner = { type: 'user'; id: string } | { type: 'org'; id: string };
type FilterInput = {
  startDate: string;
  endDate: string;
  userId?: string;
  organizationId?: string;
  ownershipType?: 'all' | 'personal' | 'organization';
  retryAccountingMode?: 'final_outcome' | 'all_attempts';
  limit?: number;
  cursor?: { createdAt: string; id: string; attemptNumber?: number };
};
type CodeReviewInsert = typeof cloud_agent_code_reviews.$inferInsert;

function filterInput(overrides: Partial<FilterInput> = {}): FilterInput {
  return {
    startDate: START_DATE,
    endDate: END_DATE,
    ownershipType: 'all',
    retryAccountingMode: 'final_outcome',
    ...overrides,
  };
}

function timestamp(minutesFromDayStart: number): string {
  return new Date(Date.UTC(2035, 0, 10, 0, minutesFromDayStart)).toISOString();
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

type CapturedQuery = { text: string; params: unknown[] };

function readCapturedQuery(call: unknown[]): CapturedQuery {
  const first = call[0];
  let text = '';
  if (typeof first === 'string') {
    text = first;
  } else if (first && typeof first === 'object' && 'text' in first) {
    text = (first as { text?: string }).text ?? '';
  }

  const second = call[1];
  if (second !== undefined) return { text, params: second as unknown[] };
  if (first && typeof first === 'object' && 'values' in first) {
    return { text, params: (first as { values?: unknown[] }).values ?? [] };
  }
  return { text, params: [] };
}

type PlanNode = {
  'Node Type'?: string;
  'Relation Name'?: string;
  Plans?: PlanNode[];
};

function collectPlanNodes(value: unknown, nodes: PlanNode[] = []): PlanNode[] {
  if (Array.isArray(value)) {
    for (const item of value) collectPlanNodes(item, nodes);
    return nodes;
  }
  if (value === null || typeof value !== 'object') return nodes;
  const record = value as Record<string, unknown>;
  if (typeof record['Node Type'] === 'string') nodes.push(record as PlanNode);
  for (const [key, child] of Object.entries(record)) {
    if (key !== 'Node Type') collectPlanNodes(child, nodes);
  }
  return nodes;
}

function countRelationScans(nodes: PlanNode[], relation: string): number {
  return nodes.filter(
    node =>
      node['Relation Name'] === relation &&
      typeof node['Node Type'] === 'string' &&
      node['Node Type'].includes('Scan')
  ).length;
}

describe('adminCodeReviewsRouter', () => {
  let adminUser: User;
  let regularUser: User;
  let testOrganizationId = '';
  let reviewSequence = 0;
  const auditWindows = new Map<string, string>();

  beforeEach(() => {
    mockRedisGet.mockReset();
    mockRedisSet.mockReset();
    auditWindows.clear();
    mockRedisGet.mockImplementation(async (key: string) => auditWindows.get(key) ?? null);
    mockRedisSet.mockImplementation(async (key: string, value: string) => {
      auditWindows.set(key, value);
      return 'OK';
    });
  });

  beforeAll(async () => {
    adminUser = await insertTestUser({
      google_user_email: `admin-code-review-wait-${Date.now()}@example.com`,
      is_admin: true,
    });
    regularUser = await insertTestUser({
      google_user_email: `regular-code-review-wait-${Date.now()}@example.com`,
    });

    const [organization] = await db
      .insert(organizations)
      .values({ name: `Admin Code Review Wait ${Date.now()}` })
      .returning({ id: organizations.id });
    if (!organization) {
      throw new Error('Failed to create test organization');
    }
    testOrganizationId = organization.id;
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, testOrganizationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, adminUser.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, regularUser.id));
  });

  function reviewValues({
    owner,
    status,
    createdAt,
    updatedAt = createdAt,
    startedAt = null,
    completedAt = null,
    errorMessage = null,
    terminalReason = null,
  }: {
    owner: ReviewOwner;
    status: string;
    createdAt: string;
    updatedAt?: string;
    startedAt?: string | null;
    completedAt?: string | null;
    errorMessage?: string | null;
    terminalReason?: string | null;
  }): CodeReviewInsert {
    const sequence = reviewSequence++;

    return {
      owned_by_user_id: owner.type === 'user' ? owner.id : null,
      owned_by_organization_id: owner.type === 'org' ? owner.id : null,
      repo_full_name: REPO,
      pr_number: sequence + 1,
      pr_url: `https://github.com/${REPO}/pull/${sequence + 1}`,
      pr_title: `Test PR ${sequence + 1}`,
      pr_author: 'octocat',
      base_ref: 'main',
      head_ref: `feature/test-${sequence}`,
      head_sha: `sha-${sequence}`,
      status,
      agent_version: 'v2',
      started_at: startedAt,
      completed_at: completedAt,
      error_message: errorMessage,
      terminal_reason: terminalReason,
      created_at: createdAt,
      updated_at: updatedAt,
    };
  }

  async function insertWaitMetricRows() {
    const personalOwner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const organizationOwner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: personalOwner,
        status: 'completed',
        createdAt: timestamp(720),
        startedAt: timestamp(720),
        completedAt: timestamp(740),
      }),
      reviewValues({
        owner: personalOwner,
        status: 'running',
        createdAt: timestamp(780),
        startedAt: timestamp(784),
      }),
      reviewValues({
        owner: personalOwner,
        status: 'pending',
        createdAt: timestamp(840),
      }),
      reviewValues({
        owner: personalOwner,
        status: 'pending',
        createdAt: minutesAgo(120),
      }),
      reviewValues({
        owner: personalOwner,
        status: 'running',
        createdAt: timestamp(900),
        startedAt: timestamp(899),
      }),
      reviewValues({
        owner: organizationOwner,
        status: 'completed',
        createdAt: timestamp(960),
        startedAt: timestamp(970),
        completedAt: timestamp(1000),
      }),
    ]);
  }

  it('computes overview wait metrics only from valid started reviews', async () => {
    await insertWaitMetricRows();

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const result = await caller.admin.codeReviews.getOverviewStats(filterInput());

    expect(result.waitStartedCount).toBe(3);
    expect(result.avgWaitSeconds).toBeCloseTo(280);
    expect(result.p95WaitSeconds).toBeCloseTo(564);
    expect(result.p99WaitSeconds).toBeCloseTo(592.8);
    expect(result.maxWaitSeconds).toBeCloseTo(600);
    expect(result.waitWithinFiveMinuteRate).toBeCloseTo(66.67, 1);
  });

  it('filters sub-day intervals with an inclusive start and exclusive end', async () => {
    const personalOwner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;

    await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({ owner: personalOwner, status: 'pending', createdAt: timestamp(720) }),
        reviewValues({ owner: personalOwner, status: 'pending', createdAt: timestamp(750) }),
        reviewValues({ owner: personalOwner, status: 'pending', createdAt: timestamp(780) }),
      ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const result = await caller.admin.codeReviews.getOverviewStats(
      filterInput({ startDate: timestamp(720), endDate: timestamp(780) })
    );

    expect(result.totalReviews).toBe(2);
  });

  it('rejects empty telemetry date intervals', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    await expect(
      caller.admin.codeReviews.getOverviewStats(
        filterInput({ startDate: timestamp(780), endDate: timestamp(780) })
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('rejects telemetry date intervals longer than 90 days', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const longInterval = filterInput({
      startDate: '2035-01-01T00:00:00.000Z',
      endDate: '2035-04-02T00:00:00.000Z',
    });

    await expect(caller.admin.codeReviews.getOverviewStats(longInterval)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      caller.admin.codeReviews.getErrorSessions({
        ...longInterval,
        errorMessage: 'Container shutdown: SIGTERM',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('counts recovered retries as final outcomes by default and separate attempts in all-attempts mode', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner: { type: 'user', id: adminUser.id },
          status: 'completed',
          createdAt: timestamp(600),
          startedAt: timestamp(602),
          completedAt: timestamp(640),
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(cloud_agent_code_review_attempts).values([
      {
        code_review_id: review.id,
        attempt_number: 1,
        status: 'failed',
        session_id: 'agent-failed-attempt',
        error_message: 'Container shutdown: SIGTERM',
        terminal_reason: 'sandbox_error',
        started_at: timestamp(602),
        completed_at: timestamp(610),
        created_at: timestamp(601),
      },
      {
        code_review_id: review.id,
        attempt_number: 2,
        retry_reason: 'infra_failure',
        status: 'completed',
        session_id: 'agent-completed-attempt',
        started_at: timestamp(612),
        completed_at: timestamp(640),
        created_at: timestamp(611),
      },
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const finalOutcome = await caller.admin.codeReviews.getOverviewStats(filterInput());
    const allAttempts = await caller.admin.codeReviews.getOverviewStats(
      filterInput({ retryAccountingMode: 'all_attempts' })
    );

    expect(finalOutcome.totalReviews).toBe(1);
    expect(finalOutcome.completedCount).toBe(1);
    expect(finalOutcome.failedCount).toBe(0);
    expect(allAttempts.totalReviews).toBe(2);
    expect(allAttempts.completedCount).toBe(1);
    expect(allAttempts.failedCount).toBe(1);
  });

  it('includes recovered failed attempts in all-attempts error analysis and export', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner: { type: 'user', id: adminUser.id },
          status: 'completed',
          createdAt: timestamp(650),
          startedAt: timestamp(652),
          completedAt: timestamp(690),
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(cloud_agent_code_review_attempts).values([
      {
        code_review_id: review.id,
        attempt_number: 1,
        status: 'failed',
        session_id: 'agent-recovered-failure',
        error_message: 'Container shutdown: SIGTERM',
        terminal_reason: 'sandbox_error',
        created_at: timestamp(651),
        started_at: timestamp(652),
        completed_at: timestamp(660),
      },
      {
        code_review_id: review.id,
        attempt_number: 2,
        retry_reason: 'infra_failure',
        status: 'completed',
        session_id: 'agent-recovered-success',
        created_at: timestamp(661),
        started_at: timestamp(662),
        completed_at: timestamp(690),
      },
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const finalErrors = await caller.admin.codeReviews.getErrorAnalysis(filterInput());
    const attemptErrors = await caller.admin.codeReviews.getErrorAnalysis(
      filterInput({ retryAccountingMode: 'all_attempts' })
    );
    const sessions = await caller.admin.codeReviews.getErrorSessions({
      ...filterInput({ retryAccountingMode: 'all_attempts' }),
      errorMessage: 'Container shutdown: SIGTERM',
    });
    const exportRows = await caller.admin.codeReviews.getExportData(
      filterInput({ retryAccountingMode: 'all_attempts' })
    );

    expect(finalErrors.details).toHaveLength(0);
    expect(attemptErrors.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ errorType: 'Container shutdown: SIGTERM', count: 1 }),
      ])
    );
    expect(sessions[0]).toMatchObject({
      reviewId: review.id,
      attemptNumber: 1,
      sessionId: 'agent-recovered-failure',
    });
    expect(exportRows[0]).toHaveProperty('attempt_id');
    expect(exportRows[0]).toHaveProperty('attempt_status');

    const auditRows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.action, 'code_review.export_data.view'),
          eq(admin_action_audit_logs.actor_id, adminUser.id)
        )
      );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({ target_type: null, target_id: null });
  });

  it('returns ordered all-attempts export rows in one attempt-filtered query', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;

    const [reviewA, reviewB] = await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({ owner, status: 'completed', createdAt: timestamp(600) }),
        reviewValues({ owner, status: 'completed', createdAt: timestamp(610) }),
      ])
      .returning({ id: cloud_agent_code_reviews.id });
    const [excludedReview] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues({ owner, status: 'completed', createdAt: timestamp(620) }))
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(cloud_agent_code_review_attempts).values([
      {
        code_review_id: reviewA.id,
        attempt_number: 1,
        status: 'failed',
        created_at: timestamp(601),
      },
      {
        code_review_id: reviewA.id,
        attempt_number: 2,
        status: 'completed',
        created_at: timestamp(602),
      },
      {
        code_review_id: reviewA.id,
        attempt_number: 3,
        status: 'completed',
        created_at: timestamp(630),
      },
      {
        code_review_id: reviewB.id,
        attempt_number: 1,
        status: 'failed',
        created_at: timestamp(611),
      },
      {
        code_review_id: reviewB.id,
        attempt_number: 2,
        status: 'completed',
        created_at: timestamp(612),
      },
      {
        code_review_id: excludedReview.id,
        attempt_number: 1,
        status: 'completed',
        created_at: timestamp(590),
      },
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const querySpy = jest.spyOn(pool, 'query');
    let rows: Awaited<ReturnType<typeof caller.admin.codeReviews.getExportData>> = [];
    let queries: CapturedQuery[] = [];
    try {
      rows = await caller.admin.codeReviews.getExportData(
        filterInput({
          retryAccountingMode: 'all_attempts',
          startDate: timestamp(600),
          endDate: timestamp(620),
        })
      );
      queries = (querySpy.mock.calls as unknown as unknown[][])
        .map(readCapturedQuery)
        .filter(query => query.text.includes('cloud_agent_code_reviews'));
    } finally {
      querySpy.mockRestore();
    }

    expect(queries).toHaveLength(1);
    expect(queries[0].text).toMatch(/capped_review_ids/i);
    const attemptRows = rows as unknown as Array<{ id: string; attempt_number: number }>;
    expect(attemptRows.map(row => [row.id, row.attempt_number])).toEqual([
      [reviewB.id, 2],
      [reviewB.id, 1],
      [reviewA.id, 2],
      [reviewA.id, 1],
    ]);
  });

  it('strictly caps all-attempts export rows and paginates attempts within a review', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues({ owner, status: 'completed', createdAt: timestamp(600) }))
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(cloud_agent_code_review_attempts).values([
      {
        code_review_id: review.id,
        attempt_number: 1,
        status: 'failed',
        created_at: timestamp(601),
      },
      {
        code_review_id: review.id,
        attempt_number: 2,
        status: 'failed',
        created_at: timestamp(602),
      },
      {
        code_review_id: review.id,
        attempt_number: 3,
        status: 'failed',
        created_at: timestamp(603),
      },
      {
        code_review_id: review.id,
        attempt_number: 4,
        status: 'completed',
        created_at: timestamp(604),
      },
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const baseFilter = filterInput({
      retryAccountingMode: 'all_attempts',
      startDate: timestamp(600),
      endDate: timestamp(620),
      limit: 2,
    });

    const firstPage = await caller.admin.codeReviews.getExportData(baseFilter);
    expect(firstPage).toHaveLength(2);
    expect(firstPage.map(row => row.attempt_number)).toEqual([4, 3]);

    const lastFirstPage = firstPage[firstPage.length - 1];
    expect(lastFirstPage?.created_at).toBeDefined();
    expect(lastFirstPage?.attempt_number).toBeDefined();

    const secondPage = await caller.admin.codeReviews.getExportData({
      ...baseFilter,
      cursor: {
        createdAt: String(lastFirstPage?.created_at),
        id: String(lastFirstPage?.id),
        attemptNumber: Number(lastFirstPage?.attempt_number),
      },
    });
    expect(secondPage.map(row => row.attempt_number)).toEqual([2, 1]);

    const lastSecondPage = secondPage[secondPage.length - 1];
    const thirdPage = await caller.admin.codeReviews.getExportData({
      ...baseFilter,
      cursor: {
        createdAt: String(lastSecondPage?.created_at),
        id: String(lastSecondPage?.id),
        attemptNumber: Number(lastSecondPage?.attempt_number),
      },
    });
    expect(thirdPage).toHaveLength(0);
  });

  it('paginates equal-timestamp export rows deterministically without duplicates or gaps', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const createdAt = timestamp(650);
    const inserted = await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({ owner, status: 'completed', createdAt }),
        reviewValues({ owner, status: 'completed', createdAt }),
        reviewValues({ owner, status: 'completed', createdAt }),
      ])
      .returning({ id: cloud_agent_code_reviews.id });

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const baseFilter = filterInput({
      startDate: timestamp(600),
      endDate: timestamp(700),
      limit: 2,
    });
    const auditCountBefore = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.action, 'code_review.export_data.view'),
          eq(admin_action_audit_logs.actor_id, adminUser.id)
        )
      );

    const firstPage = await caller.admin.codeReviews.getExportData(baseFilter);
    expect(firstPage).toHaveLength(2);
    const lastFirst = firstPage[firstPage.length - 1];
    const secondPage = await caller.admin.codeReviews.getExportData({
      ...baseFilter,
      cursor: {
        createdAt: String(lastFirst?.created_at),
        id: String(lastFirst?.id),
      },
    });
    expect(secondPage).toHaveLength(1);

    const returnedIds = [...firstPage, ...secondPage].map(row => row.id);
    const expectedIds = inserted
      .map(row => row.id)
      .sort()
      .reverse();
    expect(returnedIds).toEqual(expectedIds);
    expect(new Set(returnedIds).size).toBe(3);

    const auditCountAfter = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.action, 'code_review.export_data.view'),
          eq(admin_action_audit_logs.actor_id, adminUser.id)
        )
      );
    expect(auditCountAfter).toHaveLength(auditCountBefore.length + 1);
    expect(mockRedisSet).toHaveBeenCalledTimes(1);
  });

  it('audits an export page that starts from a client-supplied cursor', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues({ owner, status: 'completed', createdAt: timestamp(650) }))
      .returning({ id: cloud_agent_code_reviews.id });

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const baseFilter = filterInput({
      startDate: timestamp(600),
      endDate: timestamp(700),
      limit: 2,
    });
    const auditCountBefore = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.action, 'code_review.export_data.view'),
          eq(admin_action_audit_logs.actor_id, adminUser.id)
        )
      );

    const rows = await caller.admin.codeReviews.getExportData({
      ...baseFilter,
      cursor: { createdAt: timestamp(690), id: review.id },
    });
    expect(rows).toHaveLength(1);

    const auditCountAfter = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.action, 'code_review.export_data.view'),
          eq(admin_action_audit_logs.actor_id, adminUser.id)
        )
      );
    expect(auditCountAfter).toHaveLength(auditCountBefore.length + 1);
    expect(mockRedisSet).toHaveBeenCalledTimes(1);
  });

  it('preserves microsecond cursor precision across export pages', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const newerCreatedAt = '2035-01-10T00:00:00.123456Z';
    const olderCreatedAt = '2035-01-10T00:00:00.123455Z';
    await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({ owner, status: 'completed', createdAt: olderCreatedAt }),
        reviewValues({ owner, status: 'completed', createdAt: newerCreatedAt }),
      ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const baseFilter = filterInput({
      startDate: timestamp(-10),
      endDate: timestamp(10),
      limit: 1,
    });

    const firstPage = await caller.admin.codeReviews.getExportData(baseFilter);
    expect(firstPage).toHaveLength(1);
    expect(String(firstPage[0]?.created_at)).toContain('.123456');

    const secondPage = await caller.admin.codeReviews.getExportData({
      ...baseFilter,
      cursor: {
        createdAt: String(firstPage[0]?.created_at),
        id: String(firstPage[0]?.id),
      },
    });
    expect(secondPage).toHaveLength(1);
    expect(String(secondPage[0]?.created_at)).toContain('.123455');
  });

  it('buckets sandbox capacity and delivery failures instead of Other', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(700),
        terminalReason: 'workspace_capacity',
        errorMessage: 'Workspace setup failed: sandbox storage full',
      }),
      // terminal_reason is authoritative and must win over the generic '%404%'
      // branch that this admission-rejected message would otherwise match.
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(705),
        terminalReason: 'workspace_capacity',
        errorMessage: 'Workspace admission rejected: 404 MB available below 2048 MB threshold',
      }),
      // Orchestrator session-start path: reports capacity as terminal_reason
      // 'sandbox_error' with a "(500)" message. The capacity message match must
      // win over the generic '%500%' Upstream Server Error branch.
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(707),
        terminalReason: 'sandbox_error',
        errorMessage:
          'initiate failed (500): Workspace admission rejected: 1036 MB available below 2048 MB threshold after cleanup',
      }),
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(710),
        errorMessage: 'The message could not be delivered',
      }),
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const errors = await caller.admin.codeReviews.getErrorAnalysis(filterInput());

    expect(errors.categories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'Sandbox Capacity', count: 3 }),
        expect.objectContaining({ category: 'Delivery Failure', count: 1 }),
      ])
    );
    const categoryNames = errors.categories.map(category => category.category);
    expect(categoryNames).not.toContain('Other');
    expect(categoryNames).not.toContain('Not Found');
    expect(categoryNames).not.toContain('Upstream Server Error');
  });

  it('labels BYOK invalid requests distinctly in final outcomes and attempts', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'failed',
          createdAt: timestamp(800),
          terminalReason: 'assistant_invalid_request_byok',
          errorMessage:
            'Your provider rejected the request. Check your provider account and settings.',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    await db.insert(cloud_agent_code_review_attempts).values({
      code_review_id: review.id,
      attempt_number: 1,
      status: 'failed',
      terminal_reason: 'assistant_invalid_request_byok',
      error_message:
        'Your provider rejected the request. Check your provider account and settings.',
      created_at: timestamp(801),
      started_at: timestamp(802),
      completed_at: timestamp(803),
    });
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    for (const retryAccountingMode of ['final_outcome', 'all_attempts'] as const) {
      const errors = await caller.admin.codeReviews.getErrorAnalysis(
        filterInput({ retryAccountingMode })
      );
      expect(errors.categories).toEqual([
        expect.objectContaining({ category: 'Request Rejected (customer provider)', count: 1 }),
      ]);
    }
  });

  it('classifies summary publication failures in final outcomes and attempts', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const errorMessage = 'Summary was not found after the review completed.';
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'failed',
          createdAt: timestamp(820),
          terminalReason: 'review_summary_not_published',
          errorMessage,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    await db.insert(cloud_agent_code_review_attempts).values({
      code_review_id: review.id,
      attempt_number: 1,
      status: 'failed',
      terminal_reason: 'review_summary_not_published',
      error_message: errorMessage,
      created_at: timestamp(821),
      started_at: timestamp(822),
      completed_at: timestamp(823),
    });
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    for (const retryAccountingMode of ['final_outcome', 'all_attempts'] as const) {
      const errors = await caller.admin.codeReviews.getErrorAnalysis(
        filterInput({ retryAccountingMode })
      );
      expect(errors.categories).toEqual([
        expect.objectContaining({ category: 'Summary Not Published', count: 1 }),
      ]);
    }
  });

  // The status-code branches used bare substring matches ('%429%', '%500%'),
  // so any digits embedded in an id, byte count or duration were bucketed as an
  // HTTP failure. These rows carry no terminal_reason, so they exercise the
  // message fallback directly.
  it('does not treat embedded digits as HTTP status codes', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(800),
        errorMessage: 'Upload finished after 4290 ms',
      }),
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(805),
        errorMessage: 'Agent processed 5000 items',
      }),
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(810),
        errorMessage: 'Reference req_4045 was rejected',
      }),
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const categoryNames = (
      await caller.admin.codeReviews.getErrorAnalysis(filterInput())
    ).categories.map(category => category.category);

    expect(categoryNames).not.toContain('Rate Limited');
    expect(categoryNames).not.toContain('Upstream Server Error');
    expect(categoryNames).not.toContain('Not Found');
  });

  it('still buckets genuine HTTP status codes', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(820),
        errorMessage: 'Provider returned HTTP 429',
      }),
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(825),
        errorMessage: 'Upstream responded with (503)',
      }),
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const errors = await caller.admin.codeReviews.getErrorAnalysis(filterInput());

    expect(errors.categories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'Rate Limited', count: 1 }),
        expect.objectContaining({ category: 'Upstream Server Error', count: 1 }),
      ])
    );
  });

  it('matches rate limit text regardless of case', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(830),
        errorMessage: 'RATE LIMIT exceeded for this key',
      }),
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const errors = await caller.admin.codeReviews.getErrorAnalysis(filterInput());

    expect(errors.categories).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'Rate Limited', count: 1 })])
    );
  });

  it('classifies final model-not-found outcomes as cancellations instead of failures', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(700),
        errorMessage: 'Model not found: kilo/retired-model',
      }),
      reviewValues({
        owner,
        status: 'cancelled',
        createdAt: timestamp(710),
        terminalReason: 'model_not_found',
        errorMessage: 'Model not found: kilo/retired-model',
      }),
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(720),
        terminalReason: 'timeout',
        errorMessage: 'Execution timed out',
      }),
      reviewValues({ owner, status: 'completed', createdAt: timestamp(730) }),
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const overview = await caller.admin.codeReviews.getOverviewStats(filterInput());
    const daily = await caller.admin.codeReviews.getDailyStats(filterInput());
    const cancellations = await caller.admin.codeReviews.getCancellationAnalysis(filterInput());
    const errors = await caller.admin.codeReviews.getErrorAnalysis(filterInput());
    const modelSessions = await caller.admin.codeReviews.getErrorSessions({
      ...filterInput(),
      errorMessage: 'Model not found: kilo/retired-model',
    });
    const segmentation = await caller.admin.codeReviews.getUserSegmentation(filterInput());

    expect(overview).toMatchObject({
      totalReviews: 4,
      completedCount: 1,
      failedCount: 1,
      cancelledCount: 2,
    });
    expect(daily[0]).toMatchObject({ completed: 1, failed: 1, cancelled: 2 });
    expect(cancellations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'Model no longer available', count: 2 }),
      ])
    );
    expect(errors.details).toEqual([
      expect.objectContaining({ errorType: 'Execution timed out', count: 1 }),
    ]);
    expect(modelSessions).toEqual([]);
    expect(segmentation.ownershipBreakdown[0]).toMatchObject({ failed: 1 });
  });

  it('classifies whitespace-variant model-not-found messages consistently in cancellation analysis and dashboard stats', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(735),
        errorMessage: 'Model   not found: kilo/retired-model',
      }),
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const cancellations = await caller.admin.codeReviews.getCancellationAnalysis(filterInput());
    const dashboard = await caller.admin.codeReviews.getDashboardStats(filterInput());

    expect(cancellations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'Model no longer available', count: 1 }),
      ])
    );
    expect(dashboard.cancellations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'Model no longer available', count: 1 }),
      ])
    );
  });

  it('buckets selected-model-unavailable terminal reasons as action required', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'failed',
          createdAt: timestamp(760),
          terminalReason: 'selected_model_unavailable',
          errorMessage: 'Selected model is not available for this cloud agent session',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(cloud_agent_code_review_attempts).values({
      code_review_id: review.id,
      attempt_number: 1,
      status: 'failed',
      terminal_reason: 'selected_model_unavailable',
      error_message: 'Selected model is not available for this cloud agent session',
      created_at: timestamp(761),
      started_at: timestamp(762),
      completed_at: timestamp(763),
    });

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const finalErrors = await caller.admin.codeReviews.getErrorAnalysis(filterInput());
    const attemptErrors = await caller.admin.codeReviews.getErrorAnalysis(
      filterInput({ retryAccountingMode: 'all_attempts' })
    );

    expect(finalErrors.categories).toEqual([
      expect.objectContaining({ category: 'Action Required', count: 1 }),
    ]);
    expect(finalErrors.details).toEqual([
      expect.objectContaining({ category: 'Action Required', count: 1 }),
    ]);
    expect(attemptErrors.categories).toEqual([
      expect.objectContaining({ category: 'Action Required', count: 1 }),
    ]);
    expect(attemptErrors.details).toEqual([
      expect.objectContaining({ category: 'Action Required', count: 1 }),
    ]);
  });

  it('classifies all-attempt model-not-found outcomes as cancellations instead of failures', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner: { type: 'user', id: adminUser.id },
          status: 'completed',
          createdAt: timestamp(700),
          startedAt: timestamp(701),
          completedAt: timestamp(740),
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(cloud_agent_code_review_attempts).values([
      {
        code_review_id: review.id,
        attempt_number: 1,
        status: 'failed',
        error_message: 'Model not found: kilo/retired-model',
        created_at: timestamp(701),
        started_at: timestamp(702),
        completed_at: timestamp(703),
      },
      {
        code_review_id: review.id,
        attempt_number: 2,
        status: 'cancelled',
        terminal_reason: 'model_not_found',
        error_message: 'Model not found: kilo/retired-model',
        created_at: timestamp(704),
        started_at: timestamp(705),
        completed_at: timestamp(706),
      },
      {
        code_review_id: review.id,
        attempt_number: 3,
        status: 'failed',
        terminal_reason: 'timeout',
        error_message: 'Execution timed out',
        created_at: timestamp(707),
        started_at: timestamp(708),
        completed_at: timestamp(709),
      },
      {
        code_review_id: review.id,
        attempt_number: 4,
        status: 'completed',
        created_at: timestamp(710),
        started_at: timestamp(711),
        completed_at: timestamp(740),
      },
    ]);

    const input = filterInput({ retryAccountingMode: 'all_attempts' });
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const overview = await caller.admin.codeReviews.getOverviewStats(input);
    const daily = await caller.admin.codeReviews.getDailyStats(input);
    const cancellations = await caller.admin.codeReviews.getCancellationAnalysis(input);
    const errors = await caller.admin.codeReviews.getErrorAnalysis(input);
    const modelSessions = await caller.admin.codeReviews.getErrorSessions({
      ...input,
      errorMessage: 'Model not found: kilo/retired-model',
    });
    const segmentation = await caller.admin.codeReviews.getUserSegmentation(input);

    expect(overview).toMatchObject({
      totalReviews: 4,
      completedCount: 1,
      failedCount: 1,
      cancelledCount: 2,
    });
    expect(daily[0]).toMatchObject({ completed: 1, failed: 1, cancelled: 2 });
    expect(cancellations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'Model no longer available', count: 2 }),
      ])
    );
    expect(errors.details).toEqual([
      expect.objectContaining({ errorType: 'Execution timed out', count: 1 }),
    ]);
    expect(modelSessions).toEqual([]);
    expect(segmentation.ownershipBreakdown[0]).toMatchObject({ failed: 1 });
  });

  it('separates billing failures and excludes abandoned durations across overview, daily, and segmentation', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner,
        status: 'completed',
        createdAt: timestamp(600),
        startedAt: timestamp(600),
        completedAt: timestamp(620),
      }),
      reviewValues({
        owner,
        status: 'completed',
        createdAt: timestamp(700),
        startedAt: timestamp(700),
        completedAt: timestamp(1000),
        terminalReason: 'abandoned',
      }),
      reviewValues({
        owner,
        status: 'failed',
        createdAt: timestamp(1100),
        terminalReason: 'billing',
      }),
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const [dashboard, overview, daily, segmentation] = await Promise.all([
      caller.admin.codeReviews.getDashboardStats(filterInput()),
      caller.admin.codeReviews.getOverviewStats(filterInput()),
      caller.admin.codeReviews.getDailyStats(filterInput()),
      caller.admin.codeReviews.getUserSegmentation(filterInput()),
    ]);

    expect(overview).toMatchObject({
      totalReviews: 3,
      completedCount: 2,
      failedCount: 0,
      billingErrorCount: 1,
      avgDurationSeconds: 1200,
    });
    expect(dashboard.overview).toEqual(overview);
    expect(daily).toEqual([
      {
        day: '2035-01-10',
        total: 3,
        completed: 2,
        failed: 0,
        cancelled: 0,
        interrupted: 0,
        inProgress: 0,
        billingErrors: 1,
      },
    ]);
    expect(dashboard.daily).toEqual(daily);
    expect(segmentation.ownershipBreakdown).toEqual([
      {
        type: 'personal',
        count: 3,
        completed: 2,
        failed: 0,
        waitStartedCount: 2,
        avgWaitSeconds: 0,
        p95WaitSeconds: 0,
      },
    ]);
    expect(dashboard.segmentation.ownershipBreakdown).toEqual(segmentation.ownershipBreakdown);
  });

  it('returns ownership wait breakdown and daily trend series', async () => {
    await insertWaitMetricRows();

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const segmentation = await caller.admin.codeReviews.getUserSegmentation(filterInput());
    const trend = await caller.admin.codeReviews.getWaitTimeStats(filterInput());

    const personal = segmentation.ownershipBreakdown.find(row => row.type === 'personal');
    const organization = segmentation.ownershipBreakdown.find(row => row.type === 'organization');
    if (!personal || !organization) {
      throw new Error('Expected personal and organization ownership rows');
    }

    expect(personal.waitStartedCount).toBe(2);
    expect(personal.avgWaitSeconds).toBeCloseTo(120);
    expect(personal.p95WaitSeconds).toBeCloseTo(228);
    expect(organization.waitStartedCount).toBe(1);
    expect(organization.avgWaitSeconds).toBeCloseTo(600);
    expect(organization.p95WaitSeconds).toBeCloseTo(600);

    const personalTrend = trend.find(row => row.ownershipType === 'personal');
    const organizationTrend = trend.find(row => row.ownershipType === 'organization');
    if (!personalTrend || !organizationTrend) {
      throw new Error('Expected personal and organization wait trend rows');
    }

    expect(trend).toHaveLength(2);
    expect(personalTrend.day).toBe('2035-01-10');
    expect(personalTrend.count).toBe(2);
    expect(personalTrend.avgSeconds).toBeCloseTo(120);
    expect(personalTrend.p50Seconds).toBeCloseTo(120);
    expect(personalTrend.p95Seconds).toBeCloseTo(228);
    expect(organizationTrend.day).toBe('2035-01-10');
    expect(organizationTrend.count).toBe(1);
    expect(organizationTrend.avgSeconds).toBeCloseTo(600);
    expect(organizationTrend.p50Seconds).toBeCloseTo(600);
    expect(organizationTrend.p95Seconds).toBeCloseTo(600);
  });

  it('reports live queue health independent of date and retry filters while honoring owner filters', async () => {
    const personalOwner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const organizationOwner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: personalOwner,
        status: 'pending',
        createdAt: minutesAgo(12),
      }),
      reviewValues({
        owner: personalOwner,
        status: 'pending',
        createdAt: minutesAgo(2),
      }),
      reviewValues({
        owner: organizationOwner,
        status: 'queued',
        createdAt: minutesAgo(15),
        updatedAt: minutesAgo(6),
      }),
      reviewValues({
        owner: organizationOwner,
        status: 'queued',
        createdAt: minutesAgo(3),
        updatedAt: minutesAgo(2),
      }),
      reviewValues({
        owner: personalOwner,
        status: 'running',
        createdAt: minutesAgo(100),
        updatedAt: minutesAgo(91),
        startedAt: minutesAgo(91),
      }),
      reviewValues({
        owner: organizationOwner,
        status: 'running',
        createdAt: minutesAgo(10),
        updatedAt: minutesAgo(2),
        startedAt: minutesAgo(2),
      }),
      reviewValues({
        owner: organizationOwner,
        status: 'completed',
        createdAt: minutesAgo(20),
        completedAt: minutesAgo(19),
      }),
    ]);

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const globalQueue = await caller.admin.codeReviews.getQueueHealthStats(
      filterInput({ retryAccountingMode: 'all_attempts' })
    );
    const personalQueue = await caller.admin.codeReviews.getQueueHealthStats(
      filterInput({ ownershipType: 'personal' })
    );
    const userQueue = await caller.admin.codeReviews.getQueueHealthStats(
      filterInput({ userId: adminUser.id })
    );
    const organizationQueue = await caller.admin.codeReviews.getQueueHealthStats(
      filterInput({ organizationId: testOrganizationId })
    );

    expect(globalQueue).toMatchObject({
      pendingReviewCount: 2,
      pendingOverFiveMinutesCount: 1,
      staleQueuedClaimCount: 1,
      runningOverNinetyMinutesCount: 1,
      ownersWithWaitingReviewsCount: 2,
    });
    expect(globalQueue.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(11 * 60);
    expect(personalQueue).toMatchObject({
      pendingReviewCount: 2,
      pendingOverFiveMinutesCount: 1,
      staleQueuedClaimCount: 0,
      runningOverNinetyMinutesCount: 1,
      ownersWithWaitingReviewsCount: 1,
    });
    expect(userQueue).toMatchObject({
      pendingReviewCount: 2,
      pendingOverFiveMinutesCount: 1,
      staleQueuedClaimCount: 0,
      runningOverNinetyMinutesCount: 1,
      ownersWithWaitingReviewsCount: 1,
    });
    expect(organizationQueue).toMatchObject({
      pendingReviewCount: 0,
      pendingOverFiveMinutesCount: 0,
      staleQueuedClaimCount: 1,
      runningOverNinetyMinutesCount: 0,
      ownersWithWaitingReviewsCount: 1,
    });
  });

  it('returns zero-valued live queue health when no waiting work exists', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    await expect(caller.admin.codeReviews.getQueueHealthStats(filterInput())).resolves.toEqual({
      pendingReviewCount: 0,
      pendingOverFiveMinutesCount: 0,
      oldestPendingAgeSeconds: 0,
      staleQueuedClaimCount: 0,
      runningOverNinetyMinutesCount: 0,
      ownersWithWaitingReviewsCount: 0,
    });
  });

  it('requires admin access for live queue health stats', async () => {
    const caller = await createSessionCallerForRouter(testRouter, regularUser.id);

    await expect(caller.admin.codeReviews.getQueueHealthStats(filterInput())).rejects.toThrow(
      'Admin access required'
    );
  });

  it('requires admin access for wait time stats', async () => {
    const caller = await createSessionCallerForRouter(testRouter, regularUser.id);

    await expect(caller.admin.codeReviews.getWaitTimeStats(filterInput())).rejects.toThrow(
      'Admin access required'
    );
  });

  it('searches organizations by text without requiring a UUID query', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    const result = await caller.admin.codeReviews.searchOrganizations({
      query: 'Admin Code Review Wait',
    });

    expect(result.some(row => row.id === testOrganizationId)).toBe(true);
  });

  it('searches organizations by exact UUID', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    const result = await caller.admin.codeReviews.searchOrganizations({
      query: testOrganizationId,
    });

    expect(result.some(row => row.id === testOrganizationId)).toBe(true);
  });

  it('returns no organizations for whitespace-only search', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    const result = await caller.admin.codeReviews.searchOrganizations({ query: '   ' });

    expect(result).toEqual([]);
  });

  async function insertDashboardParityRows() {
    const userOwner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const orgOwner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;

    const reviews = await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({
          owner: userOwner,
          status: 'completed',
          createdAt: timestamp(600),
          startedAt: timestamp(602),
          completedAt: timestamp(640),
        }),
        reviewValues({
          owner: userOwner,
          status: 'failed',
          createdAt: timestamp(660),
          startedAt: timestamp(665),
          completedAt: timestamp(680),
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
        }),
        reviewValues({
          owner: orgOwner,
          status: 'failed',
          createdAt: timestamp(700),
          startedAt: timestamp(705),
          completedAt: timestamp(710),
          errorMessage: 'Provider returned HTTP 429',
        }),
        reviewValues({
          owner: orgOwner,
          status: 'cancelled',
          createdAt: timestamp(900),
          terminalReason: 'user_cancelled',
          errorMessage: 'User cancelled',
        }),
        reviewValues({
          owner: userOwner,
          status: 'failed',
          createdAt: timestamp(1000),
          errorMessage: 'Model not found: kilo/retired-model',
        }),
        reviewValues({
          owner: orgOwner,
          status: 'completed',
          createdAt: timestamp(1100),
          startedAt: timestamp(1102),
          completedAt: timestamp(1160),
        }),
      ])
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(cloud_agent_code_review_attempts).values([
      {
        code_review_id: reviews[0].id,
        attempt_number: 1,
        status: 'completed',
        created_at: timestamp(601),
        started_at: timestamp(602),
        completed_at: timestamp(640),
      },
      {
        code_review_id: reviews[1].id,
        attempt_number: 1,
        status: 'failed',
        error_message: 'Container shutdown: SIGTERM',
        terminal_reason: 'sandbox_error',
        created_at: timestamp(661),
        started_at: timestamp(665),
        completed_at: timestamp(680),
      },
      {
        code_review_id: reviews[2].id,
        attempt_number: 1,
        status: 'failed',
        error_message: 'Provider returned HTTP 429',
        created_at: timestamp(701),
        started_at: timestamp(705),
        completed_at: timestamp(710),
      },
      {
        code_review_id: reviews[3].id,
        attempt_number: 1,
        status: 'cancelled',
        terminal_reason: 'user_cancelled',
        error_message: 'User cancelled',
        created_at: timestamp(901),
        started_at: timestamp(902),
        completed_at: timestamp(903),
      },
      {
        code_review_id: reviews[4].id,
        attempt_number: 1,
        status: 'failed',
        error_message: 'Model not found: kilo/retired-model',
        created_at: timestamp(1001),
        started_at: timestamp(1002),
        completed_at: timestamp(1003),
      },
      {
        code_review_id: reviews[5].id,
        attempt_number: 1,
        status: 'completed',
        created_at: timestamp(1101),
        started_at: timestamp(1102),
        completed_at: timestamp(1160),
      },
    ]);
  }

  function sortRows<T>(rows: T[], key: (row: T) => string | null): T[] {
    return [...rows].sort((a, b) => (key(a) ?? '').localeCompare(key(b) ?? ''));
  }

  it('returns dashboard stats with parity to the individual procedures across filters and modes', async () => {
    await insertWaitMetricRows();
    await insertDashboardParityRows();

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const inputs: FilterInput[] = [];
    for (const retryAccountingMode of ['final_outcome', 'all_attempts'] as const) {
      inputs.push(
        filterInput({ retryAccountingMode }),
        filterInput({ retryAccountingMode, ownershipType: 'personal' }),
        filterInput({ retryAccountingMode, ownershipType: 'organization' }),
        filterInput({ retryAccountingMode, userId: adminUser.id }),
        filterInput({ retryAccountingMode, organizationId: testOrganizationId })
      );
    }

    for (const input of inputs) {
      const [
        dashboard,
        queueHealth,
        overview,
        daily,
        performance,
        waitTime,
        cancellations,
        errors,
        segmentation,
      ] = await Promise.all([
        caller.admin.codeReviews.getDashboardStats(input),
        caller.admin.codeReviews.getQueueHealthStats(input),
        caller.admin.codeReviews.getOverviewStats(input),
        caller.admin.codeReviews.getDailyStats(input),
        caller.admin.codeReviews.getPerformanceStats(input),
        caller.admin.codeReviews.getWaitTimeStats(input),
        caller.admin.codeReviews.getCancellationAnalysis(input),
        caller.admin.codeReviews.getErrorAnalysis(input),
        caller.admin.codeReviews.getUserSegmentation(input),
      ]);

      const { oldestPendingAgeSeconds: expectedOldestAge, ...expectedQueueHealth } = queueHealth;
      const { oldestPendingAgeSeconds: actualOldestAge, ...actualQueueHealth } =
        dashboard.queueHealth!;
      expect(actualQueueHealth).toEqual(expectedQueueHealth);
      // Both procedures evaluate now() during separate concurrent queries, so
      // allow for scheduling jitter under CI load.
      expect(actualOldestAge).toBeGreaterThanOrEqual(0);
      expect(Math.abs(actualOldestAge - expectedOldestAge)).toBeLessThan(60);
      expect(dashboard.overview).toEqual(overview);
      expect(sortRows(dashboard.daily, row => row.day)).toEqual(sortRows(daily, row => row.day));
      expect(sortRows(dashboard.performance, row => row.day)).toEqual(
        sortRows(performance, row => row.day)
      );
      expect(sortRows(dashboard.waitTime, row => `${row.day}|${row.ownershipType}`)).toEqual(
        sortRows(waitTime, row => `${row.day}|${row.ownershipType}`)
      );
      expect(sortRows(dashboard.cancellations, row => row.reason)).toEqual(
        sortRows(cancellations, row => row.reason)
      );
      expect(sortRows(dashboard.errors.categories, row => row.category)).toEqual(
        sortRows(errors.categories, row => row.category)
      );
      expect(sortRows(dashboard.errors.details, row => `${row.category}|${row.errorType}`)).toEqual(
        sortRows(errors.details, row => `${row.category}|${row.errorType}`)
      );
      expect(sortRows(dashboard.segmentation.ownershipBreakdown, row => row.type)).toEqual(
        sortRows(segmentation.ownershipBreakdown, row => row.type)
      );
      expect(sortRows(dashboard.segmentation.topUsers, row => row.userId)).toEqual(
        sortRows(segmentation.topUsers, row => row.userId)
      );
      expect(sortRows(dashboard.segmentation.topOrgs, row => row.orgId)).toEqual(
        sortRows(segmentation.topOrgs, row => row.orgId)
      );
    }
  });

  it('supports queue health stats with scope-only inputs', async () => {
    await insertWaitMetricRows();
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    const queueHealth = await caller.admin.codeReviews.getQueueHealthStats({
      ownershipType: 'all',
    });

    expect(queueHealth.pendingReviewCount).toBe(2);
  });

  it('skips queue health aggregation when includeQueueHealth is false', async () => {
    await insertWaitMetricRows();
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    const dashboard = await caller.admin.codeReviews.getDashboardStats({
      ...filterInput(),
      includeQueueHealth: false,
    });
    const defaultDashboard = await caller.admin.codeReviews.getDashboardStats(filterInput());

    expect(dashboard.queueHealth).toBeNull();
    expect(defaultDashboard.queueHealth?.pendingReviewCount).toBe(2);
    expect(dashboard.overview).toEqual(defaultDashboard.overview);
  });

  it('returns empty dashboard stats for intervals without reviews', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    for (const retryAccountingMode of ['final_outcome', 'all_attempts'] as const) {
      const input = filterInput({
        retryAccountingMode,
        startDate: '2040-01-01T00:00:00.000Z',
        endDate: '2040-01-05T00:00:00.000Z',
      });
      const [dashboard, overview, daily, performance, waitTime, cancellations, errors] =
        await Promise.all([
          caller.admin.codeReviews.getDashboardStats(input),
          caller.admin.codeReviews.getOverviewStats(input),
          caller.admin.codeReviews.getDailyStats(input),
          caller.admin.codeReviews.getPerformanceStats(input),
          caller.admin.codeReviews.getWaitTimeStats(input),
          caller.admin.codeReviews.getCancellationAnalysis(input),
          caller.admin.codeReviews.getErrorAnalysis(input),
        ]);

      expect(dashboard.overview).toEqual(overview);
      expect(dashboard.daily).toEqual(daily);
      expect(dashboard.performance).toEqual(performance);
      expect(dashboard.waitTime).toEqual(waitTime);
      expect(dashboard.cancellations).toEqual(cancellations);
      expect(dashboard.errors).toEqual(errors);
      expect(dashboard.segmentation).toEqual({
        ownershipBreakdown: [],
        topUsers: [],
        topOrgs: [],
      });
    }
  });

  it('enforces date interval validation and admin access on dashboard stats', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    await expect(
      caller.admin.codeReviews.getDashboardStats(
        filterInput({ startDate: timestamp(780), endDate: timestamp(780) })
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.admin.codeReviews.getDashboardStats(
        filterInput({
          startDate: '2035-01-01T00:00:00.000Z',
          endDate: '2035-04-02T00:00:00.000Z',
        })
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const regularCaller = await createSessionCallerForRouter(testRouter, regularUser.id);
    await expect(regularCaller.admin.codeReviews.getDashboardStats(filterInput())).rejects.toThrow(
      'Admin access required'
    );
  });

  it('answers error analysis in a single query that scans failed reviews once per mode', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'failed',
          createdAt: timestamp(600),
          errorMessage: 'Timeout waiting for sandbox',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    await db.insert(cloud_agent_code_review_attempts).values({
      code_review_id: review.id,
      attempt_number: 1,
      status: 'failed',
      error_message: 'Timeout waiting for sandbox',
      created_at: timestamp(601),
    });

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    for (const retryAccountingMode of ['final_outcome', 'all_attempts'] as const) {
      const querySpy = jest.spyOn(pool, 'query');
      let categories: { category: string; count: number }[] = [];
      let queries: CapturedQuery[] = [];
      try {
        const errors = await caller.admin.codeReviews.getErrorAnalysis(
          filterInput({ retryAccountingMode })
        );
        categories = errors.categories;
        queries = (querySpy.mock.calls as unknown as unknown[][])
          .map(readCapturedQuery)
          .filter(query => query.text.includes('cloud_agent_code_reviews'));
      } finally {
        querySpy.mockRestore();
      }

      expect(categories).toEqual([expect.objectContaining({ category: 'Timeout', count: 1 })]);
      expect(queries).toHaveLength(1);

      const query = queries[0];
      expect(query.text).toMatch(/WITH grouped AS MATERIALIZED/i);

      const { rows } = await pool.query({
        text: `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query.text}`,
        values: query.params,
      });
      const raw = (rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const nodes = collectPlanNodes(parsed);

      expect(countRelationScans(nodes, 'cloud_agent_code_reviews')).toBe(1);
      expect(countRelationScans(nodes, 'cloud_agent_code_review_attempts')).toBe(
        retryAccountingMode === 'all_attempts' ? 1 : 0
      );
    }
  });

  it('rolls up categories across all failed rows and deterministically orders the top 50 details', async () => {
    const owner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const messages = [
      'JSON parse failed for response',
      'Timeout waiting for sandbox',
      ...Array.from(
        { length: 52 },
        (_, index) => `ZZZ unrelated failure ${String(index).padStart(2, '0')}`
      ),
    ];

    const insertedReviews = await db
      .insert(cloud_agent_code_reviews)
      .values(
        messages.map((errorMessage, index) =>
          reviewValues({
            owner,
            status: 'failed',
            createdAt: timestamp(600 + index),
            errorMessage,
          })
        )
      )
      .returning({ id: cloud_agent_code_reviews.id });
    await db.insert(cloud_agent_code_review_attempts).values(
      messages.map((errorMessage, index) => ({
        code_review_id: insertedReviews[index].id,
        attempt_number: 1,
        status: 'failed',
        error_message: errorMessage,
        created_at: timestamp(600 + index),
      }))
    );

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const expectedDetails = [...messages].sort().slice(0, 50);

    for (const retryAccountingMode of ['final_outcome', 'all_attempts'] as const) {
      const errors = await caller.admin.codeReviews.getErrorAnalysis(
        filterInput({ retryAccountingMode })
      );

      expect(errors.details).toHaveLength(50);
      expect(errors.details.map(detail => detail.errorType)).toEqual(expectedDetails);
      expect(errors.categories.map(category => [category.category, category.count])).toEqual([
        ['Other', 52],
        ['Parse Error', 1],
        ['Timeout', 1],
      ]);
    }
  });

  it('bounds dashboard error details to the top 50 distinct messages', async () => {
    const personalOwner = { type: 'user', id: adminUser.id } satisfies ReviewOwner;
    const repeatedMessage = 'Dynamic failure for request req-repeated';
    const entries = [
      { errorMessage: repeatedMessage, createdAt: timestamp(600) },
      { errorMessage: repeatedMessage, createdAt: timestamp(900) },
      ...Array.from({ length: 59 }, (_, index) => ({
        errorMessage: `Dynamic failure for request req-${String(index).padStart(2, '0')}`,
        createdAt: timestamp(610 + index),
      })),
    ];

    const insertedReviews = await db
      .insert(cloud_agent_code_reviews)
      .values(
        entries.map(entry =>
          reviewValues({
            owner: personalOwner,
            status: 'failed',
            createdAt: entry.createdAt,
            errorMessage: entry.errorMessage,
          })
        )
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(cloud_agent_code_review_attempts).values(
      entries.map((entry, index) => ({
        code_review_id: insertedReviews[index].id,
        attempt_number: 1,
        status: 'failed',
        error_message: entry.errorMessage,
        created_at: entry.createdAt,
      }))
    );

    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    for (const retryAccountingMode of ['final_outcome', 'all_attempts'] as const) {
      const input = filterInput({
        retryAccountingMode,
        userId: adminUser.id,
        ownershipType: 'personal',
      });
      const [dashboard, errors] = await Promise.all([
        caller.admin.codeReviews.getDashboardStats(input),
        caller.admin.codeReviews.getErrorAnalysis(input),
      ]);

      expect(dashboard.errors.details).toHaveLength(50);
      expect(dashboard.errors.details).not.toHaveLength(60);
      expect(sortRows(dashboard.errors.details, row => `${row.category}|${row.errorType}`)).toEqual(
        sortRows(errors.details, row => `${row.category}|${row.errorType}`)
      );
      expect(sortRows(dashboard.errors.categories, row => row.category)).toEqual(
        sortRows(errors.categories, row => row.category)
      );

      const otherCategory = dashboard.errors.categories.find(row => row.category === 'Other');
      expect(otherCategory?.count).toBe(61);
      const repeatedDetail = dashboard.errors.details.find(
        row => row.errorType === repeatedMessage
      );
      expect(repeatedDetail?.count).toBe(2);
      const expectedOther = errors.categories.find(row => row.category === 'Other');
      expect(otherCategory?.firstOccurrence).toBe(expectedOther?.firstOccurrence);
      expect(otherCategory?.lastOccurrence).toBe(expectedOther?.lastOccurrence);
      expect(repeatedDetail?.firstOccurrence).toBe(
        errors.details.find(row => row.errorType === repeatedMessage)?.firstOccurrence
      );
      expect(repeatedDetail?.lastOccurrence).toBe(
        errors.details.find(row => row.errorType === repeatedMessage)?.lastOccurrence
      );
    }
  });

  describe('searchUsers', () => {
    const searchUserIds: string[] = [];

    afterAll(async () => {
      if (searchUserIds.length === 0) return;
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, searchUserIds));
    });

    it('returns no users and skips database reads for a blank query', async () => {
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
      const readSelectSpy = jest.spyOn(readDb, 'select');
      const primarySelectSpy = jest.spyOn(db, 'select');

      const result = await caller.admin.codeReviews.searchUsers({ query: '   ' });

      expect(result).toEqual([]);
      expect(readSelectSpy).not.toHaveBeenCalled();
      expect(primarySelectSpy).not.toHaveBeenCalled();
    });

    it('trims query input and returns mapped results', async () => {
      const id = `trimmed-search-${Date.now()}`;
      const user = await insertTestUser({
        id,
        google_user_email: 'trimmed-search@example.com',
        google_user_name: 'Trimmed Search',
      });
      searchUserIds.push(user.id);
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

      const result = await caller.admin.codeReviews.searchUsers({ query: `  ${id}  ` });

      expect(result).toEqual([
        {
          id: user.id,
          email: user.google_user_email,
          name: user.google_user_name,
        },
      ]);
    });

    it('escapes ILIKE wildcards so search text matches literally', async () => {
      const suffix = Date.now();
      const user = await insertTestUser({
        id: `escape-search-${suffix}`,
        google_user_email: `escape-search-${suffix}@example.com`,
        google_user_name: `Escape Search ${suffix}`,
      });
      searchUserIds.push(user.id);
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

      const percent = await caller.admin.codeReviews.searchUsers({ query: '%' });
      const underscore = await caller.admin.codeReviews.searchUsers({ query: '_' });

      expect(percent).toEqual([]);
      expect(underscore).toEqual([]);
    });

    it('orders deterministically by created_at DESC then id ASC', async () => {
      const suffix = Date.now();
      const olderB = await insertTestUser({
        id: `order-search-b-${suffix}`,
        google_user_email: `order-search-b-${suffix}@example.com`,
        google_user_name: 'Order Search B',
        created_at: '2035-01-01T00:00:00.000Z',
      });
      const olderA = await insertTestUser({
        id: `order-search-a-${suffix}`,
        google_user_email: `order-search-a-${suffix}@example.com`,
        google_user_name: 'Order Search A',
        created_at: '2035-01-01T00:00:00.000Z',
      });
      const newer = await insertTestUser({
        id: `order-search-new-${suffix}`,
        google_user_email: `order-search-new-${suffix}@example.com`,
        google_user_name: 'Order Search New',
        created_at: '2035-01-02T00:00:00.000Z',
      });
      searchUserIds.push(olderB.id, olderA.id, newer.id);
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

      const result = await caller.admin.codeReviews.searchUsers({
        query: `order-search-`,
      });

      expect(result.map(user => user.id)).toEqual([newer.id, olderA.id, olderB.id]);
    });

    it('limits results to 20 rows', async () => {
      const prefix = `limit-search-${Date.now()}`;
      const users = await Promise.all(
        Array.from({ length: 21 }, (_, index) => {
          const tag = String(index).padStart(2, '0');
          return insertTestUser({
            id: `${prefix}-${tag}`,
            google_user_email: `${prefix}-${tag}@example.com`,
            google_user_name: `Limit Search ${tag}`,
          });
        })
      );
      searchUserIds.push(...users.map(user => user.id));
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

      const result = await caller.admin.codeReviews.searchUsers({
        query: `${prefix}-`,
      });

      expect(result).toHaveLength(20);
    });
  });
});
