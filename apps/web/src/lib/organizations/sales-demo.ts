import { getGravatarUrl } from '@/lib/gravatar';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  compute_usage_charge,
  credit_transactions,
  exa_monthly_usage,
  exa_usage_log,
  kilocode_users,
  microdollar_usage,
  organization_invitations,
  organization_memberships,
  organization_user_limits,
  organization_user_usage,
  organizations,
  sales_demo_spend_ledger,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { deleteUsageRows } from '@kilocode/db/microdollar-usage-v2';
import { bumpOrganizationGroupPolicyRevision } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies.server';

import {
  demoOrganizationSettings,
  isLegacyTruthySalesDemoSettings,
  isSalesDemoOrganizationSettings,
  isSalesDemoSettings,
} from './sales-demo-settings';
import { populateSalesDemoUsage } from './sales-demo-usage';
import { ALREADY_OWNS_DEMO } from './sales-demo-conflict';

export { ALREADY_OWNS_DEMO };

export const SALES_DEMO_MEMBER_COUNT = 25;

export const NOT_LIVE_SALES_DEMO = 'NOT_LIVE_SALES_DEMO';

/**
 * Block reason for the shared synthetic demo members. It deliberately does not
 * use a gone/deleting prefix: the rows stay in the demo organizations for
 * member lists and usage analytics but must never be able to authenticate.
 */
export const SALES_DEMO_MEMBER_BLOCKED_REASON = 'synthetic sales demo user';

/**
 * Fixed 25 human names for the demo members. Index `n - 1` aligns with
 * `salesDemoMemberId(n)` so member `01` uses the first entry.
 */
const SALES_DEMO_MEMBER_PROFILES: ReadonlyArray<{ first: string; last: string }> = [
  { first: 'Ava', last: 'Chen' },
  { first: 'Liam', last: 'Rodriguez' },
  { first: 'Sofia', last: 'Patel' },
  { first: 'Noah', last: 'Kim' },
  { first: 'Maya', last: 'Johnson' },
  { first: 'Ethan', last: 'Nguyen' },
  { first: 'Olivia', last: 'Martinez' },
  { first: 'Lucas', last: 'Brown' },
  { first: 'Emma', last: 'Wilson' },
  { first: 'Mateo', last: 'Garcia' },
  { first: 'Isabella', last: 'Lee' },
  { first: 'Gabriel', last: 'Thompson' },
  { first: 'Chloe', last: 'Anderson' },
  { first: 'Daniel', last: 'White' },
  { first: 'Zoe', last: 'Harris' },
  { first: 'Henry', last: 'Clark' },
  { first: 'Lily', last: 'Lewis' },
  { first: 'Jack', last: 'Robinson' },
  { first: 'Grace', last: 'Walker' },
  { first: 'Owen', last: 'Hall' },
  { first: 'Mia', last: 'Young' },
  { first: 'Samuel', last: 'King' },
  { first: 'Ella', last: 'Wright' },
  { first: 'Benjamin', last: 'Scott' },
  { first: 'Nora', last: 'Green' },
];

function memberProfile(n: number): { first: string; last: string } {
  const profile = SALES_DEMO_MEMBER_PROFILES[n - 1];
  if (!profile) {
    throw new Error(`No sales demo member profile for index ${n}`);
  }
  return profile;
}

export function salesDemoMemberId(n: number): string {
  return `sales-demo-member-${String(n).padStart(2, '0')}`;
}

export function salesDemoMemberEmail(n: number): string {
  const { first, last } = memberProfile(n);
  return `${first}.${last}@harborline.ai`.toLowerCase();
}

export function salesDemoMemberName(n: number): string {
  const { first, last } = memberProfile(n);
  return `${first} ${last}`;
}

/**
 * Ensures the 25 shared demo member `kilocode_users` rows exist.
 * Returns the 25 stable ids.
 */
