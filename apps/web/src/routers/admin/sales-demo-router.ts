import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { organizations } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import * as z from 'zod';
import { TRPCError } from '@trpc/server';
import { findUserByNormalizedEmail } from '@/lib/user';
import {
  ALREADY_OWNS_DEMO,
  createSalesDemoOrganization,
  NOT_LIVE_SALES_DEMO,
  restoreSalesDemoOrganization,
} from '@/lib/organizations/sales-demo';
import { isAllowedSalesDemoEmail } from '@/lib/organizations/sales-demo-email';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import {
  organizationActionTarget,
  recordAdminAction,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

export const salesDemoRouter = createTRPCRouter({
  create: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['sales_demo.create'] } })
    .input(z.object({ email: z.string().email() }))
    .mutation(async ({ input, ctx }) => {
      if (!isAllowedSalesDemoEmail(input.email)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'Only emails ending in @kilocode.ai or @anaconda.com can own a sales demo organization.',
        });
      }

      const targetUser = await findUserByNormalizedEmail(input.email);
      if (!targetUser) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'This user does not exist. They must sign in once first.',
        });
      }

      try {
        const organization = await withWebAuthorityWriter(async tx =>
          createSalesDemoOrganization({
            targetUser,
            adminUser: ctx.user,
            txn: tx,
          })
        );
        invalidateOrganizationEntitlementCache(organization.id);

        await recordAdminAction(ctx, {
          action: 'sales_demo.create',
          target: organizationActionTarget(organization.id),
          message: 'Created sales demo organization',
          metadata: { ownerKiloUserId: targetUser.id },
        });

        return {
          organizationId: organization.id,
          organizationName: organization.name,
        };
      } catch (error) {
        if (error instanceof Error && error.message === ALREADY_OWNS_DEMO) {
          const cause = error.cause as { organizationId: string; organizationName: string };
          // Keep this colon-delimited format in sync with CreateDemoOrganizationDialog.tsx,
          // which splits on the first colon after the prefix to recover both fields.
          throw new TRPCError({
            code: 'CONFLICT',
            message: `${ALREADY_OWNS_DEMO}:${cause.organizationId}:${cause.organizationName}`,
          });
        }
        throw error;
      }
    }),

  reset: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['sales_demo.reset'] } })
    .input(z.object({ organizationId: z.string().min(1) }))
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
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
        await recordAdminAction(ctx, {
          action: 'sales_demo.reset',
          target: organizationActionTarget(result.organizationId),
          message: 'Reset sales demo organization',
        });

        return result;
      } catch (error) {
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
