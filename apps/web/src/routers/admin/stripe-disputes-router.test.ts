import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as StripeDisputesModule from '@/lib/stripe/disputes';
import type * as StripeDisputesRouterModule from '@/routers/admin/stripe-disputes-router';
import type { RouterCaller, SessionCallerForRouterOptions } from '@/routers/router-test-caller';
import type * as WebSessionRevocationModule from '@kilocode/web-shared/lib/web-session-revocation';

import { cleanupDbForTest, db, Pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  admin_action_audit_logs,
  organizations,
  stripe_dispute_actions,
  stripe_dispute_cases,
  type User,
} from '@kilocode/db/schema';
import {
  StripeDisputeActionStatus,
  StripeDisputeActionType,
  StripeDisputeCaseStatus,
  StripeDisputeOwnerClassification,
} from '@kilocode/db/schema-types';
import { eq } from 'drizzle-orm';

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    disputes: { close: jest.fn(), retrieve: jest.fn() },
    invoices: { list: jest.fn() },
    invoicePayments: { list: jest.fn() },
    refunds: { create: jest.fn() },
    subscriptions: { cancel: jest.fn(), retrieve: jest.fn() },
    subscriptionSchedules: { release: jest.fn(), retrieve: jest.fn() },
    errors: { StripeInvalidRequestError: class StripeInvalidRequestError extends Error {} },
  };
  return { client, getStripeClient: async () => client };
});

jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  ...jest.requireActual<typeof WebSessionRevocationModule>(
    '@kilocode/web-shared/lib/web-session-revocation'
  ),
  revokeWebSessions: jest.fn(async () => undefined),
}));

async function adminAuditRows(actorId: string) {
  return db
    .select({
      action: admin_action_audit_logs.action,
      outcome: admin_action_audit_logs.outcome,
      target_type: admin_action_audit_logs.target_type,
      target_id: admin_action_audit_logs.target_id,
      metadata: admin_action_audit_logs.metadata,
    })
    .from(admin_action_audit_logs)
    .where(eq(admin_action_audit_logs.actor_id, actorId));
}

let StripeDisputeCaseActionError: typeof StripeDisputesModule.StripeDisputeCaseActionError;
let disputeAcceptTRPCError: typeof StripeDisputesRouterModule.disputeAcceptTRPCError;
type TestCaller = {
  admin: { disputes: RouterCaller<typeof StripeDisputesRouterModule.adminStripeDisputesRouter> };
};
let createSessionCallerForUser: (
  userId: string,
  opts?: SessionCallerForRouterOptions
) => Promise<TestCaller>;

beforeAll(async () => {
  ({ StripeDisputeCaseActionError } = await import('@/lib/stripe/disputes'));
  const [
    { disputeAcceptTRPCError: acceptTRPCError, adminStripeDisputesRouter },
    { createTRPCRouter },
    { createSessionCallerForRouter },
  ] = await Promise.all([
    import('@/routers/admin/stripe-disputes-router'),
    import('@kilocode/web-shared/lib/trpc/init'),
    import('@/routers/router-test-caller'),
  ]);
  disputeAcceptTRPCError = acceptTRPCError;
  const testRouter = createTRPCRouter({
    admin: createTRPCRouter({ disputes: adminStripeDisputesRouter }),
  });
  createSessionCallerForUser = (userId, opts) =>
    createSessionCallerForRouter(testRouter, userId, opts);
});

let admin: User;
let creditManager: User;
let nonAdmin: User;
let personalOwner: User;

function extractSql(calls: unknown[][]): string[] {
  return calls.map(call => {
    const first = call[0];
    if (typeof first === 'string') return first;
    if (first && typeof first === 'object' && 'text' in first) {
      return String((first as { text?: unknown }).text ?? '');
    }
    return '';
  });
}