export async function ensureSalesDemoUsers(txn: DrizzleTransaction): Promise<string[]> {
  const ids: string[] = [];
  const values: Array<typeof kilocode_users.$inferInsert> = [];
  const blockedAt = new Date().toISOString();
  for (let n = 1; n <= SALES_DEMO_MEMBER_COUNT; n++) {
    const id = salesDemoMemberId(n);
    const email = salesDemoMemberEmail(n);
    const name = salesDemoMemberName(n);
    const imageUrl = getGravatarUrl(email, 'identicon');
    const padded = String(n).padStart(2, '0');
    values.push({
      id,
      google_user_email: email,
      google_user_name: name,
      google_user_image_url: imageUrl,
      stripe_customer_id: `cus_sales_demo_${padded}`,
      normalized_email: email,
      blocked_at: blockedAt,
      blocked_reason: SALES_DEMO_MEMBER_BLOCKED_REASON,
    });
    ids.push(id);
  }

  await txn
    .insert(kilocode_users)
    .values(values)
    .onConflictDoUpdate({
      target: kilocode_users.id,
      set: {
        google_user_email: sql`excluded.google_user_email`,
        google_user_name: sql`excluded.google_user_name`,
        google_user_image_url: sql`excluded.google_user_image_url`,
        normalized_email: sql`excluded.normalized_email`,
        blocked_at: sql`COALESCE(${kilocode_users.blocked_at}, excluded.blocked_at)`,
        blocked_reason: sql`COALESCE(${kilocode_users.blocked_reason}, excluded.blocked_reason)`,
      },
    });

  return ids;
}

/**
 * Finds the live sales demo org created by the given user, if any.
 */
export async function findLiveSalesDemoOwnedBy(
  userId: string,
  txn?: DrizzleTransaction
): Promise<Organization | null> {
  const dbOrTx = txn ?? db;
  const [row] = await dbOrTx
    .select()
    .from(organizations)
    .where(
      and(
        eq(organizations.created_by_kilo_user_id, userId),
        isNull(organizations.deleted_at),
        isSalesDemoSettings(sql`${organizations.settings}`)
      )
    )
    .limit(1);
  return row ?? null;
}

/**
 * Finds a live sales demo owned by the user using the retained legacy partial
 * unique index predicate, which also matches legacy truthy text flags such as
 * `"true"` or `"yes"`. The strict predicate above never returns those rows, so
 * they can only surface as a conflict when the legacy index blocks an insert.
 * The text predicate avoids casting so malformed settings cannot abort the lookup.
 */
async function findLiveLegacySalesDemoOwnedBy(
  userId: string,
  txn?: DrizzleTransaction
): Promise<Organization | null> {
  const dbOrTx = txn ?? db;
  const [row] = await dbOrTx
    .select()
    .from(organizations)
    .where(
      and(
        eq(organizations.created_by_kilo_user_id, userId),
        isNull(organizations.deleted_at),
        isLegacyTruthySalesDemoSettings(sql`${organizations.settings}`)
      )
    )
    .limit(1);
  return row ?? null;
}

export async function createSalesDemoOrganization(args: {
  targetUser: User;
  adminUser: User;
  txn: DrizzleTransaction;
}): Promise<Organization> {
  const { targetUser, adminUser, txn } = args;

  const existing = await findLiveSalesDemoOwnedBy(targetUser.id, txn);
  if (existing) {
    throw new Error(ALREADY_OWNS_DEMO, {
      cause: { organizationId: existing.id, organizationName: existing.name },
    });
  }

  const now = new Date();
  const oneYearFromNow = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  const [organization] = await txn
    .insert(organizations)
    .values({
      name: `Kilo Enterprise Demo (${targetUser.google_user_email})`,
      plan: 'enterprise',
      require_seats: false,
      created_by_kilo_user_id: targetUser.id,
      free_trial_end_at: oneYearFromNow.toISOString(),
      settings: demoOrganizationSettings(now),
    })
    // Do not name an arbiter: the retained legacy partial unique index and the
    // v2 index both cover live demo rows, and an arbiter tied to one predicate
    // would let a conflict on the other escape as a 23505.
    .onConflictDoNothing()
    .returning();

  if (!organization) {
    const winner =
      (await findLiveSalesDemoOwnedBy(targetUser.id, txn)) ??
      (await findLiveLegacySalesDemoOwnedBy(targetUser.id, txn));
    if (winner) {
      throw new Error(ALREADY_OWNS_DEMO, {
        cause: { organizationId: winner.id, organizationName: winner.name },
      });
    }
    throw new Error('Failed to create sales demo organization');
  }

  const demoIds = await ensureSalesDemoUsers(txn);

  // The organization was just created in this transaction and has no parent or
  // SSO policy, so all memberships can be inserted in one statement without the
  // per-member organization locks and SSO eligibility checks. The owner row
  // comes first so that an id collision keeps it as the owner.
  await txn
    .insert(organization_memberships)
    .values([
      {
        organization_id: organization.id,
        kilo_user_id: targetUser.id,
        role: 'owner',
        invited_by: adminUser.id,
      },
      ...demoIds.map(demoId => ({
        organization_id: organization.id,
        kilo_user_id: demoId,
        role: 'member' as const,
        invited_by: adminUser.id,
      })),
    ])
    .onConflictDoNothing();

  // One bump initializes the settings row at revision 1 instead of revising it
  // once per member.
  await bumpOrganizationGroupPolicyRevision(txn, organization.id, adminUser.id);

  await populateSalesDemoUsage(txn, {
    organization,
    actorUser: adminUser,
    memberIds: [...demoIds, targetUser.id],
    now,
  });

  return organization;
}

