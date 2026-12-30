import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  organizationBillingProcedure,
  organizationBillingMemberMutationProcedure,
  OrganizationIdInputSchema,
} from '@kilocode/web-shared/routers/organizations/utils';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { auto_top_up_configs, organizations } from '@kilocode/db/schema';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import {
  AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS,
  AUTO_TOP_UP_DISPUTE_DISABLED_MESSAGE,
  OrgAutoTopUpAmountCentsSchema,
  OrgAutoTopUpThresholdCentsSchema,
  DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS,
  isAutoTopUpDisputeDisabled,
  isValidOrgAutoTopUpSettings,
  parseOrgAutoTopUpThresholdCents,
} from '@kilocode/web-shared/lib/autoTopUpConstants';
import type { OrgAutoTopUpAmountCents } from '@kilocode/web-shared/lib/autoTopUpConstants';
import { createOrgAutoTopUpSetupCheckoutSession } from '@/lib/organizations/organization-auto-top-up';
import { findOrganizationAcceptedDisputeReason } from '@/lib/organizations/organization-auto-top-up-dispute';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';
import {
  invalidatePaymentMethodInfoCache,
  retrievePaymentMethodInfo,
} from '@/lib/stripePaymentMethodInfo';
import {
  reportChargeAttempted,
  ipCountryFromHeaders,
  ja4FromHeaders,
} from '@kilocode/web-shared/lib/bouncer/credit-events';
import { assertChargeAllowed } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import {
  findOrganizationPayerFamily,
  type OrganizationPayerFamily,
} from '@kilocode/worker-utils/account-access';

/**
 * Durably enqueues the bouncer `charge.attempted` for an org auto-top-up setup checkout. Callers
 * await it: the enqueue is a database insert (no bouncer HTTP), so it stays cheap, and a DB error
 * propagates instead of being floated.
 */
async function reportOrgAutoTopUpAttempt(params: {
  organizationId: string;
  userId: string;
  amountCents: number;
  ip?: string | null;
  headers?: Headers;
  payerFamily: OrganizationPayerFamily | null;
}): Promise<void> {
  if (!params.payerFamily) {
    return;
  }
  await reportChargeAttempted({
    flow: 'auto_topup',
    userId: params.userId,
    orgId: params.organizationId,
    amountCents: params.amountCents,
    accountCreatedAt: params.payerFamily.payerRootCreatedAt,
    accountUsedMicrodollars: params.payerFamily.payerMicrodollarsUsed,
    ip: params.ip,
    ipCountry: ipCountryFromHeaders(params.headers),
    ja4: ja4FromHeaders(params.headers),
    payerFamily: params.payerFamily,
  });
}

function assertValidSettings(amountCents: number, thresholdCents: number): void {
  if (!isValidOrgAutoTopUpSettings(amountCents, thresholdCents)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Top up amount must be at least the balance threshold',
    });
  }
}

export async function getOrganizationAutoTopUpConfigRow(organizationId: string) {
  // Middleware already rejects soft-deleted organizations; keep the predicate so a direct
  // read of the query cannot return one either.
  const [row] = await db
    .select({
      autoTopUpEnabled: organizations.auto_top_up_enabled,
      stripePaymentMethodId: auto_top_up_configs.stripe_payment_method_id,
      amountCents: auto_top_up_configs.amount_cents,
      thresholdCents: auto_top_up_configs.threshold_cents,
    })
    .from(organizations)
    .leftJoin(
      auto_top_up_configs,
      and(
        eq(auto_top_up_configs.owned_by_organization_id, organizations.id),
        isNotNull(auto_top_up_configs.owned_by_organization_id)
      )
    )
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);

  return row;
}

