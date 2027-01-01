import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { kilo_pass_org_agreements, type Organization } from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import { desc, eq } from 'drizzle-orm';
import * as z from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  KILO_PASS_CADENCES,
  KILO_PASS_ORG_AGREEMENT_STATES,
  KILO_PASS_ORG_BONUS_MODES,
  KILO_PASS_ORG_BONUS_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KILO_PASS_ORG_PROCESSING_RUN_STATES,
  KILO_PASS_ORG_SUMMARY_STATES,
  KILO_PASS_TIERS,
  KiloPassOrgAgreementState,
  type KiloPassOrgTerms,
} from '@kilocode/app-shared/commerce';
import { organizationKiloPassService } from '@/lib/kilo-pass-org/service';
import {
  getActiveKiloPassSeatSubscription,
  OrganizationKiloPassSeatSubscriptionRequiredError,
} from '@/lib/kilo-pass-org/seat-subscription';
import { listKiloPassOrganizationInvoices } from '@/lib/kilo-pass-org/billing-history';
import {
  createOrganizationKiloPassCheckout,
  reconcileOrganizationKiloPassPayment,
  resumeOrganizationKiloPassCancellation,
  scheduleOrganizationKiloPassCancellation,
} from '@/lib/kilo-pass-org/stripe-adapter';
import { OrganizationKiloPassCheckoutScheduleError } from '@/lib/kilo-pass-org/cancellation-schedule';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';
import {
  ipCountryFromHeaders,
  ja4FromHeaders,
} from '@kilocode/web-shared/lib/bouncer/credit-events';
import { assertChargeAllowed } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import {
  billingHistoryResponseSchema,
  mapStripeInvoiceToBillingHistoryEntry,
} from '@/lib/subscriptions/subscription-center';
import {
  OrganizationIdInputSchema,
  organizationBillingProcedure,
  organizationBillingMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';

const TierSchema = z.enum(KILO_PASS_TIERS);
const AllocationSchema = z.object({
  childOrganizationId: z.uuid(),
  passCount: z.number().int().nonnegative(),
});
const AllocationsSchema = z
  .array(AllocationSchema)
  .refine(
    allocations =>
      new Set(allocations.map(allocation => allocation.childOrganizationId)).size ===
      allocations.length,
    { message: 'Each child organization can appear at most once' }
  );
const BillingHistoryInputSchema = OrganizationIdInputSchema.extend({
  cursor: z.string().optional(),
});

const OrganizationKiloPassStateSchema = z.enum(KILO_PASS_ORG_SUMMARY_STATES);
const CommercialStateSchema = z.enum(KILO_PASS_ORG_AGREEMENT_STATES);
const BonusStateSchema = z.enum(KILO_PASS_ORG_BONUS_STATES);
const ProcessingConditionSchema = z.enum(KILO_PASS_ORG_PROCESSING_CONDITIONS);
const TermsSchema: z.ZodType<KiloPassOrgTerms> = z.object({
  tier: TierSchema,
  tierName: z.string().min(1),
  pricePerPassUsd: z.number().nonnegative(),
  baseCreditsPerPassUsd: z.number().nonnegative(),
  bonusCreditsPerPassUsd: z.number().nonnegative(),
  unlockSpendPerPassUsd: z.number().nonnegative(),
  bonusMode: z.enum(KILO_PASS_ORG_BONUS_MODES),
});

const TimestampSchema = z.iso.datetime();
const WindowSchema = z.object({ startsAt: TimestampSchema, endsAt: TimestampSchema });
const AllocationKindSchema = z.enum(['parent', 'child']);
const CadenceSchema = z.enum(KILO_PASS_CADENCES);
const SummaryOutputSchema = z.object({
  state: OrganizationKiloPassStateSchema,
  commercialState: CommercialStateSchema.nullable(),
  processingCondition: ProcessingConditionSchema.nullable(),
  agreement: z
    .object({
      tier: TierSchema,
      cadence: CadenceSchema,
      paidSeatCount: z.number().int().nonnegative(),
      planVersion: z.number().int().nonnegative(),
      paidThrough: TimestampSchema.nullable(),
      terms: TermsSchema,
    })
    .nullable(),
});
const SetupOutputSchema = z.object({
  paidSeatCount: z.number().int().nonnegative(),
  cadence: CadenceSchema,
  renewalAt: TimestampSchema,
  planVersion: z.number().int().nonnegative(),
  children: z.array(z.object({ id: z.uuid(), name: z.string().min(1) })),
  terms: z.array(TermsSchema),
});
const CurrentAllocationSchema = z.object({
  organizationId: z.uuid(),
  organizationName: z.string().min(1),
  passCount: z.number().int().nonnegative(),
  kind: AllocationKindSchema,
  hasProratedCredits: z.boolean(),
  baseCreditsMicrodollars: z.number().int().nonnegative(),
  qualifyingSpendMicrodollars: z.number().int().nonnegative(),
  unlockTargetMicrodollars: z.number().int().nonnegative(),
  bonusCreditsMicrodollars: z.number().int().nonnegative(),
  bonusState: BonusStateSchema,
});
const UsageOutputSchema = z
  .object({
    tier: TierSchema,
    terms: TermsSchema,
    currentWindow: WindowSchema,
    currentAllocations: z.array(CurrentAllocationSchema),
  })
  .nullable();
const DetailOutputSchema = z.object({
  state: OrganizationKiloPassStateSchema,
  commercialState: CommercialStateSchema,
  processingCondition: ProcessingConditionSchema,
  tier: TierSchema,
  cadence: CadenceSchema,
  terms: TermsSchema,
  paidSeatCount: z.number().int().nonnegative(),
  nextPaidSeatCount: z.number().int().nonnegative(),
  planVersion: z.number().int().nonnegative(),
  paidThrough: TimestampSchema.nullable(),
  currentWindow: WindowSchema.nullable(),
  nextWindowStartsAt: TimestampSchema.nullable(),
  latestRun: z
    .object({
      id: z.uuid(),
      state: z.enum(KILO_PASS_ORG_PROCESSING_RUN_STATES),
      window: WindowSchema,
      failureCode: z.string().nullable(),
      attemptCount: z.number().int().nonnegative(),
    })
    .nullable(),
  currentAllocations: z.array(CurrentAllocationSchema),
  nextAllocations: z.array(
    z.object({
      organizationId: z.uuid(),
      organizationName: z.string().min(1),
      passCount: z.number().int().nonnegative(),
      kind: AllocationKindSchema,
    })
  ),
});
const CheckoutOutputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('payment_action'), clientSecret: z.string().min(1) }),
  z.object({ kind: z.literal('completed') }),
  z.object({ kind: z.literal('pending') }),
]);
const UpdateAllocationOutputSchema = z.object({
  planVersion: z.number().int().nonnegative(),
  nextWindowStartsAt: TimestampSchema,
});
const CancelOutputSchema = z.object({
  state: z.literal(KiloPassOrgAgreementState.CancelAtPeriodEnd),
  effectiveAt: TimestampSchema,
});
const ResumeOutputSchema = z.object({ state: z.literal(KiloPassOrgAgreementState.Active) });
const RetryRunOutputSchema = z.object({
  runId: z.uuid(),
  window: WindowSchema,
});