beforeEach(async () => {
  await cleanupDbForTest();
  admin = await insertTestUser({
    google_user_email: `admin-disputes-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
  creditManager = await insertTestUser({
    google_user_email: `credit-manager-disputes-${Math.random()}@admin.example.com`,
    is_admin: true,
    can_manage_credits: true,
  });
  nonAdmin = await insertTestUser({
    google_user_email: `non-admin-disputes-${Math.random()}@example.com`,
  });
  personalOwner = await insertTestUser({
    google_user_email: `personal-disputes-${Math.random()}@example.com`,
  });
});

describe('admin disputes router', () => {
  it('rejects non-admin users', async () => {
    const caller = await createSessionCallerForUser(nonAdmin.id);

    await expect(caller.admin.disputes.list({ page: 1, limit: 25 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('rejects an admin without credit management permission when accepting a dispute', async () => {
    const caseId = crypto.randomUUID();
    const caller = await createSessionCallerForUser(admin.id);

    await expect(caller.admin.disputes.accept({ caseId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await adminAuditRows(admin.id)).toEqual([
      {
        action: 'stripe_dispute.accept',
        outcome: 'failure',
        target_type: null,
        target_id: null,
        metadata: { errorCode: 'FORBIDDEN' },
      },
    ]);
  });

  it('maps admin-actionable accept errors to bad request', () => {
    const error = disputeAcceptTRPCError(
      new StripeDisputeCaseActionError('Dispute case is not actionable')
    );

    expect(error.code).toBe('BAD_REQUEST');
    expect(error.message).toBe('Dispute case is not actionable');
  });

  it('maps unexpected accept failures to internal server error', () => {
    const error = disputeAcceptTRPCError(new Error('Stripe close failed'));

    expect(error.code).toBe('INTERNAL_SERVER_ERROR');
    expect(error.message).toBe('Stripe close failed');
  });

  it('lists dispute cases with owner joins, filters, and action history', async () => {
    const [organization] = await db
      .insert(organizations)
      .values({ name: 'Disputed Org', stripe_customer_id: 'cus_disputed_org' })
      .returning();
    const [personalCase] = await db
      .insert(stripe_dispute_cases)
      .values({
        stripe_dispute_id: 'dp_personal_list',
        stripe_event_id: 'evt_personal_list',
        stripe_charge_id: 'ch_personal_list',
        stripe_payment_intent_id: 'pi_personal_list',
        stripe_customer_id: personalOwner.stripe_customer_id,
        amount_minor_units: 2900,
        currency: 'usd',
        dispute_reason: 'fraudulent',
        stripe_status: 'needs_response',
        owner_classification: StripeDisputeOwnerClassification.Personal,
        kilo_user_id: personalOwner.id,
        status: StripeDisputeCaseStatus.NeedsAction,
        status_reason: 'Canonical personal owner matched; admin action required',
        stripe_created_at: '2026-05-28 10:11:12.123+00',
        evidence_due_by: '2026-05-29 10:11:12.123+00',
        synced_at: '2026-05-28 10:12:12.123+00',
      })
      .returning({ id: stripe_dispute_cases.id });
    await db.insert(stripe_dispute_cases).values({
      stripe_dispute_id: 'dp_org_list',
      stripe_event_id: 'evt_org_list',
      stripe_charge_id: 'ch_org_list',
      stripe_customer_id: 'cus_disputed_org',
      amount_minor_units: 7200,
      currency: 'usd',
      dispute_reason: 'general',
      stripe_status: 'warning_needs_response',
      owner_classification: StripeDisputeOwnerClassification.Organization,
      organization_id: organization.id,
      status: StripeDisputeCaseStatus.ReviewRequired,
      status_reason: 'Manual organization review required',
      stripe_created_at: '2026-05-27 10:11:12.123+00',
      evidence_due_by: '2026-05-30 10:11:12.123+00',
      synced_at: '2026-05-27 10:12:12.123+00',
    });
    await db.insert(stripe_dispute_actions).values({
      case_id: personalCase.id,
      action_type: StripeDisputeActionType.StripeAcceptance,
      target_key: 'stripe_dispute:dp_personal_list',
      status: StripeDisputeActionStatus.Completed,
      attempt_count: 1,
      completed_at: '2026-05-28 10:13:12.123+00',
      result_code: 'lost',
      result_reference_id: 'dp_personal_list',
    });

    const caller = await createSessionCallerForUser(admin.id);
    const summary = await caller.admin.disputes.summary();
    const needsAction = await caller.admin.disputes.list({ page: 1, limit: 25 });
    const organizationReview = await caller.admin.disputes.list({
      page: 1,
      limit: 25,
      status: 'review_required',
      ownerClassification: 'organization',
    });

    expect(summary).toEqual({ pendingCount: 1 });
    expect(needsAction.pagination).toEqual({ page: 1, limit: 25, total: 1, totalPages: 1 });
    expect(needsAction.rows[0]).toEqual(
      expect.objectContaining({
        stripeDisputeId: 'dp_personal_list',
        ownerClassification: 'personal',
        status: 'needs_action',
        stripeCreatedAt: '2026-05-28T10:11:12.123Z',
        evidenceDueBy: '2026-05-29T10:11:12.123Z',
        user: {
          id: personalOwner.id,
          email: personalOwner.google_user_email,
          name: personalOwner.google_user_name,
        },
      })
    );
    expect(needsAction.rows[0]?.actions[0]).toEqual(
      expect.objectContaining({
        actionType: 'stripe_acceptance',
        status: 'completed',
        completedAt: '2026-05-28T10:13:12.123Z',
      })
    );
    expect(organizationReview.rows).toHaveLength(1);
    expect(organizationReview.rows[0]).toEqual(
      expect.objectContaining({
        stripeDisputeId: 'dp_org_list',
        ownerClassification: 'organization',
        organization: { id: organization.id, name: 'Disputed Org' },
        user: null,
      })
    );
    expect(organizationReview.rows[0]?.actions).toEqual([]);
  });

  it('orders dispute actions by created_at desc then id desc and returns empty arrays', async () => {
    const [withActions] = await db
      .insert(stripe_dispute_cases)
      .values({
        stripe_dispute_id: 'dp_action_order',
        stripe_event_id: 'evt_action_order',
        owner_classification: StripeDisputeOwnerClassification.Personal,
        kilo_user_id: personalOwner.id,
        status: StripeDisputeCaseStatus.NeedsAction,
        stripe_created_at: '2026-05-28 10:11:12.123+00',
        evidence_due_by: '2026-05-29 10:11:12.123+00',
      })
      .returning({ id: stripe_dispute_cases.id });
    await db.insert(stripe_dispute_cases).values({
      stripe_dispute_id: 'dp_no_actions',
      stripe_event_id: 'evt_no_actions',
      owner_classification: StripeDisputeOwnerClassification.Unmatched,
      status: StripeDisputeCaseStatus.ReviewRequired,
      stripe_created_at: '2026-05-27 10:11:12.123+00',
      evidence_due_by: '2026-05-30 10:11:12.123+00',
    });
    const newestActionId = '00000000-0000-4000-8000-000000000031';
    const tieHigherId = '00000000-0000-4000-8000-000000000033';
    const tieLowerId = '00000000-0000-4000-8000-000000000032';
    await db.insert(stripe_dispute_actions).values([
      {
        id: tieLowerId,
        case_id: withActions.id,
        action_type: StripeDisputeActionType.StripeAcceptance,
        target_key: 'stripe_dispute:dp_action_order:lower',
        status: StripeDisputeActionStatus.Completed,
        attempt_count: 1,
        created_at: '2026-05-28 10:15:00.000+00',
      },
      {
        id: tieHigherId,
        case_id: withActions.id,
        action_type: StripeDisputeActionType.StripeAcceptance,
        target_key: 'stripe_dispute:dp_action_order:higher',
        status: StripeDisputeActionStatus.Failed,
        attempt_count: 2,
        created_at: '2026-05-28 10:15:00.000+00',
      },
      {
        id: newestActionId,
        case_id: withActions.id,
        action_type: StripeDisputeActionType.UserBlock,
        target_key: 'user:personalOwner',
        status: StripeDisputeActionStatus.Queued,
        attempt_count: 0,
        created_at: '2026-05-28 10:16:00.000+00',
      },
    ]);

    const caller = await createSessionCallerForUser(admin.id);
    const result = await caller.admin.disputes.list({ page: 1, limit: 25, status: 'all' });

    const actionCase = result.rows.find(row => row.stripeDisputeId === 'dp_action_order');
    const emptyCase = result.rows.find(row => row.stripeDisputeId === 'dp_no_actions');
    expect(actionCase?.actions.map(action => action.id)).toEqual([
      newestActionId,
      tieHigherId,
      tieLowerId,
    ]);
    expect(actionCase?.actions.map(action => action.createdAt)).toEqual([
      '2026-05-28T10:16:00.000Z',
      '2026-05-28T10:15:00.000Z',
      '2026-05-28T10:15:00.000Z',
    ]);
    expect(emptyCase?.actions).toEqual([]);
  });

  it('prioritizes needs_action only for status all and omits the constant term when filtered', async () => {
    await db.insert(stripe_dispute_cases).values([
      {
        stripe_dispute_id: 'dp_order_needs_action',
        stripe_event_id: 'evt_order_needs_action',
        owner_classification: StripeDisputeOwnerClassification.Personal,
        status: StripeDisputeCaseStatus.NeedsAction,
        stripe_created_at: '2026-05-28 10:11:12.123+00',
        evidence_due_by: '2026-06-02 10:11:12.123+00',
      },
      {
        stripe_dispute_id: 'dp_order_review_early',
        stripe_event_id: 'evt_order_review_early',
        owner_classification: StripeDisputeOwnerClassification.Unmatched,
        status: StripeDisputeCaseStatus.ReviewRequired,
        stripe_created_at: '2026-05-27 10:11:12.123+00',
        evidence_due_by: '2026-06-01 10:11:12.123+00',
      },
      {
        stripe_dispute_id: 'dp_order_review_late',
        stripe_event_id: 'evt_order_review_late',
        owner_classification: StripeDisputeOwnerClassification.Unmatched,
        status: StripeDisputeCaseStatus.ReviewRequired,
        stripe_created_at: '2026-05-26 10:11:12.123+00',
        evidence_due_by: '2026-06-03 10:11:12.123+00',
      },
    ]);

    const caller = await createSessionCallerForUser(admin.id);
    const poolSpy = jest.spyOn(Pool.prototype, 'query');
    let allResult: Awaited<ReturnType<typeof caller.admin.disputes.list>> | undefined;
    let filteredResult: Awaited<ReturnType<typeof caller.admin.disputes.list>> | undefined;
    let statements: string[] = [];
    try {
      allResult = await caller.admin.disputes.list({ page: 1, limit: 25, status: 'all' });
      filteredResult = await caller.admin.disputes.list({
        page: 1,
        limit: 25,
        status: 'review_required',
      });
    } finally {
      statements = extractSql(poolSpy.mock.calls as unknown as unknown[][]);
      poolSpy.mockRestore();
    }

    expect(allResult?.rows.map(row => row.stripeDisputeId)).toEqual([
      'dp_order_needs_action',
      'dp_order_review_early',
      'dp_order_review_late',
    ]);
    expect(filteredResult?.rows.map(row => row.stripeDisputeId)).toEqual([
      'dp_order_review_early',
      'dp_order_review_late',
    ]);
    expect(filteredResult?.pagination).toEqual({ page: 1, limit: 25, total: 2, totalPages: 1 });

    const pageStatements = statements.filter(statement => statement.includes('jsonb_agg'));
    expect(pageStatements).toHaveLength(2);
    expect(pageStatements[0]).toMatch(/ORDER BY\s+"page"\."status" =/i);
    expect(pageStatements[0]).toContain('"page"."evidence_due_by" ASC NULLS LAST');
    expect(pageStatements[1]).not.toMatch(/"page"\."status" =/i);
    expect(pageStatements[1]).toContain('"page"."evidence_due_by" ASC NULLS LAST');
  });

  it('returns the true total on an out-of-range page with one aggregated rows query', async () => {
    await db.insert(stripe_dispute_cases).values([
      {
        stripe_dispute_id: 'dp_range_one',
        stripe_event_id: 'evt_range_one',
        owner_classification: StripeDisputeOwnerClassification.Unmatched,
        status: StripeDisputeCaseStatus.ReviewRequired,
        stripe_created_at: '2026-05-27 10:11:12.123+00',
        evidence_due_by: '2026-06-01 10:11:12.123+00',
      },
      {
        stripe_dispute_id: 'dp_range_two',
        stripe_event_id: 'evt_range_two',
        owner_classification: StripeDisputeOwnerClassification.Unmatched,
        status: StripeDisputeCaseStatus.ReviewRequired,
        stripe_created_at: '2026-05-26 10:11:12.123+00',
        evidence_due_by: '2026-06-02 10:11:12.123+00',
      },
    ]);

    const caller = await createSessionCallerForUser(admin.id);
    const poolSpy = jest.spyOn(Pool.prototype, 'query');
    let result: Awaited<ReturnType<typeof caller.admin.disputes.list>> | undefined;
    try {
      result = await caller.admin.disputes.list({
        page: 5,
        limit: 2,
        status: 'review_required',
      });
    } finally {
      const statements = extractSql(poolSpy.mock.calls as unknown as unknown[][]).filter(
        statement => /stripe_(dispute|early_fraud)/i.test(statement)
      );
      poolSpy.mockRestore();

      expect(statements).toHaveLength(2);
      expect(statements.every(statement => !/count\(\*\)\s+OVER\(\)/i.test(statement))).toBe(true);
      const countStatements = statements.filter(statement =>
        /select\s+count\(\*\)/i.test(statement)
      );
      expect(countStatements).toHaveLength(1);
      expect(countStatements[0]).toContain('"stripe_dispute_cases"');
      expect(
        statements.filter(statement => statement.includes('stripe_dispute_actions'))
      ).toHaveLength(1);

      const pageStatement = statements.find(statement => statement.includes('jsonb_agg'));
      expect(pageStatement).toBeDefined();
      expect(pageStatement).toContain('jsonb_build_object');
      expect(pageStatement).toContain('from (select');
      expect(pageStatement).toContain(') "page"');
      expect(pageStatement).toMatch(
        /ORDER BY\s+"stripe_dispute_actions"\."created_at" DESC,\s*"stripe_dispute_actions"\."id" DESC/i
      );
      const subqueryStart = pageStatement?.indexOf('from (select') ?? -1;
      const subqueryEnd = pageStatement?.indexOf(') "page"') ?? -1;
      const subquerySql = pageStatement?.slice(subqueryStart, subqueryEnd) ?? '';
      expect(subquerySql).toMatch(/LIMIT/i);
      expect(subquerySql).toMatch(/OFFSET/i);
      expect(subquerySql).not.toMatch(/left join/i);
    }

    expect(result?.rows).toEqual([]);
    expect(result?.pagination).toEqual({ page: 5, limit: 2, total: 2, totalPages: 1 });
  });

  it('records the accepting admin and the dispute case in the admin audit log', async () => {
    const [caseRow] = await db
      .insert(stripe_dispute_cases)
      .values({
        stripe_dispute_id: 'dp_accept_audit',
        stripe_event_id: 'evt_accept_audit',
        stripe_charge_id: 'ch_accept_audit',
        stripe_customer_id: personalOwner.stripe_customer_id,
        amount_minor_units: 2900,
        currency: 'usd',
        dispute_reason: 'fraudulent',
        stripe_status: 'needs_response',
        owner_classification: StripeDisputeOwnerClassification.Personal,
        kilo_user_id: personalOwner.id,
        status: StripeDisputeCaseStatus.NeedsAction,
        status_reason: 'Canonical personal owner matched; admin action required',
      })
      .returning({ id: stripe_dispute_cases.id });
    const { client } = jest.requireMock('@kilocode/web-shared/lib/stripe-client') as {
      client: { disputes: { close: jest.Mock<() => Promise<unknown>> } };
    };
    client.disputes.close.mockResolvedValue({ id: 'dp_accept_audit', status: 'lost' });
    const caller = await createSessionCallerForUser(creditManager.id);

    await expect(caller.admin.disputes.accept({ caseId: caseRow.id })).resolves.toEqual({
      status: 'accepted',
      failures: [],
    });

    expect(await adminAuditRows(creditManager.id)).toEqual([
      {
        action: 'stripe_dispute.accept',
        outcome: 'success',
        target_type: 'stripe_dispute',
        target_id: caseRow.id,
        metadata: { status: 'accepted', failureCount: 0 },
      },
    ]);
  });

  it('records a failure row when the dispute case cannot be accepted', async () => {
    const caseId = crypto.randomUUID();
    const caller = await createSessionCallerForUser(creditManager.id);

    await expect(caller.admin.disputes.accept({ caseId })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    expect(await adminAuditRows(creditManager.id)).toEqual([
      {
        action: 'stripe_dispute.accept',
        outcome: 'failure',
        target_type: 'stripe_dispute',
        target_id: caseId,
        metadata: { errorCode: 'BAD_REQUEST' },
      },
    ]);
  });
});