export const organizationAutoTopUpRouter = createTRPCRouter({
  getConfig: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingRead })
    .query(async ({ input }) => {
      const { organizationId } = input;

      const row = await getOrganizationAutoTopUpConfigRow(organizationId);
      if (!row) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }

      const paymentMethod = await retrievePaymentMethodInfo(row.stripePaymentMethodId);
      const amountCents =
        (row.amountCents as OrgAutoTopUpAmountCents | null) ?? DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS;
      const thresholdCents = parseOrgAutoTopUpThresholdCents(row.thresholdCents ?? undefined);
      return { enabled: row.autoTopUpEnabled, amountCents, thresholdCents, paymentMethod };
    }),

  toggle: organizationBillingMemberMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        currentEnabled: z.boolean(),
        amountCents: OrgAutoTopUpAmountCentsSchema.optional(),
        thresholdCents: OrgAutoTopUpThresholdCentsSchema.optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, currentEnabled, amountCents, thresholdCents } = input;

      if (currentEnabled) {
        // Disabling auto-top-up
        await db
          .update(organizations)
          .set({ auto_top_up_enabled: false })
          .where(eq(organizations.id, organizationId));
        return { enabled: false } as const;
      } else {
        // Validate settings and check the dispute lock before asking Bouncer or touching Stripe.
        const existingConfig = await db.query.auto_top_up_configs.findFirst({
          where: eq(auto_top_up_configs.owned_by_organization_id, organizationId),
        });
        const precheckAmount =
          amountCents ?? existingConfig?.amount_cents ?? DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS;
        const precheckThreshold =
          thresholdCents ?? parseOrgAutoTopUpThresholdCents(existingConfig?.threshold_cents);
        assertValidSettings(precheckAmount, precheckThreshold);

        const existingDisabledReason = existingConfig?.disabled_reason;
        const precheckDisputeReason = isAutoTopUpDisputeDisabled(existingDisabledReason)
          ? existingDisabledReason
          : await findOrganizationAcceptedDisputeReason(organizationId);
        if (precheckDisputeReason) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: AUTO_TOP_UP_DISPUTE_DISABLED_MESSAGE,
          });
        }

        const payerFamily = await findOrganizationPayerFamily(db, organizationId);

        // Ask Bouncer before entering the row-locking transaction or creating a Stripe customer.
        await assertChargeAllowed({
          userId: ctx.user.id,
          organizationId,
          flow: 'auto_topup',
          ip: ctx.ip,
          ja4: ja4FromHeaders(ctx.headersList),
          payerFamily,
        });

        // Enabling auto-top-up: lock the owner before the config row, then lock
        // the config row so re-enabling cannot clear an active in-flight attempt
        // lock and permit duplicate charges. Account deletion uses the same order.
        const enableState = await db.transaction(async tx => {
          await tx
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.id, organizationId))
            .for('no key update')
            .limit(1);

          const [config] = await tx
            .select()
            .from(auto_top_up_configs)
            .where(eq(auto_top_up_configs.owned_by_organization_id, organizationId))
            .for('update')
            .limit(1);

          // Re-check under the lock so a concurrent accepted dispute cannot be cleared.
          const lockedDisabledReason = config?.disabled_reason;
          const lockedDisputeReason = isAutoTopUpDisputeDisabled(lockedDisabledReason)
            ? lockedDisabledReason
            : await findOrganizationAcceptedDisputeReason(organizationId, tx);
          if (lockedDisputeReason) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: AUTO_TOP_UP_DISPUTE_DISABLED_MESSAGE,
            });
          }

          const selectedAmount =
            amountCents ?? config?.amount_cents ?? DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS;
          const selectedThreshold =
            thresholdCents ?? parseOrgAutoTopUpThresholdCents(config?.threshold_cents);
          assertValidSettings(selectedAmount, selectedThreshold);

          if (!config?.stripe_payment_method_id) {
            return { hasPaymentMethod: false as const, selectedAmount, selectedThreshold };
          }

          await tx
            .update(organizations)
            .set({ auto_top_up_enabled: true })
            .where(eq(organizations.id, organizationId));
          await tx
            .update(auto_top_up_configs)
            .set({
              disabled_reason: null,
              // Never clear an unexpired in-flight lock; only clear a stale lock
              // past AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS.
              attempt_started_at: sql`CASE
                WHEN ${auto_top_up_configs.attempt_started_at} IS NOT NULL
                  AND ${auto_top_up_configs.attempt_started_at} < NOW() - INTERVAL '${sql.raw(String(AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS))} second'
                THEN NULL
                ELSE ${auto_top_up_configs.attempt_started_at}
              END`,
              ...(amountCents != null ? { amount_cents: amountCents } : {}),
              ...(thresholdCents != null ? { threshold_cents: thresholdCents } : {}),
            })
            .where(eq(auto_top_up_configs.id, config.id));

          return { hasPaymentMethod: true as const, selectedAmount, selectedThreshold };
        });

        if (enableState.hasPaymentMethod) {
          return { enabled: true } as const;
        } else {
          const { selectedAmount, selectedThreshold } = enableState;
          // No payment method - redirect to Stripe checkout
          const stripeCustomerId = await getOrCreateStripeCustomerIdForOrganization(
            organizationId,
            undefined,
            { payerFamily }
          );

          await reportOrgAutoTopUpAttempt({
            organizationId,
            userId: ctx.user.id,
            amountCents: selectedAmount,
            ip: ctx.ip,
            headers: ctx.headersList,
            payerFamily,
          });

          const redirectUrl = await createOrgAutoTopUpSetupCheckoutSession(
            ctx.user.id,
            organizationId,
            stripeCustomerId,
            selectedAmount,
            selectedThreshold,
            payerFamily
          );

          if (!redirectUrl) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to create checkout session',
            });
          }

          return { enabled: false, redirectUrl } as const;
        }
      }
    }),

  changePaymentMethod: organizationBillingMemberMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        amountCents: OrgAutoTopUpAmountCentsSchema.optional(),
        thresholdCents: OrgAutoTopUpThresholdCentsSchema.optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, amountCents, thresholdCents } = input;
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, organizationId),
      });
      const selectedAmount =
        amountCents ?? config?.amount_cents ?? DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS;
      const selectedThreshold =
        thresholdCents ?? parseOrgAutoTopUpThresholdCents(config?.threshold_cents);
      assertValidSettings(selectedAmount, selectedThreshold);

      const existingDisabledReason = config?.disabled_reason;
      const disputeReason = isAutoTopUpDisputeDisabled(existingDisabledReason)
        ? existingDisabledReason
        : await findOrganizationAcceptedDisputeReason(organizationId);
      if (disputeReason) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: AUTO_TOP_UP_DISPUTE_DISABLED_MESSAGE,
        });
      }

      const payerFamily = await findOrganizationPayerFamily(db, organizationId);

      const stripeCustomerId = await getOrCreateStripeCustomerIdForOrganization(
        organizationId,
        undefined,
        { payerFamily }
      );

      await assertChargeAllowed({
        userId: ctx.user.id,
        organizationId,
        flow: 'auto_topup',
        ip: ctx.ip,
        ja4: ja4FromHeaders(ctx.headersList),
        payerFamily,
      });

      await reportOrgAutoTopUpAttempt({
        organizationId,
        userId: ctx.user.id,
        amountCents: selectedAmount,
        ip: ctx.ip,
        headers: ctx.headersList,
        payerFamily,
      });

      const redirectUrl = await createOrgAutoTopUpSetupCheckoutSession(
        ctx.user.id,
        organizationId,
        stripeCustomerId,
        selectedAmount,
        selectedThreshold,
        payerFamily
      );

      if (!redirectUrl) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create checkout session',
        });
      }

      return { redirectUrl };
    }),

  updateAmount: organizationBillingMemberMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        amountCents: OrgAutoTopUpAmountCentsSchema,
      })
    )
    .mutation(async ({ input }) => {
      const { organizationId, amountCents } = input;

      const config = await db.query.auto_top_up_configs.findFirst({
        columns: { threshold_cents: true },
        where: eq(auto_top_up_configs.owned_by_organization_id, organizationId),
      });
      assertValidSettings(amountCents, parseOrgAutoTopUpThresholdCents(config?.threshold_cents));

      await db
        .update(auto_top_up_configs)
        .set({ amount_cents: amountCents })
        .where(eq(auto_top_up_configs.owned_by_organization_id, organizationId));

      return successResult();
    }),

  updateThreshold: organizationBillingMemberMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        thresholdCents: OrgAutoTopUpThresholdCentsSchema,
      })
    )
    .mutation(async ({ input }) => {
      const { organizationId, thresholdCents } = input;

      const config = await db.query.auto_top_up_configs.findFirst({
        columns: { amount_cents: true },
        where: eq(auto_top_up_configs.owned_by_organization_id, organizationId),
      });
      assertValidSettings(
        config?.amount_cents ?? DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS,
        thresholdCents
      );

      await db
        .update(auto_top_up_configs)
        .set({ threshold_cents: thresholdCents })
        .where(eq(auto_top_up_configs.owned_by_organization_id, organizationId));

      return successResult();
    }),

  removePaymentMethod: organizationBillingMemberMutationProcedure.mutation(async ({ input }) => {
    const { organizationId } = input;

    // Lock the owner before the config row, matching the toggle, setup and dispute writers, so a
    // concurrent dispute acceptance cannot be raced by deleting the config row first.
    const paymentMethodId = await db.transaction(async tx => {
      await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .for('no key update')
        .limit(1);

      const [config] = await tx
        .select({
          stripe_payment_method_id: auto_top_up_configs.stripe_payment_method_id,
          disabled_reason: auto_top_up_configs.disabled_reason,
        })
        .from(auto_top_up_configs)
        .where(eq(auto_top_up_configs.owned_by_organization_id, organizationId))
        .for('update')
        .limit(1);

      const existingDisabledReason = config?.disabled_reason;
      const disputeReason = isAutoTopUpDisputeDisabled(existingDisabledReason)
        ? existingDisabledReason
        : await findOrganizationAcceptedDisputeReason(organizationId, tx);
      if (disputeReason) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: AUTO_TOP_UP_DISPUTE_DISABLED_MESSAGE,
        });
      }

      await tx
        .delete(auto_top_up_configs)
        .where(eq(auto_top_up_configs.owned_by_organization_id, organizationId));

      await tx
        .update(organizations)
        .set({ auto_top_up_enabled: false })
        .where(eq(organizations.id, organizationId));

      return config?.stripe_payment_method_id ?? null;
    });

    if (paymentMethodId) {
      invalidatePaymentMethodInfoCache(paymentMethodId);
    }

    return successResult();
  }),
});
