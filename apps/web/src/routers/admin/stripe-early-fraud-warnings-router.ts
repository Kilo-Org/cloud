import { count, desc, eq, sql } from 'drizzle-orm';
import * as z from 'zod';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  kilocode_users,
  organizations,
  stripe_early_fraud_warning_cases,
} from '@kilocode/db/schema';

const EarlyFraudWarningListInputSchema = z.object({
  page: z.number().int().positive().default(1),
  limit: z.number().int().min(1).max(100).default(25),
});

function normalizeTimestamp(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export const adminStripeEarlyFraudWarningsRouter = createTRPCRouter({
  list: adminProcedure.input(EarlyFraudWarningListInputSchema).query(async ({ input }) => {
    const offset = (input.page - 1) * input.limit;
    const page = db
      .select({
        id: stripe_early_fraud_warning_cases.id,
        stripe_early_fraud_warning_id:
          stripe_early_fraud_warning_cases.stripe_early_fraud_warning_id,
        stripe_event_id: stripe_early_fraud_warning_cases.stripe_event_id,
        stripe_charge_id: stripe_early_fraud_warning_cases.stripe_charge_id,
        stripe_payment_intent_id: stripe_early_fraud_warning_cases.stripe_payment_intent_id,
        stripe_customer_id: stripe_early_fraud_warning_cases.stripe_customer_id,
        amount_minor_units: stripe_early_fraud_warning_cases.amount_minor_units,
        currency: stripe_early_fraud_warning_cases.currency,
        owner_classification: stripe_early_fraud_warning_cases.owner_classification,
        status: stripe_early_fraud_warning_cases.status,
        reason: stripe_early_fraud_warning_cases.reason,
        failure_context: stripe_early_fraud_warning_cases.failure_context,
        warning_created_at: stripe_early_fraud_warning_cases.warning_created_at,
        review_required_at: stripe_early_fraud_warning_cases.review_required_at,
        created_at: stripe_early_fraud_warning_cases.created_at,
        kilo_user_id: stripe_early_fraud_warning_cases.kilo_user_id,
        organization_id: stripe_early_fraud_warning_cases.organization_id,
      })
      .from(stripe_early_fraud_warning_cases)
      .orderBy(
        sql`${stripe_early_fraud_warning_cases.warning_created_at} DESC NULLS LAST`,
        desc(stripe_early_fraud_warning_cases.created_at),
        desc(stripe_early_fraud_warning_cases.id)
      )
      .limit(input.limit)
      .offset(offset)
      .as('page');

    const [rows, [countRow]] = await Promise.all([
      db
        .select({
          id: page.id,
          stripeEarlyFraudWarningId: page.stripe_early_fraud_warning_id,
          stripeEventId: page.stripe_event_id,
          stripeChargeId: page.stripe_charge_id,
          stripePaymentIntentId: page.stripe_payment_intent_id,
          stripeCustomerId: page.stripe_customer_id,
          amountMinorUnits: page.amount_minor_units,
          currency: page.currency,
          ownerClassification: page.owner_classification,
          status: page.status,
          reason: page.reason,
          failureContext: page.failure_context,
          warningCreatedAt: page.warning_created_at,
          reviewRequiredAt: page.review_required_at,
          createdAt: page.created_at,
          userId: kilocode_users.id,
          userEmail: kilocode_users.google_user_email,
          userName: kilocode_users.google_user_name,
          organizationId: organizations.id,
          organizationName: organizations.name,
        })
        .from(page)
        .leftJoin(kilocode_users, eq(kilocode_users.id, page.kilo_user_id))
        .leftJoin(organizations, eq(organizations.id, page.organization_id))
        .orderBy(
          sql`${page.warning_created_at} DESC NULLS LAST`,
          desc(page.created_at),
          desc(page.id)
        ),
      db.select({ total: count() }).from(stripe_early_fraud_warning_cases),
    ]);

    const total = countRow?.total ?? 0;
    return {
      rows: rows.map(row => ({
        id: row.id,
        stripeEarlyFraudWarningId: row.stripeEarlyFraudWarningId,
        stripeEventId: row.stripeEventId,
        stripeChargeId: row.stripeChargeId,
        stripePaymentIntentId: row.stripePaymentIntentId,
        stripeCustomerId: row.stripeCustomerId,
        amountMinorUnits: row.amountMinorUnits,
        currency: row.currency,
        ownerClassification: row.ownerClassification,
        status: row.status,
        reason: row.reason,
        failureContext: row.failureContext,
        warningCreatedAt: normalizeTimestamp(row.warningCreatedAt),
        reviewRequiredAt: normalizeTimestamp(row.reviewRequiredAt),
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
      })),
      pagination: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.ceil(total / input.limit),
      },
    };
  }),
});
