import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  retrieveSubscription,
  handleStopCancellation,
  handleUpdateSeatCount,
  getSubscriptionsForStripeCustomerId,
  getStripeSeatsCheckoutUrl,
  handleCancelSubscription,
  getPriceIdForPlanAndCycle,
  KNOWN_SEAT_PRICE_IDS,
  getPlanForPriceId,
} from '@/lib/stripe';
import { scheduleOrganizationPassCapacity } from '@/lib/kilo-pass-org/service';
import {
  KILO_PASS_ORG_CANCELLATION_PENDING,
  SCHEDULE_REWRITE_UNSAFE,
} from '@/lib/kilo-pass-org/cancellation-schedule';
import { getScheduledSeatDecrease } from '@/components/subscriptions/seats/scheduled-seat-decrease';
import {
  getMostRecentSeatPurchase,
  getMostRecentEndedSeatPurchase,
} from '@kilocode/web-shared/lib/organizations/organization-seat-purchases';
import { getOrganizationSeatUsage } from '@/lib/organizations/organization-seats';
import { organization_seats_purchases, type OrganizationSeatsPurchase } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, desc, ne } from 'drizzle-orm';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationBillingProcedure,
  organizationBillingMutationProcedure,
  organizationBillingMemberProcedure,
  organizationBillingMemberMutationProcedure,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import Stripe from 'stripe';
import type { StripeSubscription } from '@kilocode/web-shared/lib/stripe-subscription';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';
import { BillingCycleSchema } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  ipCountryFromHeaders,
  ja4FromHeaders,
} from '@kilocode/web-shared/lib/bouncer/credit-events';
import { assertChargeAllowed } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { isSeatLineItem } from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getStripePriceIdForKiloPass } from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';
import { getOrganizationKiloPassMetadata } from '@kilocode/web-shared/lib/kilo-pass-org/stripe-metadata';
import type { KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  billingHistoryResponseSchema,
  mapStripeInvoiceToBillingHistoryEntry,
} from '@/lib/subscriptions/subscription-center';
import {
  MIN_ORGANIZATION_SEATS,
  SubscriptionsSeatQuantitySchema,
} from '@kilocode/web-shared/lib/organizations/constants';

const SubscriptionRequestSchema = OrganizationIdInputSchema.extend({
  seats: SubscriptionsSeatQuantitySchema,
  cancelUrl: z.url(),
  plan: z.enum(['teams', 'enterprise']).optional(),
  billingCycle: BillingCycleSchema,
});

const UpdateSeatCountInputSchema = OrganizationIdInputSchema.extend({
  newSeatCount: z.number().int().min(MIN_ORGANIZATION_SEATS),
});

type OrganizationSubscriptionResponse = {
  subscription: StripeSubscription | null;
  seatsUsed: number;
  totalSeats: number;
  nextSeatCount: number | null;
  nextSeatCountEffectiveAt: string | null;
  paidSeatItemId: string | null;
  latestSeatPurchaseStatus: OrganizationSeatsPurchase['subscription_status'] | null;
};

const OrganizationSubscriptionResponseSchema: z.ZodType<OrganizationSubscriptionResponse> =
  z.object({
    subscription: z.custom<StripeSubscription>().nullable(),
    seatsUsed: z.number(),
    totalSeats: z.number(),
    nextSeatCount: z.number().int().nonnegative().nullable(),
    nextSeatCountEffectiveAt: z.string().datetime().nullable(),
    paidSeatItemId: z.string().nullable(),
    latestSeatPurchaseStatus: z
      .custom<OrganizationSeatsPurchase['subscription_status']>()
      .nullable(),
  });

const OrganizationSeatPurchaseStatusResponseSchema = z.object({
  latestSeatPurchaseStatus: z.custom<OrganizationSeatsPurchase['subscription_status']>().nullable(),
});

type OrganizationSeatPurchaseStatusResponse = z.infer<
  typeof OrganizationSeatPurchaseStatusResponseSchema
