import type { Organization } from '@kilocode/db/schema';
import {
  canManageOrganizationBilling,
  hasInviteSeatCapacity,
  inviteConsumesSeat,
  ORGANIZATION_INVITE_SEAT_LIMIT_REACHED,
} from '@kilocode/app-shared/organizations';
import {
  kilocode_users,
  organization_invitations,
  organization_memberships,
  organization_seats_purchases,
  organization_membership_removals,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { isSeatConsumingRoleSql } from '@kilocode/web-shared/lib/organizations/seat-roles';
import {
  TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES,
  isTerminalOrganizationSeatPurchaseStatus,
} from '@kilocode/organization-entitlement';
import {
  eq,
  and,
  count,
  gt,
  gte,
  lt,
  isNull,
  sql,
  desc,
  inArray,
  ne,
  notInArray,
  or,
} from 'drizzle-orm';
import * as z from 'zod';
import type Stripe from 'stripe';
import {
  addUserToOrganization,
  getOrganizationMembers,
  getOrganizationById,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { isOrganizationMember } from '@kilocode/worker-utils/account-access';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  errorExceptInTest,
  logExceptInTest,
  sentryLogger,
} from '@kilocode/web-shared/lib/utils.server';
import { captureException } from '@sentry/nextjs';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { after } from 'next/server';
import {
  sendOrgCancelledEmail,
  sendOrgRenewedEmail,
  sendOrgSubscriptionEmail,
} from '@kilocode/web-shared/lib/email';
import { IS_IN_AUTOMATED_TEST } from '@kilocode/web-shared/lib/config.server';
import type {
  OrganizationPlan,
  OrganizationRole,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { OrganizationPlanSchema } from '@kilocode/web-shared/lib/organizations/organization-types';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { isSeatLineItem } from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import {
  bumpOrganizationGroupPolicyRevision,
  lockOrganizationGroupPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-groups';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { syncOrganizationSeatCount } from '@kilocode/web-shared/lib/organizations/organization-seat-purchases';
import { invalidateActiveKiloPassSeatSubscriptionCache } from '@/lib/kilo-pass-org/seat-subscription';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import { redactEmailAddressesInAuditText } from '@kilocode/web-shared/lib/redact-email-addresses-in-text';

const sentryError = sentryLogger('organization_seats', 'error');

function redactEmailAddressesInErrorChain(error: unknown): void {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    current.name = redactEmailAddressesInAuditText(current.name);
    current.message = redactEmailAddressesInAuditText(current.message);
    if (typeof current.stack === 'string') {
      current.stack = current.stack
        .split('\n')
        .map(line => redactEmailAddressesInAuditText(line))
        .join('\n');
    }
    const errorWithCode = current as Error & { code?: unknown };
    if (typeof errorWithCode.code === 'string') {
      errorWithCode.code = redactEmailAddressesInAuditText(errorWithCode.code);
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
}

function sanitizeSubscriptionEmailError(error: unknown, recipientEmail: string): unknown {
  const secrets =
    recipientEmail.length > 0 ? [recipientEmail, encodeURIComponent(recipientEmail)] : [];
  const sanitized = sanitizeErrorForTelemetry(error, secrets);
  redactEmailAddressesInErrorChain(sanitized);
  return sanitized;
}

const SubscriptionMetadataSchema = z.object({
  type: z.string(),
  kiloUserId: z.string(),
  organizationId: z.string(),
  seats: z
    .string()
    .transform((val, ctx) => {
      const parsed = Number(val);
      if (isNaN(parsed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'seats must be a valid number',
        });
        return z.NEVER;
      }
      return parsed;
    })
    .pipe(z.number().int().positive()),
  // Accept any string for planType — validated separately via getPlanTypeFromSubscription()
  // to avoid rejecting the entire event on invalid values (Org Plans 7).
  planType: z.string().optional(),
});

export type SubscriptionMetadata = z.infer<typeof SubscriptionMetadataSchema>;

async function getOrganizationSeatUsageInternal(
  organizationId: Organization['id'],
  txn?: DrizzleTransaction
): Promise<{
  used: number;
  total: number;
  organization:
    | { plan: Organization['plan']; requireSeats: Organization['require_seats'] }
    | undefined;
}> {
  const reader = txn ?? db;
  const activeMembersQuery = reader
    .select({ value: count() })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        isSeatConsumingRoleSql(organization_memberships.role),
        eq(kilocode_users.is_bot, false)
      )
    );
  const pendingInvitationsQuery = reader
    .select({ value: count() })
    .from(organization_invitations)
    .where(
      and(
        eq(organization_invitations.organization_id, organizationId),
        isSeatConsumingRoleSql(organization_invitations.role),
        isNull(organization_invitations.accepted_at),
        gt(organization_invitations.expires_at, sql`NOW()`)
      )
    );
  const organizationQuery = reader
    .select({
      plan: organizations.plan,
      requireSeats: organizations.require_seats,
      seatCount: organizations.seat_count,
      deletedAt: organizations.deleted_at,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  // A DrizzleTransaction holds a single pg client, so its queries must run
  // sequentially instead of with Promise.all. Plain db queries go to a pool.
  const [activeMembers, pendingInvitations, organizationRows] = txn
    ? [await activeMembersQuery, await pendingInvitationsQuery, await organizationQuery]
    : await Promise.all([activeMembersQuery, pendingInvitationsQuery, organizationQuery]);
  const used = (activeMembers[0]?.value ?? 0) + (pendingInvitations[0]?.value ?? 0);
  const organization = organizationRows[0];
  const total = organization && !organization.deletedAt ? organization.seatCount || 0 : 0;
  return {
    used,
    total,
    organization: organization
      ? { plan: organization.plan, requireSeats: organization.requireSeats }
      : undefined,
  };
}

export async function getOrganizationSeatUsage(
  organizationId: Organization['id'],
  txn?: DrizzleTransaction
): Promise<{ used: number; total: number }> {
  const { used, total } = await getOrganizationSeatUsageInternal(organizationId, txn);
  return { used, total };
}

/**
 * Serializes invitations and role changes that take a seat. Take it before
 * organization row locks so concurrent requests cannot take the last seat
 * twice or deadlock. Invites also use it to prevent duplicate addresses.
 */
export async function lockOrganizationInvites(
  tx: DrizzleTransaction,
  organizationId: Organization['id']
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId.toLowerCase()} || ':invite', 0))`
  );
}

/**
 * Refuses an invitation or role change that would take a seat the organization
 * does not have, using the same rule the invite dialogs show. A billing manager
 * takes no seat, so that role is never gated.
 *
 * The caller must hold {@link lockOrganizationInvites} until the write commits.
 *
 * Adding a membership directly — SCIM directory
 * sync (`directory-sync.ts`), SSO sign-in (`app/api/internal/uts/sign-in/resolve/route.ts`), the admin add-member
 * route, a sales-demo seed, or the subscription's owner grant — has never
 * enforced a seat limit and still does not, so those paths can take the last
 * seat without this lock. Widening that is a separate behaviour change.
 */
export async function assertInviteSeatCapacity(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  role: OrganizationRole
): Promise<void> {
  if (!inviteConsumesSeat(role)) {
    return;
  }
  const { used, total, organization } = await getOrganizationSeatUsageInternal(organizationId, tx);
  if (!organization) {
    throw new Error('Organization not found');
  }
  if (
    !hasInviteSeatCapacity({
      plan: organization.plan,
      requireSeats: organization.requireSeats,
      usedSeats: used,
      totalSeats: total,
    })
  ) {
    throw new Error(ORGANIZATION_INVITE_SEAT_LIMIT_REACHED);
  }
}

/**
 * Determines the organization plan type from a Stripe subscription metadata.
 * Returns null if planType is not present in subscription metadata.
 * If planType is missing, the organization's plan will not be updated (only seat_count will be updated).
 */
function getPlanTypeFromSubscription(subscription: Stripe.Subscription): OrganizationPlan | null {
  const planTypeFromSubscriptionMetadata = subscription.metadata?.planType;
  if (!planTypeFromSubscriptionMetadata) {
    return null;
  }

  const validationResult = OrganizationPlanSchema.safeParse(planTypeFromSubscriptionMetadata);
  if (validationResult.success) {
    return validationResult.data;
  }

  sentryError(
    `Invalid planType value in subscription ${subscription.id} metadata: ${planTypeFromSubscriptionMetadata}`,
    {
      subscription_id: subscription.id,
      planType_from_metadata: planTypeFromSubscriptionMetadata,
    }
  );
  return null;
}

async function handleSubscriptionEventInternal(
  subscription: Stripe.Subscription,
  idempotencyKey?: string,
  isCreation = false,
  eventCreated?: number
) {
  const meta = SubscriptionMetadataSchema.parse(subscription.metadata);
  logExceptInTest(
    `handling subscription event for ${subscription.id} for org ${meta.organizationId}`
  );

  // Reject events for deleted organizations (Error Handling 9)
  const organization = await getOrganizationById(meta.organizationId);
  if (!organization) {
    sentryError(
      `Subscription event ${subscription.id} references deleted/missing organization ${meta.organizationId}`
    );
    throw new Error(
      `Organization ${meta.organizationId} not found (deleted or missing) for subscription ${subscription.id}`
    );
  }

  // Guard against duplicate seat subscriptions (Seat Purchase 6, H1).
  // When processing a subscription creation event, verify the org doesn't
  // already have a non-ended subscription for a different Stripe subscription.
  if (isCreation) {
    const existingActive = await db
      .select({
        id: organization_seats_purchases.id,
        subscription_stripe_id: organization_seats_purchases.subscription_stripe_id,
      })
      .from(organization_seats_purchases)
      .where(
        and(
          eq(organization_seats_purchases.organization_id, meta.organizationId),
          sql`${organization_seats_purchases.subscription_status} != 'ended'`,
          sql`${organization_seats_purchases.subscription_stripe_id} != ${subscription.id}`
        )
      )
      .limit(1);

    if (existingActive.length > 0) {
      // Local state may lag behind Stripe (e.g., the delete webhook for the old
      // subscription hasn't arrived yet). Check live Stripe state before rejecting.
      let existingSub: Stripe.Subscription | undefined;
      try {
        const stripeClient = await getStripeClient();
        existingSub = await stripeClient.subscriptions.retrieve(
          existingActive[0].subscription_stripe_id
        );
      } catch {
        // If we can't verify with Stripe (e.g., network error), fail open to avoid
        // blocking valid subscriptions. The idempotency key still prevents true duplicates.
        logExceptInTest(
          `Could not verify existing subscription ${existingActive[0].subscription_stripe_id} in Stripe; allowing new subscription ${subscription.id}`
        );
      }
      if (existingSub) {
        if (!existingSub.ended_at) {
          sentryError(
            `Duplicate seat subscription detected: org ${meta.organizationId} already has a non-ended subscription ${existingActive[0].subscription_stripe_id}. Rejecting subscription ${subscription.id}.`
          );
          throw new Error(
            `Organization ${meta.organizationId} already has a non-ended seat subscription`
          );
        }
        // Stripe says the old subscription has ended; local state is stale. Allow the new one.
        logExceptInTest(
          `Existing subscription ${existingActive[0].subscription_stripe_id} for org ${meta.organizationId} is ended in Stripe but stale locally; allowing new subscription ${subscription.id}`
        );
      }
    }
  }

  const lineItems = subscription.items.data ?? [];

  // Filter to only seat-related line items, excluding non-seat products (KiloPass, KiloClaw, etc.).
  // When a subscription has multiple prices for Kilo Teams (e.g., paid seats at one price
  // and free seats at another), Stripe stores them as separate line items.
  const seatLineItems = lineItems.filter(isSeatLineItem);

  const firstSeatLineItem = seatLineItems[0];
  if (!firstSeatLineItem?.current_period_end) {
    throw new Error(`No seat line items with period end found in subscription ${subscription.id}`);
  }

  const seatCount = seatLineItems.reduce((total, item) => total + (item.quantity ?? 0), 0);

  // Calculate total amount from seat line items only (stripe amounts are in cents)
  const amountUsd = seatLineItems.reduce((total, item) => {
    const itemQuantity = item.quantity ?? 0;
    const unitAmount = item.price?.unit_amount ?? 0;
    return total + (unitAmount / 100) * itemQuantity;
  }, 0);

  // Use the billing period from the first seat line item (in seconds, not millis)
  const startDate = new Date(firstSeatLineItem.current_period_start * 1000);
  const endDate = new Date(firstSeatLineItem.current_period_end * 1000);

  // Extract billing cycle from the paid seat item's recurring interval.
  // In mixed subscriptions, seatLineItems[0] can be a free promotional seat with a
  // different cadence, so we prefer the first seat item with unit_amount > 0.
  const paidLineItem = seatLineItems.find(item => (item.price?.unit_amount ?? 0) > 0);
  const billingCycleItem = paidLineItem ?? firstSeatLineItem;
  const stripeInterval = billingCycleItem.price?.recurring?.interval;
  let billingCycleDb: 'monthly' | 'yearly';
  if (stripeInterval === 'year') {
    billingCycleDb = 'yearly';
  } else if (stripeInterval === 'month') {
    billingCycleDb = 'monthly';
  } else {
    billingCycleDb = 'monthly';
    sentryError(
      `Unrecognized recurring interval "${stripeInterval}" for subscription ${subscription.id}, defaulting to monthly`,
      { subscription_id: subscription.id, interval: stripeInterval }
    );
  }

  // Ensure metadata user is a member (Subscription Lifecycle 1-2).
  // If the user doesn't resolve, silently skip membership but continue processing.
  // If the user was previously removed (tombstone exists), do NOT re-add them.
  const metadataUser = await findUserById(meta.kiloUserId);
  if (metadataUser) {
    const [removal] = await db
      .select({ id: organization_membership_removals.id })
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, meta.organizationId),
          eq(organization_membership_removals.kilo_user_id, meta.kiloUserId)
        )
      )
      .limit(1);

    if (removal) {
      logExceptInTest(
        `Skipping membership for removed user ${meta.kiloUserId} in org ${meta.organizationId} (Subscription Lifecycle 2)`
      );
    } else if (!(await isOrganizationMember(db, meta.organizationId, meta.kiloUserId))) {
      const ssoPolicy = await resolveEffectiveOrganizationSsoPolicy(meta.organizationId);
      const protectedHuman = !metadataUser.is_bot && ssoPolicy.status === 'required';

      if (ssoPolicy.status === 'misconfigured' || protectedHuman) {
        sentryError(
          `Skipping subscription membership admission for SSO-protected organization ${meta.organizationId}`,
          {
            organization_id: meta.organizationId,
            kilo_user_id: meta.kiloUserId,
            policy_status: ssoPolicy.status,
          }
        );
      } else {
        await addUserToOrganization(meta.organizationId, meta.kiloUserId, 'owner');
      }
    }
  } else {
    sentryError(
      `Metadata user ${meta.kiloUserId} not found for subscription ${subscription.id}, skipping membership`
    );
  }

  const isSubscriptionEnded = subscription.ended_at;
  // Only update seat_count when subscription is fully active (payment succeeded).
  // For 'incomplete' or 'past_due' subscriptions, we record the purchase but don't
  // increase seat_count until payment succeeds (subscription becomes 'active').
  const isSubscriptionActive = subscription.status === 'active';
  const subscriptionStatus = isSubscriptionEnded ? 'ended' : subscription.status;
  const isTerminalEvent = isTerminalOrganizationSeatPurchaseStatus(subscriptionStatus);
  const eventCreatedSeconds =
    typeof eventCreated === 'number' && Number.isFinite(eventCreated) ? eventCreated : null;

  const didApply = await db.transaction(async tx => {
    // Take the group-policy advisory lock before the organization row lock so
    // subscription writes follow the same lock order as settings and plan updates.
    await lockOrganizationGroupPolicy(tx, meta.organizationId);
    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, meta.organizationId))
      .for('no key update');

    if (idempotencyKey) {
      const [duplicate] = await tx
        .select({ id: organization_seats_purchases.id })
        .from(organization_seats_purchases)
        .where(eq(organization_seats_purchases.idempotency_key, idempotencyKey))
        .limit(1);
      if (duplicate) {
        logExceptInTest(`Skipping update for ${idempotencyKey} - already exists`);
        return false;
      }
    }

    const [latest] = await tx
      .select({
        created_at: organization_seats_purchases.created_at,
        subscription_status: organization_seats_purchases.subscription_status,
      })
      .from(organization_seats_purchases)
      .where(
        and(
          eq(organization_seats_purchases.organization_id, meta.organizationId),
          eq(organization_seats_purchases.subscription_stripe_id, subscription.id)
        )
      )
      .orderBy(desc(organization_seats_purchases.created_at), desc(organization_seats_purchases.id))
      .limit(1);

    if (!isTerminalEvent) {
      const [existingTerminal] = await tx
        .select({ id: organization_seats_purchases.id })
        .from(organization_seats_purchases)
        .where(
          and(
            eq(organization_seats_purchases.organization_id, meta.organizationId),
            eq(organization_seats_purchases.subscription_stripe_id, subscription.id),
            inArray(organization_seats_purchases.subscription_status, [
              ...TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES,
            ])
          )
        )
        .limit(1);
      if (existingTerminal) {
        logExceptInTest(
          `Skipping non-terminal event for ${subscription.id} - subscription already reached a terminal state`
        );
        return false;
      }
    }

    const parsedLatestCreatedMs = latest ? Date.parse(latest.created_at) : Number.NaN;
    const latestCreatedMs = Number.isFinite(parsedLatestCreatedMs) ? parsedLatestCreatedMs : null;

    if (
      !isTerminalEvent &&
      eventCreatedSeconds !== null &&
      latestCreatedMs !== null &&
      eventCreatedSeconds < Math.floor(latestCreatedMs / 1000)
    ) {
      logExceptInTest(
        `Skipping stale event for ${subscription.id} - event ${eventCreatedSeconds} is older than latest ${latestCreatedMs}`
      );
      return false;
    }

    let newestExistingCreatedAt: string | undefined;
    let orgLatestInEventSecondMs: number | null = null;
    if (eventCreatedSeconds !== null) {
      const eventSecondStart = new Date(eventCreatedSeconds * 1000).toISOString();
      const eventSecondEnd = new Date((eventCreatedSeconds + 1) * 1000).toISOString();
      const [orgLatestInSecond] = await tx
        .select({ created_at: organization_seats_purchases.created_at })
        .from(organization_seats_purchases)
        .where(
          and(
            eq(organization_seats_purchases.organization_id, meta.organizationId),
            gte(organization_seats_purchases.created_at, sql`${eventSecondStart}::timestamptz`),
            lt(organization_seats_purchases.created_at, sql`${eventSecondEnd}::timestamptz`)
          )
        )
        .orderBy(
          desc(organization_seats_purchases.created_at),
          desc(organization_seats_purchases.id)
        )
        .limit(1);
      const parsedOrgLatestInSecondMs = orgLatestInSecond
        ? Date.parse(orgLatestInSecond.created_at)
        : Number.NaN;
      orgLatestInEventSecondMs = Number.isFinite(parsedOrgLatestInSecondMs)
        ? parsedOrgLatestInSecondMs
        : null;
    } else {
      const [orgLatest] = await tx
        .select({ created_at: organization_seats_purchases.created_at })
        .from(organization_seats_purchases)
        .where(eq(organization_seats_purchases.organization_id, meta.organizationId))
        .orderBy(
          desc(organization_seats_purchases.created_at),
          desc(organization_seats_purchases.id)
        )
        .limit(1);
      const parsedOrgLatestCreatedMs = orgLatest ? Date.parse(orgLatest.created_at) : Number.NaN;
      const orgLatestCreatedMs = Number.isFinite(parsedOrgLatestCreatedMs)
        ? parsedOrgLatestCreatedMs
        : null;
      newestExistingCreatedAt =
        orgLatestCreatedMs !== null &&
        (latestCreatedMs === null || orgLatestCreatedMs >= latestCreatedMs)
          ? orgLatest?.created_at
          : latest?.created_at;
    }

    const createdAtValue =
      eventCreatedSeconds !== null
        ? new Date(
            Math.max(
              eventCreatedSeconds * 1000,
              latestCreatedMs !== null ? latestCreatedMs + 1 : eventCreatedSeconds * 1000,
              orgLatestInEventSecondMs !== null
                ? orgLatestInEventSecondMs + 1
                : eventCreatedSeconds * 1000
            )
          ).toISOString()
        : newestExistingCreatedAt !== undefined
          ? sql`GREATEST(NOW(), ${newestExistingCreatedAt}::timestamptz + INTERVAL '1 millisecond')`
          : undefined;

    const { rowCount } = await tx
      .insert(organization_seats_purchases)
      .values({
        subscription_stripe_id: subscription.id,
        organization_id: meta.organizationId,
        seat_count: isSubscriptionEnded ? 0 : seatCount,
        amount_usd: isSubscriptionEnded ? 0 : amountUsd,
        ...(createdAtValue !== undefined ? { created_at: createdAtValue } : {}),
        expires_at: endDate.toISOString(),
        starts_at: startDate.toISOString(),
        // set undefined to autogen a key in the database if one is not supplied
        idempotency_key: idempotencyKey || undefined,
        subscription_status: subscriptionStatus,
        billing_cycle: billingCycleDb,
      })
      .onConflictDoNothing({ target: [organization_seats_purchases.idempotency_key] });

    if (rowCount === 0) {
      logExceptInTest(`Skipping update for ${idempotencyKey} - already exists`);
      return false;
    }

    // An unpaid subscription must not change the plan; the event that activates it does.
    const plan =
      !isSubscriptionEnded && isSubscriptionActive
        ? getPlanTypeFromSubscription(subscription)
        : null;
    if (plan !== null) {
      const terminalSubscriptions = await tx
        .selectDistinct({
          subscriptionStripeId: organization_seats_purchases.subscription_stripe_id,
        })
        .from(organization_seats_purchases)
        .where(
          and(
            eq(organization_seats_purchases.organization_id, meta.organizationId),
            inArray(organization_seats_purchases.subscription_status, [
              ...TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES,
            ])
          )
        );
      const newerConditions = [
        eq(organization_seats_purchases.organization_id, meta.organizationId),
        ne(organization_seats_purchases.subscription_stripe_id, subscription.id),
        notInArray(organization_seats_purchases.subscription_status, [
          ...TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES,
        ]),
      ];
      if (terminalSubscriptions.length > 0) {
        newerConditions.push(
          notInArray(
            organization_seats_purchases.subscription_stripe_id,
            terminalSubscriptions.map(row => row.subscriptionStripeId)
          )
        );
      }
      const newerComparisons = [
        sql`${organization_seats_purchases.starts_at} > ${startDate.toISOString()}::timestamptz`,
      ];
      if (eventCreatedSeconds !== null) {
        newerComparisons.push(
          sql`${organization_seats_purchases.created_at} > ${new Date(eventCreatedSeconds * 1000).toISOString()}::timestamptz`
        );
      }
      const [newerSubscription] = await tx
        .select({ id: organization_seats_purchases.id })
        .from(organization_seats_purchases)
        .where(and(...newerConditions, or(...newerComparisons)))
        .limit(1);
      if (!newerSubscription) {
        await bumpOrganizationGroupPolicyRevision(tx, meta.organizationId, meta.kiloUserId);
        await tx
          .update(organizations)
          .set({ plan })
          .where(eq(organizations.id, meta.organizationId));
      } else {
        logExceptInTest(
          `Skipping plan update for ${subscription.id} - newer non-terminal subscription exists`
        );
      }
    }

    if (isTerminalEvent) {
      await syncOrganizationSeatCount(tx, meta.organizationId);

      if (isSubscriptionEnded) {
        handleSubscriptionEndedNonEssential(meta);
      }
      return true;
    }

    if (!isSubscriptionActive) {
      logExceptInTest(
        `Subscription ${subscription.id} is ${subscription.status}, not updating seat_count yet`
      );
      return true;
    }

    // Sync from the active seat purchases to handle out-of-order subscription events
    // and delayed cancellations that overlap a replacement subscription.
    const { seatCount: derivedSeatCount, latestPeriodPurchaseCount } =
      await syncOrganizationSeatCount(tx, meta.organizationId);
    logExceptInTest(
      `setting seatCount to ${derivedSeatCount} for organization ${meta.organizationId}`
    );

    // send subscription updated email event..we only want to log and email if this
    // is the first seat purchase in the time period. e.g. we don't send emails when they update seats mid-month
    if (!isCreation && latestPeriodPurchaseCount === 1) {
      handleSubscriptionUpdatedNonEssential(meta, derivedSeatCount);
    }
    return true;
  });

  if (!didApply) {
    return;
  }

  invalidateOrganizationEntitlementCache(meta.organizationId);
  invalidateActiveKiloPassSeatSubscriptionCache(meta.organizationId);

  if (isCreation) {
    handleSubscriptionCreatedNonEssential(meta);
  }
}

export async function handleSubscriptionEvent(
  subscription: Stripe.Subscription,
  idempotencyKey?: string,
  isCreation = false,
  eventCreated?: number
) {
  try {
    await handleSubscriptionEventInternal(subscription, idempotencyKey, isCreation, eventCreated);
  } catch (error) {
    errorExceptInTest('Error handling subscription event:', error);
    captureException(error, {
      tags: { source: 'seat_subscription_event' },
      extra: {
        subscription: subscription.id,
        idempotencyKey,
      },
    });
    throw error;
  }
}

async function getOwnerEmailsForOrg(organizationId: string): Promise<string[]> {
  const members = await getOrganizationMembers(organizationId);
  // Only active (non-invitation) owners and billing managers — exclude pending invited members
  const activeRecipients = members.filter(
    m => canManageOrganizationBilling(m.role) && m.status === 'active'
  );
  return activeRecipients.map(o => o.email);
}

export function handleSubscriptionUpdatedNonEssential(meta: SubscriptionMetadata, seats: number) {
  if (IS_IN_AUTOMATED_TEST) {
    return;
  }
  after(async () => {
    const hog = PostHogClient();
    hog.capture({
      event: 'organization_subscription_renewed',
      distinctId: meta.kiloUserId,
      properties: { organizationId: meta.organizationId, seatCount: seats },
    });

    const emails = await getOwnerEmailsForOrg(meta.organizationId);
    if (!emails) {
      sentryError(`No owners found for org ${meta.organizationId} to send subscription email`);
      return;
    }

    for (const email of emails) {
      try {
        await sendOrgRenewedEmail(email, {
          seatCount: seats,
          organizationId: meta.organizationId,
        });
      } catch (emailError) {
        captureException(sanitizeSubscriptionEmailError(emailError, email), {
          tags: { source: 'subscription_renewed_email' },
          extra: { organizationId: meta.organizationId },
        });
      }
    }
  });
}

export function handleSubscriptionEndedNonEssential(meta: SubscriptionMetadata) {
  if (IS_IN_AUTOMATED_TEST) {
    return;
  }
  after(async () => {
    const hog = PostHogClient();
    hog.capture({
      event: 'organization_subscription_cancelled',
      distinctId: meta.kiloUserId,
      properties: { organizationId: meta.organizationId },
    });

    const emails = await getOwnerEmailsForOrg(meta.organizationId);
    if (!emails) {
      sentryError(`No owners found for org ${meta.organizationId} to send subscription email`);
      return;
    }
    for (const email of emails) {
      try {
        await sendOrgCancelledEmail(email, {
          organizationId: meta.organizationId,
        });
      } catch (emailError) {
        captureException(sanitizeSubscriptionEmailError(emailError, email), {
          tags: { source: 'subscription_cancelled_email' },
          extra: { organizationId: meta.organizationId },
        });
      }
    }
  });
}

export function handleSubscriptionCreatedNonEssential(meta: SubscriptionMetadata) {
  if (IS_IN_AUTOMATED_TEST) {
    return;
  }
  after(async () => {
    const user = await findUserById(meta.kiloUserId);
    if (!user) {
      sentryError(`Could not find user ${meta.kiloUserId} to send subscription email`);
      return;
    }

    const hog = PostHogClient();
    hog.capture({
      event: 'organization_created',
      distinctId: meta.kiloUserId,
      properties: { organizationId: meta.organizationId, seatCount: meta.seats },
    });

    try {
      await sendOrgSubscriptionEmail(user.google_user_email, {
        seatCount: meta.seats,
        organizationId: meta.organizationId,
      });
    } catch (emailError) {
      captureException(sanitizeSubscriptionEmailError(emailError, user.google_user_email), {
        tags: { source: 'subscription_created_email' },
        extra: { organizationId: meta.organizationId },
      });
    }
  });
}
