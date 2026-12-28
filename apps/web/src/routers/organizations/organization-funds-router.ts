import { organizations } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationBillingProcedure,
  organizationBillingMutationProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  processOrganizationExpirationsBatch,
  type OrganizationExpirationState,
} from '@kilocode/web-shared/lib/creditExpiration';
import {
  lockCreditOwners,
  transferCreditLotsBatch,
} from '@kilocode/web-shared/lib/creditAdjustments';
import { createAuditLogs } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { formatMicrodollars } from '@/lib/admin-utils';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import * as z from 'zod';

const ChildBalancesOutputSchema = z.object({
  parentBalanceMicrodollars: z.number(),
  hasExpiringCredits: z.boolean(),
  children: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      balanceMicrodollars: z.number(),
    })
  ),
});

export const MAX_DISTRIBUTE_ALLOCATIONS = 200;

const DistributeFundsInputSchema = OrganizationIdInputSchema.extend({
  allocations: z
    .array(
      z.object({
        childOrganizationId: z.uuid(),
        amountMicrodollars: z.number().int().positive(),
      })
    )
    .min(1)
    .max(MAX_DISTRIBUTE_ALLOCATIONS)
    .refine(
      allocations =>
        new Set(allocations.map(allocation => allocation.childOrganizationId)).size ===
        allocations.length,
      { message: 'Each child organization can appear at most once' }
    ),
});

const DistributeFundsOutputSchema = z.object({
  totalMovedMicrodollars: z.number(),
  childCount: z.number(),
});

async function requireDirectChildren(
  tx: DrizzleTransaction,
  parentOrganizationId: string,
  childIds: string[]
) {
  const childRows = await tx
    .select({
      id: organizations.id,
      name: organizations.name,
    })
    .from(organizations)
    .where(
      and(
        eq(organizations.parent_organization_id, parentOrganizationId),
        inArray(organizations.id, childIds),
        isNull(organizations.deleted_at)
      )
    );
  const childById = new Map(childRows.map(child => [child.id, child]));
  if (childById.size !== childIds.length) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'All recipients must be direct child organizations.',
    });
  }
  return childById;
}