>;

const SubscriptionActionResponseSchema = z.object({
  success: z.boolean(),
  message: z.string().optional(),
});

/** Keeps the page the caller names but never its origin, so checkout only ever returns to the app. */
function appCancelUrl(cancelUrl: string): string {
  const { pathname, search } = new URL(cancelUrl);
  return `${APP_URL}${pathname.startsWith('/') ? pathname : '/'}${search}`;
}

/** The single answer for a checkout that is not resolvable or not paid. */
function checkoutSessionNotFound(): TRPCError {
  return new TRPCError({
    code: 'NOT_FOUND',
    message: 'Checkout session not found or payment not completed',
  });
}

/**
 * Runs one Stripe read and answers {@link checkoutSessionNotFound} when the
 * provider says the object does not exist. Every other provider failure keeps
 * its own error, so a transport or credential problem is not reported as a
 * missing checkout.
 */
async function readStripeOrNotFound<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (
      error instanceof Stripe.errors.StripeInvalidRequestError &&
      error.code === 'resource_missing'
    ) {
      throw checkoutSessionNotFound();
    }
    throw error;
  }
}

const UpdateSeatCountResponseSchema = z.object({
  success: z.boolean(),
  message: z.string().optional(),
  requiresAction: z.boolean().optional(),
  paymentIntentClientSecret: z.string().optional(),
});

const CursorInputSchema = OrganizationIdInputSchema.extend({
  cursor: z.string().optional(),
});

const ChangeBillingCycleInputSchema = OrganizationIdInputSchema.extend({
  targetCycle: BillingCycleSchema,
});

const BillingCycleChangeResponseSchema = z.object({
  success: z.boolean(),
  message: z.string(),
});

const ResubscribeDefaultsResponseSchema = z.object({
  // Legacy enterprise subscriptions may exceed the self-serve maximum; the
  // purchase UIs surface MAX_ORGANIZATION_SEATS_MESSAGE instead of silently
  // lowering the prefilled quantity. Keep integer/minimum validation so legacy
  // rows and Stripe quantities still reject non-whole or non-positive values.
  defaultSeatCount: z.number().int('Quantity must be a whole number').min(MIN_ORGANIZATION_SEATS),
  billingCycle: BillingCycleSchema,
});

