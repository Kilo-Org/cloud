import { TRPCError } from '@trpc/server';
import {
  kilocode_users,
  organizations,
  stripe_dispute_actions,
  stripe_dispute_cases,
} from '@kilocode/db/schema';
import { StripeDisputeCaseStatus } from '@kilocode/db/schema-types';
import { and, count, desc, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import * as z from 'zod';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  acceptStripeDisputeCase,
  isStripeDisputeCaseActionError,
  stripeDisputeDashboardUrl,
} from '@/lib/stripe/disputes';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { creditManagerProcedure } from '@/lib/trpc/admin-procedures';
import {
  DISPUTE_OWNER_FILTER_VALUES,
  DISPUTE_STATUS_FILTER_VALUES,
} from '@/lib/stripe/dispute-policy';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

const DisputeQueueStatusSchema = z.enum(DISPUTE_STATUS_FILTER_VALUES);

const DisputeOwnerClassificationSchema = z.enum(DISPUTE_OWNER_FILTER_VALUES);

const DisputesListInputSchema = z.object({
  page: z.number().int().positive().default(1),
  limit: z.number().int().min(1).max(100).default(25),
  status: DisputeQueueStatusSchema.default('needs_action'),
  ownerClassification: DisputeOwnerClassificationSchema.default('all'),
});

export function disputeAcceptTRPCError(error: unknown): TRPCError {
  if (isStripeDisputeCaseActionError(error)) {
    return new TRPCError({
      code: 'BAD_REQUEST',
      message: error.message,
    });
  }

  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: error instanceof Error ? error.message : String(error),
  });
}