export async function restoreSalesDemoOrganization(args: {
  organizationId: string;
  actorUser: User;
  txn: DrizzleTransaction;
}): Promise<{ organizationId: string; organizationName: string }> {
  const { organizationId, actorUser, txn } = args;

  if (!actorUser) {
    throw new Error('actorUser is required');
  }

  const [org] = await txn
    .select()
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .for('update')
    .limit(1);

  if (!org || !isSalesDemoOrganizationSettings(org.settings)) {
    throw new Error(NOT_LIVE_SALES_DEMO);
  }

  const ownerId = org.created_by_kilo_user_id;

  // The deletes below destroy the org's usage and credit rows, so record the
  // discarded real spend first. `microdollars_used` includes seeded usage, so
  // subtract the seeded baseline before writing the ledger row.
  //
  // Before the seeded baseline existed this wrote the full `microdollars_used`
  // form (PR #5496). Remove the seeded subtraction once every live demo org
  // carries `sales_demo_seeded_microdollars`.
  const seeded = org.settings.sales_demo_seeded_microdollars ?? 0;
  const realSpend = Number(org.microdollars_used) - seeded;
  if (realSpend > 0) {
    await txn.insert(sales_demo_spend_ledger).values({
      organization_id: organizationId,
      owner_kilo_user_id: ownerId,
      period_start: org.settings.sales_demo_last_reset_at ?? org.created_at,
      microdollars_used: realSpend,
    });
  }

  await deleteUsageRows(txn, eq(microdollar_usage.organization_id, organizationId));
  await txn.delete(exa_usage_log).where(eq(exa_usage_log.organization_id, organizationId));
  await txn.delete(exa_monthly_usage).where(eq(exa_monthly_usage.organization_id, organizationId));
  await txn
    .delete(compute_usage_charge)
    .where(eq(compute_usage_charge.organization_id, organizationId));
  await txn
    .delete(credit_transactions)
    .where(eq(credit_transactions.organization_id, organizationId));
  await txn
    .delete(organization_invitations)
    .where(eq(organization_invitations.organization_id, organizationId));
  await txn
    .delete(organization_user_usage)
    .where(eq(organization_user_usage.organization_id, organizationId));

  const now = new Date();
  const oneYearFromNow = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  const [reloadedOrg] = await txn
    .update(organizations)
    .set({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
      microdollars_balance: 0,
      auto_top_up_enabled: false,
      plan: 'enterprise',
      require_seats: false,
      free_trial_end_at: oneYearFromNow.toISOString(),
      settings: demoOrganizationSettings(now),
    })
    .where(eq(organizations.id, organizationId))
    .returning();

  const demoIds = await ensureSalesDemoUsers(txn);

  await txn
    .delete(organization_user_limits)
    .where(eq(organization_user_limits.organization_id, organizationId));

  if (!reloadedOrg) {
    throw new Error(`Organization ${organizationId} not found after reset`);
  }

  await populateSalesDemoUsage(txn, {
    organization: reloadedOrg,
    actorUser,
    memberIds: [...demoIds, ownerId].filter((id): id is string => Boolean(id)),
    now,
  });

  return { organizationId: reloadedOrg.id, organizationName: reloadedOrg.name };
}