export type OrganizationKiloPassServiceOutputs = {
  getSummary: z.infer<typeof SummaryOutputSchema>;
  getSetup: z.infer<typeof SetupOutputSchema>;
  getDetail: z.infer<typeof DetailOutputSchema>;
  getUsage: z.infer<typeof UsageOutputSchema>;
  createCheckout: z.infer<typeof CheckoutOutputSchema>;
  updateAllocation: z.infer<typeof UpdateAllocationOutputSchema>;
  cancel: z.infer<typeof CancelOutputSchema>;
  resume: z.infer<typeof ResumeOutputSchema>;
  retryRun: z.infer<typeof RetryRunOutputSchema>;
};

/** Billing access applies only to the parent agreement owner, never a child org. */
function assertParentOrganization(organization: Organization): void {
  if (organization.parent_organization_id !== null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Kilo Pass for Organizations can only be managed from the parent organization',
    });
  }
}

const organizationParentBillingProcedure = organizationBillingProcedure.use(
  async ({ ctx, next }) => {
    assertParentOrganization(ctx.organization);
    return next();
  }
);

// Checkout and cancellation are payments on the support never-list: only a real
// owner or billing_manager membership passes.
const organizationParentBillingMemberProcedure = organizationBillingMemberProcedure.use(
  async ({ ctx, next }) => {
    assertParentOrganization(ctx.organization);
    return next();
  }
);

