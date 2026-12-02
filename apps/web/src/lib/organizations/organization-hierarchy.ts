import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';
import { organizations } from '@kilocode/db/schema';
import { enforceOrganizationCreationLimit } from '@kilocode/web-shared/lib/organizations/organization-creation-limit';
import { TRPCError } from '@trpc/server';
import { and, eq, isNull } from 'drizzle-orm';
import { lockOrganizationHierarchyMutations } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { enqueueInheritedMembershipReconciliation } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

export const childOrganizationSettings = {
  suppress_trial_messaging: true,
};

export async function lockCurrentOrganizationHierarchy(
  tx: DrizzleTransaction,
  organizationId: string,
  nextParentId?: string | null
): Promise<string | null> {
  const selection = { parentId: organizations.parent_organization_id };
  const target = eq(organizations.id, organizationId);
  const [before] = await tx.select(selection).from(organizations).where(target);
  await lockOrganizationHierarchyMutations(tx, [organizationId, before?.parentId, nextParentId]);
  const [current] = await tx.select(selection).from(organizations).where(target);
  if (current?.parentId !== before?.parentId) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Organization hierarchy changed; retry the operation',
    });
  }
  return current?.parentId ?? null;
}

/**
 * A sub-organization shares its parent's Anthropic user profile. Locking the
 * parent row until commit makes a profile the AI gateway stores on it meanwhile
 * wait, so the gateway's share to live sub-organizations sees this one.
 */
export async function getParentAnthropicUserProfileId(
  txn: DrizzleTransaction,
  parentOrganizationId: string
): Promise<string | null> {
  const [parentOrganization] = await txn
    .select({ anthropic_user_profile_id: organizations.anthropic_user_profile_id })
    .from(organizations)
    .where(eq(organizations.id, parentOrganizationId))
    .for('share');
  return parentOrganization?.anthropic_user_profile_id ?? null;
}

export async function validateParentOrganizationChange(
  organizationId: string,
  parentOrganizationId: string | null,
  txn: DrizzleTransaction
) {
  const [organization] = await txn
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);

  if (!organization) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Organization not found',
    });
  }

  if (!parentOrganizationId) {
    return;
  }

  if (organizationId === parentOrganizationId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'An organization cannot be its own parent',
    });
  }

  const [childOrganization] = await txn
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      and(
        eq(organizations.parent_organization_id, organizationId),
        isNull(organizations.deleted_at)
      )
    )
    .limit(1);

  if (childOrganization) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Cannot add a parent to an organization that already has child organizations',
    });
  }

  let currentParentId: string | null = parentOrganizationId;
  const visitedOrganizationIds = new Set<string>();

  while (currentParentId) {
    if (currentParentId === organizationId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Cannot create a cycle in the organization hierarchy',
      });
    }

    if (visitedOrganizationIds.has(currentParentId)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Existing organization hierarchy contains a cycle',
      });
    }
    visitedOrganizationIds.add(currentParentId);

    const [parentOrganization] = await txn
      .select({ parent_organization_id: organizations.parent_organization_id })
      .from(organizations)
      .where(and(eq(organizations.id, currentParentId), isNull(organizations.deleted_at)))
      .limit(1);

    if (!parentOrganization) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Parent organization not found',
      });
    }

    if (currentParentId === parentOrganizationId && parentOrganization.parent_organization_id) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Cannot add child organizations to an organization that is already a child',
      });
    }

    currentParentId = parentOrganization.parent_organization_id;
  }
}

/**
 * Directory-sync bindings, written in the same statement as the row.
 *
 * They have to land inside this function's transaction. Stripe provisioning
 * runs after it commits and can fail, so a binding written afterwards leaves a
 * live sub-organization carrying none of these columns — invisible to the
 * lookups keyed on them, and duplicated by every retry.
 */
type DirectoryOrganizationBinding = {
  directory_id: string;
  directory_group_id: string;
  directory_idp_id: string;
};

export async function createChildOrganization(
  name: string,
  parent:
    | string
    | {
        resolveParentId: (tx: DrizzleTransaction) => Promise<string>;
        directoryBinding: DirectoryOrganizationBinding;
      },
  userId?: string
) {
  const organization = await db.transaction(async tx => {
    const parentOrganizationId =
      typeof parent === 'string' ? parent.toLowerCase() : await parent.resolveParentId(tx);
    await lockOrganizationHierarchyMutations(tx, [parentOrganizationId]);
    if (typeof parent !== 'string' && (await parent.resolveParentId(tx)) !== parentOrganizationId) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Directory organization changed; retry the operation',
      });
    }

    if (userId) await enforceOrganizationCreationLimit(tx, userId);

    const [parentOrganization] = await tx
      .select({
        plan: organizations.plan,
        anthropic_user_profile_id: organizations.anthropic_user_profile_id,
      })
      .from(organizations)
      .where(and(eq(organizations.id, parentOrganizationId), isNull(organizations.deleted_at)))
      .limit(1)
      .for('share');

    if (!parentOrganization) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Parent organization not found',
      });
    }

    const [createdOrganization] = await tx
      .insert(organizations)
      .values({
        name,
        plan: parentOrganization.plan,
        require_seats: false,
        free_trial_end_at: null,
        parent_organization_id: parentOrganizationId,
        anthropic_user_profile_id: parentOrganization.anthropic_user_profile_id,
        settings: {
          enable_usage_limits: false,
          code_indexing_enabled: true,
          ...childOrganizationSettings,
        },
        ...(typeof parent === 'string' ? undefined : parent.directoryBinding),
      })
      .returning();

    await validateParentOrganizationChange(createdOrganization.id, parentOrganizationId, tx);
    // The parent's owner/admin/billing_manager members inherit the new child from this point.
    await enqueueInheritedMembershipReconciliation(tx, createdOrganization.id);
    return createdOrganization;
  });

  await getOrCreateStripeCustomerIdForOrganization(organization.id);
  return organization;
}