export const organizationFundsRouter = createTRPCRouter({
  // Per-child balances plus the parent balance and eligibility flag, used to
  // render the fund-distribution table. Restricted to owner/billing_manager.
  childBalances: organizationBillingProcedure
    .output(ChildBalancesOutputSchema)
    .query(async ({ input }) => {
      const now = new Date();
      const [parent, childRows] = await Promise.all([
        getOrganizationById(input.organizationId),
        db
          .select({
            id: organizations.id,
            name: organizations.name,
            total_microdollars_acquired: organizations.total_microdollars_acquired,
            microdollars_used: organizations.microdollars_used,
            next_credit_expiration_at: organizations.next_credit_expiration_at,
          })
          .from(organizations)
          .where(
            and(
              eq(organizations.parent_organization_id, input.organizationId),
              isNull(organizations.deleted_at)
            )
          )
          .orderBy(asc(organizations.name)),
      ]);
      if (!parent) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }

      const dueSnapshots = [
        {
          id: parent.id,
          microdollars_used: parent.microdollars_used,
          total_microdollars_acquired: parent.total_microdollars_acquired,
          next_credit_expiration_at: parent.next_credit_expiration_at,
        },
        ...childRows.map(child => ({
          id: child.id,
          microdollars_used: child.microdollars_used,
          total_microdollars_acquired: child.total_microdollars_acquired,
          next_credit_expiration_at: child.next_credit_expiration_at,
        })),
      ].filter(
        snapshot =>
          snapshot.next_credit_expiration_at != null &&
          now >= new Date(snapshot.next_credit_expiration_at)
      );
      const expirationStates: Map<string, OrganizationExpirationState> =
        dueSnapshots.length === 0
          ? new Map()
          : await processOrganizationExpirationsBatch(dueSnapshots, now);

      const currentParent = expirationStates.get(parent.id) ?? parent;
      const children = childRows.map(child => {
        const currentChild = expirationStates.get(child.id) ?? child;
        return {
          id: child.id,
          name: child.name,
          balanceMicrodollars:
            currentChild.total_microdollars_acquired - currentChild.microdollars_used,
        };
      });

      return {
        parentBalanceMicrodollars:
          currentParent.total_microdollars_acquired - currentParent.microdollars_used,
        hasExpiringCredits: currentParent.next_credit_expiration_at != null,
        children,
      };
    }),

  distribute: organizationBillingMutationProcedure
    .input(DistributeFundsInputSchema)
    .output(DistributeFundsOutputSchema)
    .mutation(async ({ input, ctx }) => {
      const { user } = ctx;
      const { organizationId, allocations } = input;

      const totalToMoveMicrodollars = allocations.reduce(
        (sum, allocation) => sum + allocation.amountMicrodollars,
        0
      );
      const childIds = allocations.map(allocation => allocation.childOrganizationId);

      const childCount = await db.transaction(async tx => {
        // Validate before reconciling any recipient's credits; re-check once the rows are locked.
        await requireDirectChildren(tx, organizationId, childIds);
        const lockedOwnerStates = await lockCreditOwners(tx, [
          { type: 'organization', id: organizationId },
          ...childIds.map(id => ({ type: 'organization' as const, id })),
        ]);
        const childById = await requireDirectChildren(tx, organizationId, childIds);
        const [parent] = await tx
          .select()
          .from(organizations)
          .where(eq(organizations.id, organizationId));
        if (!parent) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
        }

        const parentBalance = parent.total_microdollars_acquired - parent.microdollars_used;
        if (totalToMoveMicrodollars > parentBalance) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'The total amount to distribute exceeds the available balance.',
          });
        }

        const transfers = allocations.map(allocation => {
          const child = childById.get(allocation.childOrganizationId);
          if (!child) {
            throw new TRPCError({ code: 'BAD_REQUEST', message: 'Recipient not found' });
          }
          return {
            transfer: {
              to: { type: 'organization' as const, id: child.id },
              amountMicrodollars: allocation.amountMicrodollars,
              incomingCategory: 'parent_to_child_transfer_in',
              outgoingCategory: 'parent_to_child_transfer_out',
              incomingDescription: `Transfer from parent organization ${parent.name}`,
              outgoingDescription: `Transfer to child organization ${child.name}`,
            },
            auditLog: {
              action: 'organization.funds.distribute_to_children' as const,
              actor_email: user.google_user_email,
              actor_id: user.id,
              actor_name: user.google_user_name,
              details: {
                id: 'funds.received' as const,
                amount: allocation.amountMicrodollars / 1_000_000,
                parent: parent.name,
              },
              message: `Received ${formatMicrodollars(allocation.amountMicrodollars)} from parent organization ${parent.name}`,
              organization_id: child.id,
            },
          };
        });

        await transferCreditLotsBatch(tx, {
          from: { type: 'organization', id: organizationId },
          actorId: user.id,
          transfers: transfers.map(entry => entry.transfer),
          lockedOwnerStates,
        });

        await createAuditLogs(
          [
            ...transfers.map(entry => entry.auditLog),
            {
              action: 'organization.funds.distribute_to_children',
              actor_email: user.google_user_email,
              actor_id: user.id,
              actor_name: user.google_user_name,
              details: {
                id: 'funds.distributed',
                amount: totalToMoveMicrodollars / 1_000_000,
                count: allocations.length,
              },
              message: `Distributed ${formatMicrodollars(totalToMoveMicrodollars)} to ${allocations.length} child organization${allocations.length === 1 ? '' : 's'}`,
              organization_id: organizationId,
            },
          ],
          tx
        );

        return allocations.length;
      });

      return {
        totalMovedMicrodollars: totalToMoveMicrodollars,
        childCount,
      };
    }),
});