function normalizeTimestamp(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

type DisputeActionRow = {
  id: string;
  actionType: string;
  targetKey: string;
  status: string;
  attemptCount: number;
  nextRetryAt: string | null;
  lastAttemptAt: string | null;
  completedAt: string | null;
  resultCode: string | null;
  resultReferenceId: string | null;
  failureContext: string | null;
  createdAt: string;
};

export const adminStripeDisputesRouter = createTRPCRouter({
  summary: adminProcedure.query(async () => {
    const [pendingRow] = await db
      .select({ pendingCount: count() })
      .from(stripe_dispute_cases)
      .where(eq(stripe_dispute_cases.status, StripeDisputeCaseStatus.NeedsAction));

    return { pendingCount: pendingRow?.pendingCount ?? 0 };
  }),

  list: adminProcedure.input(DisputesListInputSchema).query(async ({ input }) => {
    const offset = (input.page - 1) * input.limit;
    const acceptedByUser = alias(kilocode_users, 'accepted_by_user');
    const conditions = [];
    if (input.status !== 'all') {
      conditions.push(eq(stripe_dispute_cases.status, input.status));
    }
    if (input.ownerClassification !== 'all') {
      conditions.push(eq(stripe_dispute_cases.owner_classification, input.ownerClassification));
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const page = db
      .select({
        id: stripe_dispute_cases.id,
        stripe_dispute_id: stripe_dispute_cases.stripe_dispute_id,
        stripe_event_id: stripe_dispute_cases.stripe_event_id,
        stripe_charge_id: stripe_dispute_cases.stripe_charge_id,
        stripe_payment_intent_id: stripe_dispute_cases.stripe_payment_intent_id,
        stripe_customer_id: stripe_dispute_cases.stripe_customer_id,
        amount_minor_units: stripe_dispute_cases.amount_minor_units,
        currency: stripe_dispute_cases.currency,
        dispute_reason: stripe_dispute_cases.dispute_reason,
        stripe_status: stripe_dispute_cases.stripe_status,
        owner_classification: stripe_dispute_cases.owner_classification,
        status: stripe_dispute_cases.status,
        status_reason: stripe_dispute_cases.status_reason,
        failure_context: stripe_dispute_cases.failure_context,
        stripe_created_at: stripe_dispute_cases.stripe_created_at,
        evidence_due_by: stripe_dispute_cases.evidence_due_by,
        synced_at: stripe_dispute_cases.synced_at,
        acceptance_started_at: stripe_dispute_cases.acceptance_started_at,
        next_retry_at: stripe_dispute_cases.next_retry_at,
        accepted_at: stripe_dispute_cases.accepted_at,
        enforcement_completed_at: stripe_dispute_cases.enforcement_completed_at,
        review_required_at: stripe_dispute_cases.review_required_at,
        closed_at: stripe_dispute_cases.closed_at,
        created_at: stripe_dispute_cases.created_at,
        kilo_user_id: stripe_dispute_cases.kilo_user_id,
        organization_id: stripe_dispute_cases.organization_id,
        accepted_by_kilo_user_id: stripe_dispute_cases.accepted_by_kilo_user_id,
      })
      .from(stripe_dispute_cases)
      .where(whereClause)
      .orderBy(
        ...(input.status === 'all'
          ? [sql`${stripe_dispute_cases.status} = ${StripeDisputeCaseStatus.NeedsAction} DESC`]
          : []),
        sql`${stripe_dispute_cases.evidence_due_by} ASC NULLS LAST`,
        desc(stripe_dispute_cases.stripe_created_at),
        desc(stripe_dispute_cases.created_at),
        desc(stripe_dispute_cases.id)
      )
      .limit(input.limit)
      .offset(offset)
      .as('page');

    const [rows, [countRow]] = await Promise.all([
      db
        .select({
          id: page.id,
          stripeDisputeId: page.stripe_dispute_id,
          stripeEventId: page.stripe_event_id,
          stripeChargeId: page.stripe_charge_id,
          stripePaymentIntentId: page.stripe_payment_intent_id,
          stripeCustomerId: page.stripe_customer_id,
          amountMinorUnits: page.amount_minor_units,
          currency: page.currency,
          disputeReason: page.dispute_reason,
          stripeStatus: page.stripe_status,
          ownerClassification: page.owner_classification,
          status: page.status,
          statusReason: page.status_reason,
          failureContext: page.failure_context,
          stripeCreatedAt: page.stripe_created_at,
          evidenceDueBy: page.evidence_due_by,
          syncedAt: page.synced_at,
          acceptanceStartedAt: page.acceptance_started_at,
          nextRetryAt: page.next_retry_at,
          acceptedAt: page.accepted_at,
          enforcementCompletedAt: page.enforcement_completed_at,
          reviewRequiredAt: page.review_required_at,
          closedAt: page.closed_at,
          createdAt: page.created_at,
          userId: kilocode_users.id,
          userEmail: kilocode_users.google_user_email,
          userName: kilocode_users.google_user_name,
          organizationId: organizations.id,
          organizationName: organizations.name,
          acceptedByUserId: acceptedByUser.id,
          acceptedByUserEmail: acceptedByUser.google_user_email,
          actions: sql<DisputeActionRow[]>`coalesce((
            select jsonb_agg(
              jsonb_build_object(
                'id', ${stripe_dispute_actions.id},
                'actionType', ${stripe_dispute_actions.action_type},
                'targetKey', ${stripe_dispute_actions.target_key},
                'status', ${stripe_dispute_actions.status},
                'attemptCount', ${stripe_dispute_actions.attempt_count},
                'nextRetryAt', ${stripe_dispute_actions.next_retry_at},
                'lastAttemptAt', ${stripe_dispute_actions.last_attempt_at},
                'completedAt', ${stripe_dispute_actions.completed_at},
                'resultCode', ${stripe_dispute_actions.result_code},
                'resultReferenceId', ${stripe_dispute_actions.result_reference_id},
                'failureContext', ${stripe_dispute_actions.failure_context},
                'createdAt', ${stripe_dispute_actions.created_at}
              )
              order by ${stripe_dispute_actions.created_at} desc, ${stripe_dispute_actions.id} desc
            )
            from ${stripe_dispute_actions}
            where ${stripe_dispute_actions.case_id} = ${page.id}
          ), '[]'::jsonb)`.as('actions'),
        })
        .from(page)
        .leftJoin(kilocode_users, eq(kilocode_users.id, page.kilo_user_id))
        .leftJoin(organizations, eq(organizations.id, page.organization_id))
        .leftJoin(acceptedByUser, eq(acceptedByUser.id, page.accepted_by_kilo_user_id))
        .orderBy(
          ...(input.status === 'all'
            ? [sql`${page.status} = ${StripeDisputeCaseStatus.NeedsAction} DESC`]
            : []),
          sql`${page.evidence_due_by} ASC NULLS LAST`,
          desc(page.stripe_created_at),
          desc(page.created_at),
          desc(page.id)
        ),
      db.select({ total: count() }).from(stripe_dispute_cases).where(whereClause),
    ]);

    const total = countRow?.total ?? 0;
    return {
      rows: rows.map(row => ({
        id: row.id,
        stripeDisputeId: row.stripeDisputeId,
        stripeEventId: row.stripeEventId,
        stripeChargeId: row.stripeChargeId,
        stripePaymentIntentId: row.stripePaymentIntentId,
        stripeCustomerId: row.stripeCustomerId,
        stripeDisputeUrl: stripeDisputeDashboardUrl(row.stripeDisputeId),
        amountMinorUnits: row.amountMinorUnits,
        currency: row.currency,
        disputeReason: row.disputeReason,
        stripeStatus: row.stripeStatus,
        ownerClassification: row.ownerClassification,
        status: row.status,
        statusReason: row.statusReason,
        failureContext: row.failureContext,
        stripeCreatedAt: normalizeTimestamp(row.stripeCreatedAt),
        evidenceDueBy: normalizeTimestamp(row.evidenceDueBy),
        syncedAt: normalizeTimestamp(row.syncedAt),
        acceptanceStartedAt: normalizeTimestamp(row.acceptanceStartedAt),
        nextRetryAt: normalizeTimestamp(row.nextRetryAt),
        acceptedAt: normalizeTimestamp(row.acceptedAt),
        enforcementCompletedAt: normalizeTimestamp(row.enforcementCompletedAt),
        reviewRequiredAt: normalizeTimestamp(row.reviewRequiredAt),
        closedAt: normalizeTimestamp(row.closedAt),
        createdAt: normalizeTimestamp(row.createdAt),
        user: row.userId
          ? {
              id: row.userId,
              email: row.userEmail,
              name: row.userName,
            }
          : null,
        organization: row.organizationId
          ? {
              id: row.organizationId,
              name: row.organizationName,
            }
          : null,
        acceptedBy: row.acceptedByUserId
          ? {
              id: row.acceptedByUserId,
              email: row.acceptedByUserEmail,
            }
          : null,
        actions: row.actions.map(action => ({
          id: action.id,
          actionType: action.actionType,
          targetKey: action.targetKey,
          status: action.status,
          attemptCount: action.attemptCount,
          nextRetryAt: normalizeTimestamp(action.nextRetryAt),
          lastAttemptAt: normalizeTimestamp(action.lastAttemptAt),
          completedAt: normalizeTimestamp(action.completedAt),
          resultCode: action.resultCode,
          resultReferenceId: action.resultReferenceId,
          failureContext: action.failureContext,
          createdAt: normalizeTimestamp(action.createdAt),
        })),
      })),
      pagination: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.ceil(total / input.limit),
      },
    };
  }),

  accept: creditManagerProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'stripe_dispute.accept',
        target: inputFieldTarget('stripe_dispute', 'caseId'),
      },
    })
    .input(z.object({ caseId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      try {
        const result = await acceptStripeDisputeCase({ caseId: input.caseId, actor: ctx.user });
        addAdminAuditMetadata({ status: result.status, failureCount: result.failures.length });
        return result;
      } catch (error) {
        throw disputeAcceptTRPCError(error);
      }
    }),
});
