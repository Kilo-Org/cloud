import {
  baseProcedure,
  createCallerFactory,
  createTRPCRouter,
} from '@kilocode/web-shared/lib/trpc/init';
import { createTRPCRouteHandler } from '@kilocode/web-shared/lib/trpc/route-handler';
import {
  ensureOrganizationAccessAndFetchOrg,
  OrganizationIdInputSchema,
} from '@kilocode/web-shared/routers/organizations/utils';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

// REST callers retain the root-router procedure path and support allowlist key.
const router = createTRPCRouter({
  organizations: createTRPCRouter({
    withMembers: baseProcedure
      .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
      .input(OrganizationIdInputSchema)
      .query(async ({ ctx, input }) => {
        const organization = await ensureOrganizationAccessAndFetchOrg(ctx, input.organizationId);
        return {
          id: organization.id,
          name: organization.name,
          plan: organization.plan,
          settings: organization.settings,
        };
      }),
  }),
});

export const handleOrganizationReadRequest = createTRPCRouteHandler(createCallerFactory(router));
