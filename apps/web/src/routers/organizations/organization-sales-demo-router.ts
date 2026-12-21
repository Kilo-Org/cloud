import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { NOT_LIVE_SALES_DEMO, restoreSalesDemoOrganization } from '@/lib/organizations/sales-demo';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import {
  organizationMemberMutationProcedure,
  resolveOrganizationAccessWithRoles,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  adminAuditErrorCode,
  organizationActionTarget,
  recordAdminAction,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

export const organizationSalesDemoRouter = createTRPCRouter({
  reset: organizationMemberMutationProcedure.mutation(async ({ input, ctx }) => {
    const access = await resolveOrganizationAccessWithRoles(ctx, input.organizationId, ['owner']);
    const elevated = access.kind !== 'member';
    const audit = {
      action: 'organization.elevated_write' as const,
      target: organizationActionTarget(input.organizationId),
      message: 'organizations.salesDemo.reset (staff-elevated organization write)',
      metadata: { path: 'organizations.salesDemo.reset' },
    };

    try {
      const result = await db.transaction(async tx => {
        const organizationId = await restoreSalesDemoOrganization({
          organizationId: input.organizationId,
          actorUser: ctx.user,
          txn: tx,
        });

        const [org] = await tx
          .select({ name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, organizationId))
          .limit(1);

        return {
          organizationId,
          organizationName: org?.name ?? '',
        };
      });
      invalidateOrganizationEntitlementCache(result.organizationId);
      if (elevated) await recordAdminAction(ctx, audit);
      return result;
    } catch (error) {
      if (elevated) {
        await recordAdminAction(ctx, {
          ...audit,
          outcome: 'failure',
          errorCode: adminAuditErrorCode(error),
        });
      }
      if (error instanceof Error && error.message === NOT_LIVE_SALES_DEMO) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization is not a live sales demo',
        });
      }
      throw error;
    }
  }),
});