export const organizationsSubscriptionRouter = createTRPCRouter({
  get: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingRead })
    .input(OrganizationIdInputSchema)
    .output(OrganizationSubscriptionResponseSchema)
    .query(async ({ input }): Promise<OrganizationSubscriptionResponse> => {
      const { organizationId } = input;

      const [usages, { latestPurchase, subscription }] = await Promise.all([
        getOrganizationSeatUsage(organizationId),
        (async () => {
          // Get the most recent subscription from the organization_seats_purchases table
          const latestPurchase = await getMostRecentSeatPurchase(organizationId);

          if (!latestPurchase) {
            return { latestPurchase: null, subscription: null };
          }

          // Fetch the subscription information from Stripe — including ended
          // subscriptions so the overview card can show the resubscribe UI.
          let subscription: StripeSubscription | null = null;
          try {
            subscription = await retrieveSubscription(latestPurchase.subscription_stripe_id);
          } catch (error) {
            console.error(
              `Failed to retrieve Stripe subscription ${latestPurchase.subscription_stripe_id}:`,
              error
            );
            // Continue without Stripe data - we still have the purchase record
          }

          return { latestPurchase, subscription };
        })(),
      ]);

      if (!latestPurchase) {
        return {
          subscription: null,
          seatsUsed: usages.used,
          totalSeats: usages.total,
          nextSeatCount: null,
          nextSeatCountEffectiveAt: null,
          paidSeatItemId: null,
          latestSeatPurchaseStatus: null,
        };
      }

      const paidSeatItemId =
        subscription?.items.data.find(item => KNOWN_SEAT_PRICE_IDS.has(item.price.id))?.id ?? null;
      const paidSeatItem = subscription?.items.data.find(item => item.id === paidSeatItemId);
      const { nextSeatCount, nextSeatCountEffectiveAt } = getScheduledSeatDecrease({
        currentSeatCount: usages.total,
        providerSeatCount: paidSeatItem?.quantity ?? null,
        currentPeriodEnd: paidSeatItem?.current_period_end ?? null,
      });

      return {
        subscription,
        seatsUsed: usages.used,
        totalSeats: usages.total,
        nextSeatCount,
        nextSeatCountEffectiveAt,
        paidSeatItemId,
        latestSeatPurchaseStatus: latestPurchase.subscription_status,
      };
    }),

  getLatestSeatPurchaseStatus: organizationMemberProcedure
    .input(OrganizationIdInputSchema)
    .output(OrganizationSeatPurchaseStatusResponseSchema)
    .query(async ({ input }): Promise<OrganizationSeatPurchaseStatusResponse> => {
      const latestPurchase = await getMostRecentSeatPurchase(input.organizationId);
      return {
        latestSeatPurchaseStatus: latestPurchase?.subscription_status ?? null,
      };
    }),

  getResubscribeDefaults: organizationMemberProcedure
    .input(OrganizationIdInputSchema)
    .output(ResubscribeDefaultsResponseSchema)
    .query(async ({ input }) => {
      const { organizationId } = input;

      const endedPurchase = await getMostRecentEndedSeatPurchase(organizationId);
      if (!endedPurchase) {
        return { defaultSeatCount: MIN_ORGANIZATION_SEATS, billingCycle: 'annual' as const };
      }

      // The ended row has seat_count=0. Recover the paid quantity from the
      // last active purchase for the same Stripe subscription.
      const [lastActive] = await db
        .select({
          seat_count: organization_seats_purchases.seat_count,
          billing_cycle: organization_seats_purchases.billing_cycle,
        })
        .from(organization_seats_purchases)
        .where(
          and(
            eq(organization_seats_purchases.organization_id, organizationId),
            eq(
              organization_seats_purchases.subscription_stripe_id,
              endedPurchase.subscription_stripe_id
            ),
            ne(organization_seats_purchases.subscription_status, 'ended')
          )
        )
        .orderBy(desc(organization_seats_purchases.created_at))
        .limit(1);

      // Try to derive paid-only seat count from the ended Stripe subscription.
      // seat_count in the DB includes all line items (paid + free); for resubscribe
      // we only want paid seats to avoid overcharging.
      let defaultSeatCount = Math.max(
        MIN_ORGANIZATION_SEATS,
        lastActive?.seat_count ?? MIN_ORGANIZATION_SEATS
      );
      try {
        const sub = await retrieveSubscription(endedPurchase.subscription_stripe_id);
        const paidOnly = sub.items.data
          .filter(item => KNOWN_SEAT_PRICE_IDS.has(item.price.id))
          .reduce((total, item) => total + (item.quantity ?? 0), 0);
        if (paidOnly > 0) {
          defaultSeatCount = paidOnly;
        }
      } catch {
        // Stripe retrieval failed; fall back to total seat_count from DB
      }
      const dbCycle = lastActive?.billing_cycle ?? endedPurchase.billing_cycle;
      const billingCycle = dbCycle === 'yearly' ? ('annual' as const) : ('monthly' as const);

      return { defaultSeatCount, billingCycle };
    }),

  getByStripeSessionId: organizationMemberProcedure
    .input(OrganizationIdInputSchema.extend({ sessionId: z.string().min(1) }))
    .query(async ({ input }): Promise<{ status: string }> => {
      const { organizationId, sessionId } = input;

      const organization = await getOrganizationById(organizationId);
      const ownerCustomerId = organization?.stripe_customer_id;
      if (!ownerCustomerId) {
        throw checkoutSessionNotFound();
      }

      const client = await getStripeClient();
      const session = await readStripeOrNotFound(() =>
        client.checkout.sessions.retrieve(sessionId)
      );
      const sessionCustomerId =
        typeof session.customer === 'string' ? session.customer : (session.customer?.id ?? null);
      if (sessionCustomerId !== ownerCustomerId) {
        throw checkoutSessionNotFound();
      }

      const paymentStatus = session.payment_status;
      if (paymentStatus !== 'paid') {
        throw checkoutSessionNotFound();
      }
      const sessionSubscription = session.subscription;
      if (typeof sessionSubscription === 'string') {
        // The subscription must still exist for the checkout to have completed.
        await readStripeOrNotFound(() => retrieveSubscription(sessionSubscription));
      }
      return { status: paymentStatus };
    }),

  getSubscriptionStripeUrl: organizationBillingMemberProcedure
    .input(SubscriptionRequestSchema)
    .mutation(async ({ input, ctx }) => {
      const { user } = ctx;
      const { organizationId, seats, plan } = input;
      const org = await getOrganizationById(organizationId);
      if (!org) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }
      if (org.parent_organization_id) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Manage the seat subscription through the parent organization.',
        });
      }
      const { used } = await getOrganizationSeatUsage(organizationId);
      if (used > seats) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot subscribe with fewer seats: organization is using ${used} seats, but only ${seats} were requested.`,
        });
      }
      const customerId = await getOrCreateStripeCustomerIdForOrganization(org.id);
      const subscriptions = await getSubscriptionsForStripeCustomerId(customerId);

      if (subscriptions.find(sub => sub.ended_at == null)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Organization has active subscription(s)',
        });
      }

      await assertChargeAllowed({
        userId: user.id,
        organizationId,
        flow: 'seats',
        ip: ctx.ip,
        ja4: ja4FromHeaders(ctx.headersList),
      });

      const result = await getStripeSeatsCheckoutUrl({
        kiloUserId: user.id,
        stripeCustomerId: customerId,
        quantity: seats,
        organizationId,
        cancelUrl: appCancelUrl(input.cancelUrl),
        plan: plan ?? org.plan,
        billingCycle: input.billingCycle,
        attempt: {
          accountCreatedAt: org.created_at,
          accountUsedMicrodollars: org.microdollars_used,
          ip: ctx.ip,
          ipCountry: ipCountryFromHeaders(ctx.headersList),
          ja4: ja4FromHeaders(ctx.headersList),
        },
      });
      return { url: result };
    }),

  cancel: organizationBillingMemberMutationProcedure
    .input(OrganizationIdInputSchema)
    .output(SubscriptionActionResponseSchema.extend({ message: z.string() }))
    .mutation(async ({ input }) => {
      const { organizationId } = input;

      // Get the most recent subscription from the organization_seats_purchases table
      const latestPurchase = await getMostRecentSeatPurchase(organizationId);

      if (!latestPurchase) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No subscription found for this organization',
        });
      }

      const purchase = latestPurchase;
      await handleCancelSubscription(purchase.subscription_stripe_id);

      return successResult({
        message: 'Your subscription will be canceled at the end of the current billing period.',
      });
    }),

  stopCancellation: organizationBillingMutationProcedure
    .input(OrganizationIdInputSchema)
    .output(SubscriptionActionResponseSchema)
    .mutation(async ({ input }) => {
      const { organizationId } = input;

      // Get the most recent subscription from the organization_seats_purchases table
      const latestPurchase = await getMostRecentSeatPurchase(organizationId);

      if (!latestPurchase) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No subscription found for this organization',
        });
      }

      const purchase = latestPurchase;
      const result = await handleStopCancellation(purchase.subscription_stripe_id);
      return result;
    }),

  updateSeatCount: organizationBillingMemberMutationProcedure
    .input(UpdateSeatCountInputSchema)
    .output(UpdateSeatCountResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, newSeatCount } = input;

      const { used } = await getOrganizationSeatUsage(organizationId);

      if (used > newSeatCount) {
        // If we're downgrading seats, we need to ensure the organization is not using more seats than they're allowed
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot downgrade seats: organization is using ${used} seats, but only ${newSeatCount} were requested.`,
        });
      }

      // Get the most recent subscription from the organization_seats_purchases table
      const latestPurchase = await getMostRecentSeatPurchase(organizationId);

      if (!latestPurchase) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No subscription found for this organization',
        });
      }

      const purchase = latestPurchase;
      const subscription = await retrieveSubscription(purchase.subscription_stripe_id);
      const paidSeatItem = subscription.items.data.find(item =>
        KNOWN_SEAT_PRICE_IDS.has(item.price.id)
      );
      if (!paidSeatItem) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: `No recognized paid seat item found in subscription ${purchase.subscription_stripe_id}`,
        });
      }
      const paidSeatQuantity = paidSeatItem.quantity;
      if (
        typeof paidSeatQuantity !== 'number' ||
        !Number.isInteger(paidSeatQuantity) ||
        paidSeatQuantity < 0
      ) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: `Invalid paid seat quantity in subscription ${purchase.subscription_stripe_id}`,
        });
      }
      const freeSeatCount = subscription.items.data
        .filter(item => isSeatLineItem(item) && !KNOWN_SEAT_PRICE_IDS.has(item.price.id))
        .reduce((sum, item) => sum + (item.quantity ?? 0), 0);
      const currentStripeSeatCount = paidSeatQuantity + freeSeatCount;

      if (newSeatCount > currentStripeSeatCount) {
        // An increase invoices a prorated charge; a decrease or an unchanged count does not.
        await assertChargeAllowed({
          userId: ctx.user.id,
          organizationId,
          flow: 'seats',
          ip: ctx.ip,
          ja4: ja4FromHeaders(ctx.headersList),
        });
      }

      let result: Awaited<ReturnType<typeof handleUpdateSeatCount>>;
      try {
        result = await handleUpdateSeatCount(
          purchase.subscription_stripe_id,
          newSeatCount,
          currentStripeSeatCount,
          {},
          {
            userId: ctx.user.id,
            ip: ctx.ip,
            ipCountry: ipCountryFromHeaders(ctx.headersList),
            ja4: ja4FromHeaders(ctx.headersList),
          },
          subscription
        );
      } catch (error) {
        if (error instanceof Error && error.message === KILO_PASS_ORG_CANCELLATION_PENDING) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Kilo Pass is scheduled to end. Resume Kilo Pass or wait until it ends before changing seats.',
          });
        }
        if (error instanceof Error && error.message === SCHEDULE_REWRITE_UNSAFE) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Your subscription has a scheduled change that seat updates cannot safely modify. Cancel that change before updating seats.',
          });
        }
        throw error;
      }
      if (result.success && newSeatCount < currentStripeSeatCount) {
        await scheduleOrganizationPassCapacity({
          organizationId,
          paidSeatCount: newSeatCount - freeSeatCount,
        });
      }
      return result;
    }),

  getCustomerPortalUrl: organizationBillingMemberProcedure
    .input(
      z.object({
        organizationId: z.uuid(),
        returnUrl: z.url().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const { organizationId, returnUrl } = input;

      const org = await getOrganizationById(organizationId);
      if (!org) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const customerId = await getOrCreateStripeCustomerIdForOrganization(org.id);
      const subscriptions = await getSubscriptionsForStripeCustomerId(customerId);

      if (!subscriptions.length || subscriptions.every(sub => sub.ended_at != null)) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No active subscription found for this organization',
        });
      }

      const session = await (
        await getStripeClient()
      ).billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl,
      });

      return { url: session.url };
    }),

  getBillingHistory: organizationBillingProcedure
    .input(CursorInputSchema)
    .output(billingHistoryResponseSchema)
    .query(async ({ input }) => {
      const latestPurchase = await getMostRecentSeatPurchase(input.organizationId);
      if (!latestPurchase) {
        return { entries: [], hasMore: false, cursor: null };
      }

      // A read never creates a Stripe customer: an organization without one has no invoices.
      const customerId = (await getOrganizationById(input.organizationId))?.stripe_customer_id;
      if (!customerId) {
        return { entries: [], hasMore: false, cursor: null };
      }

      const invoices = await (
        await getStripeClient()
      ).invoices.list({
        customer: customerId,
        subscription: latestPurchase.subscription_stripe_id,
        limit: 25,
        ...(input.cursor ? { starting_after: input.cursor } : {}),
      });

      return {
        entries: invoices.data.map(mapStripeInvoiceToBillingHistoryEntry),
        hasMore: invoices.has_more,
        cursor: invoices.has_more ? (invoices.data.at(-1)?.id ?? null) : null,
      };
    }),

  changeBillingCycle: organizationBillingMemberMutationProcedure
    .input(ChangeBillingCycleInputSchema)
    .output(BillingCycleChangeResponseSchema)
    .mutation(async ({ input }) => {
      const { organizationId, targetCycle } = input;

      const latestPurchase = await getMostRecentSeatPurchase(organizationId);
      if (!latestPurchase) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No subscription found for this organization',
        });
      }
      const client = await getStripeClient();

      const subscription = await retrieveSubscription(latestPurchase.subscription_stripe_id);

      // Find the paid seat item by matching against known seat price IDs,
      // not blindly using items[0] which could be a free-seat price.
      const paidSeatItem = subscription.items.data.find(item =>
        KNOWN_SEAT_PRICE_IDS.has(item.price.id)
      );
      if (!paidSeatItem) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Subscription has no recognized paid seat item',
        });
      }

      const currentInterval = paidSeatItem.price.recurring?.interval;
      const currentCycle = currentInterval === 'year' ? 'annual' : 'monthly';

      if (currentCycle === targetCycle) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Subscription is already on ${targetCycle} billing`,
        });
      }

      // Check if there's an active schedule (pending cycle change)
      const scheduleRef = subscription.schedule;
      if (scheduleRef) {
        const schedule =
          typeof scheduleRef === 'string'
            ? await client.subscriptionSchedules.retrieve(scheduleRef)
            : scheduleRef;
        if (schedule.status === 'active' || schedule.status === 'not_started') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'A billing cycle change is already scheduled. Cancel the existing change before scheduling a new one.',
          });
        }
      }

      // Derive the plan tier from the live Stripe price, not from org.plan,
      // because admins can update the org plan independently.
      const currentPriceId = paidSeatItem.price.id;
      const stripePlan = getPlanForPriceId(currentPriceId);
      if (!stripePlan) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Cannot determine plan tier from subscription price',
        });
      }
      const newPriceId = getPriceIdForPlanAndCycle(stripePlan, targetCycle);

      // Preserve ALL subscription items (handles mixed paid/free seat prices).
      // Only swap the price on the paid seat item; leave other items untouched.
      const currentItems = subscription.items.data.map(item => ({
        price: item.price.id,
        quantity: item.quantity ?? 1,
      }));
      const orgPassMetadata = getOrganizationKiloPassMetadata(subscription.metadata);
      const phase2Items = subscription.items.data.map(item => {
        const price =
          item.price.id === currentPriceId
            ? newPriceId
            : orgPassMetadata && !isSeatLineItem(item)
              ? getStripePriceIdForKiloPass({
                  tier: orgPassMetadata.tier as KiloPassTier,
                  cadence:
                    targetCycle === 'annual' ? KiloPassCadence.Yearly : KiloPassCadence.Monthly,
                })
              : item.price.id;
        return { price, quantity: item.quantity ?? 1 };
      });

      // Preserve subscription-level discounts (promotion codes, coupons).
      // Stripe schedule phases only inherit customer-level discounts by default.
      const discountIds = (subscription.discounts ?? [])
        .map(d => (typeof d === 'string' ? d : d.id))
        .filter((id): id is string => id != null);
      const phaseDiscounts =
        discountIds.length > 0 ? discountIds.map(id => ({ discount: id })) : undefined;

      let schedule: Stripe.SubscriptionSchedule;
      try {
        schedule = await client.subscriptionSchedules.create({
          from_subscription: subscription.id,
        });
      } catch (error) {
        if (
          error instanceof Error &&
          'type' in error &&
          error.type === 'StripeInvalidRequestError'
        ) {
          const current = await retrieveSubscription(subscription.id).catch(() => null);
          const attached =
            typeof current?.schedule === 'string'
              ? await client.subscriptionSchedules.retrieve(current.schedule).catch(() => null)
              : current?.schedule;
          const attachedSubscriptionId =
            typeof attached?.subscription === 'string'
              ? attached.subscription
              : attached?.subscription?.id;
          if (
            attachedSubscriptionId === subscription.id &&
            (attached?.status === 'active' || attached?.status === 'not_started')
          ) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                'A billing cycle change is already scheduled. Cancel the existing change before scheduling a new one.',
            });
          }
        }
        throw error;
      }

      const firstPhase = schedule.phases[0];
      if (!firstPhase) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Schedule has no phases',
        });
      }

      try {
        await client.subscriptionSchedules.update(schedule.id, {
          metadata: { origin: 'billing-cycle-change' },
          end_behavior: 'release',
          phases: [
            {
              items: currentItems,
              start_date: firstPhase.start_date,
              end_date: firstPhase.end_date,
              proration_behavior: 'none',
              discounts: phaseDiscounts,
            },
            {
              items: phase2Items,
              proration_behavior: 'none',
              billing_cycle_anchor: 'phase_start',
              duration: {
                interval: targetCycle === 'annual' ? 'year' : 'month',
                interval_count: 1,
              },
              discounts: phaseDiscounts,
            },
          ],
        });
      } catch (error) {
        // Release the orphaned schedule so the org isn't permanently stuck
        try {
          await client.subscriptionSchedules.release(schedule.id);
        } catch (releaseError) {
          console.error('Failed to release orphaned subscription schedule:', releaseError);
        }
        throw error;
      }

      return successResult({
        message: `Billing cycle will change to ${targetCycle} at the end of the current period.`,
      });
    }),

  cancelBillingCycleChange: organizationBillingMutationProcedure
    .input(OrganizationIdInputSchema)
    .output(BillingCycleChangeResponseSchema)
    .mutation(async ({ input }) => {
      const { organizationId } = input;

      const latestPurchase = await getMostRecentSeatPurchase(organizationId);
      if (!latestPurchase) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No subscription found for this organization',
        });
      }
      const client = await getStripeClient();

      const subscription = await retrieveSubscription(latestPurchase.subscription_stripe_id);

      const cancelScheduleRef = subscription.schedule;
      if (!cancelScheduleRef) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No pending billing cycle change to cancel',
        });
      }

      const resolvedSchedule =
        typeof cancelScheduleRef === 'string'
          ? await client.subscriptionSchedules.retrieve(cancelScheduleRef)
          : cancelScheduleRef;

      if (resolvedSchedule.status !== 'active' && resolvedSchedule.status !== 'not_started') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No pending billing cycle change to cancel',
        });
      }

      // Verify the schedule was created by the billing-cycle-change flow
      // to avoid releasing unrelated schedules.
      if (
        resolvedSchedule.metadata?.origin !== 'billing-cycle-change' ||
        resolvedSchedule.phases.length !== 2
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No pending billing cycle change to cancel',
        });
      }

      await client.subscriptionSchedules.release(resolvedSchedule.id);

      return successResult({
        message: 'Scheduled billing cycle change has been canceled.',
      });
    }),
});