function rethrowServiceError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof Error && error.message === 'STALE_PLAN_VERSION') {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Pass assignments were changed elsewhere. Refresh and try again.',
    });
  }
  throw error;
}

export const organizationKiloPassRouter = createTRPCRouter({
  usage: organizationParentBillingProcedure.output(UsageOutputSchema).query(async ({ input }) => {
    return organizationKiloPassService.getUsage(input);
  }),

  summary: organizationParentBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingRead })
    .output(SummaryOutputSchema)
    .query(async ({ input }) =>
      organizationKiloPassService.getSummary({ organizationId: input.organizationId })
    ),

  eligibleSeatPurchase: organizationParentBillingProcedure
    .output(z.object({ paidSeatCount: z.number().int().nonnegative() }).nullable())
    .query(async ({ input }) => {
      const activeSeats = await getActiveKiloPassSeatSubscription(input.organizationId);
      return activeSeats ? { paidSeatCount: activeSeats.purchase.paidSeatCount } : null;
    }),

  setup: organizationParentBillingProcedure
    .output(SetupOutputSchema)
    .query(async ({ input }) =>
      organizationKiloPassService.getSetup({ organizationId: input.organizationId })
    ),

  detail: organizationParentBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingRead })
    .output(DetailOutputSchema)
    .query(async ({ input }) =>
      organizationKiloPassService.getDetail({ organizationId: input.organizationId })
    ),

  createCheckout: organizationParentBillingMemberProcedure
    .input(
      OrganizationIdInputSchema.extend({
        tier: TierSchema,
        allocations: AllocationsSchema,
      }).strict()
    )
    .output(CheckoutOutputSchema)
    .mutation(async ({ input, ctx }) => {
      await assertChargeAllowed({
        userId: ctx.user.id,
        organizationId: input.organizationId,
        flow: 'kilo_pass',
        ip: ctx.ip,
        ja4: ja4FromHeaders(ctx.headersList),
      });
      try {
        return await organizationKiloPassService.createCheckout(
          { ...input, actorUserId: ctx.user.id },
          params =>
            createOrganizationKiloPassCheckout({
              ...params,
              attempt: {
                accountCreatedAt: ctx.organization.created_at,
                accountUsedMicrodollars: ctx.organization.microdollars_used,
                ip: ctx.ip,
                ipCountry: ipCountryFromHeaders(ctx.headersList),
                ja4: ja4FromHeaders(ctx.headersList),
              },
            })
        );
      } catch (error) {
        if (error instanceof OrganizationKiloPassSeatSubscriptionRequiredError) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Kilo Pass for Organizations is added to a paid seat subscription. Subscribe to seats first, then add Kilo Pass.',
          });
        }
        if (error instanceof OrganizationKiloPassCheckoutScheduleError) {
          if (error.reason === 'schedule_conflict') {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message:
                'Your seat subscription has another scheduled change. Cancel that change or wait for it to take effect before buying Kilo Pass.',
            });
          }
          throw new TRPCError({
            code: 'CONFLICT',
            message:
              'We could not prepare your seat subscription for Kilo Pass. Kilo Pass was not added. Try again in a few minutes.',
          });
        }
        throw error;
      }
    }),

  reconcilePayment: organizationParentBillingProcedure
    .output(z.object({ activated: z.boolean() }))
    .mutation(async ({ input }) => ({
      activated: await reconcileOrganizationKiloPassPayment(input.organizationId),
    })),

  billingHistory: organizationParentBillingProcedure
    .input(BillingHistoryInputSchema)
    .output(billingHistoryResponseSchema)
    .query(async ({ input, ctx }) => {
      const agreements = await db
        .select({
          itemId: kilo_pass_org_agreements.provider_seat_add_on_item_id,
          subscriptionId: kilo_pass_org_agreements.provider_subscription_id,
        })
        .from(kilo_pass_org_agreements)
        .where(eq(kilo_pass_org_agreements.parent_organization_id, input.organizationId))
        .orderBy(desc(kilo_pass_org_agreements.created_at));
      const billedAgreements = agreements.filter(
        agreement =>
          typeof agreement.itemId === 'string' && !agreement.itemId.startsWith('pending:')
      );
      const itemIds = new Set(
        billedAgreements
          .map(agreement => agreement.itemId)
          .filter((itemId): itemId is string => typeof itemId === 'string')
      );
      if (!itemIds.size) {
        return { entries: [], hasMore: false, cursor: null };
      }
      const subscriptionIds = billedAgreements.every(
        agreement =>
          typeof agreement.subscriptionId === 'string' && agreement.subscriptionId.length > 0
      )
        ? billedAgreements.map(agreement => agreement.subscriptionId as string)
        : undefined;

      const customerId = await getOrCreateStripeCustomerIdForOrganization(
        input.organizationId,
        undefined,
        { organization: ctx.organization }
      );
      const stripe = await getStripeClient();
      const history = await listKiloPassOrganizationInvoices({
        customerId,
        itemIds,
        subscriptionIds,
        cursor: input.cursor,
        listInvoices: params => stripe.invoices.list(params),
      });
      return {
        entries: history.invoices.map(mapStripeInvoiceToBillingHistoryEntry),
        hasMore: history.hasMore,
        cursor: history.cursor,
      };
    }),

  updateAllocation: organizationParentBillingProcedure
    .input(
      OrganizationIdInputSchema.extend({
        expectedPlanVersion: z.number().int().nonnegative(),
        allocations: AllocationsSchema,
      }).strict()
    )
    .output(UpdateAllocationOutputSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        return await organizationKiloPassService.updateAllocation({
          ...input,
          actorUserId: ctx.user.id,
        });
      } catch (error) {
        return rethrowServiceError(error);
      }
    }),

  cancel: organizationParentBillingMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingWrite, utsOrganizationBound: true })
    .output(CancelOutputSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        return await organizationKiloPassService.cancel(
          {
            organizationId: input.organizationId,
            actorUserId: ctx.user.id,
          },
          scheduleOrganizationKiloPassCancellation
        );
      } catch (error) {
        if (error instanceof Error && error.message === 'SCHEDULE_REWRITE_UNSAFE') {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'A different subscription change is already scheduled. Cancel it before scheduling Kilo Pass cancellation.',
          });
        }
        throw error;
      }
    }),

  resume: organizationParentBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingWrite, utsOrganizationBound: true })
    .output(ResumeOutputSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        return await organizationKiloPassService.resume(
          {
            organizationId: input.organizationId,
            actorUserId: ctx.user.id,
          },
          resumeOrganizationKiloPassCancellation
        );
      } catch (error) {
        if (error instanceof Error && error.message === 'SCHEDULE_REWRITE_UNSAFE') {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'This subscription schedule cannot be safely resumed automatically.',
          });
        }
        throw error;
      }
    }),

  retryRun: organizationParentBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingWrite, utsOrganizationBound: true })
    .input(OrganizationIdInputSchema.extend({ runId: z.uuid() }).strict())
    .output(RetryRunOutputSchema)
    .mutation(async ({ input, ctx }) =>
      organizationKiloPassService.retryRun({ ...input, actorUserId: ctx.user.id })
    ),
});
