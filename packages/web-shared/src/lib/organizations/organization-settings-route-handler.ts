import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createTRPCRouteHandler } from '@kilocode/web-shared/lib/trpc/route-handler';
import {
  createListAvailableModelsProcedure,
  listAvailableModelsProcedure,
} from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
import { TRPCError } from '@trpc/server';
import { OrganizationFeaturesUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import { temporarilyUnavailableResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { refuseVerifiedLegacyGatewayOrganization } from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import type { NextResponse } from 'next/server';

class LegacyGatewayOrganizationRefusal extends TRPCError {
  constructor(readonly response: NextResponse<{ error: string }>) {
    super({ code: response.status === 503 ? 'SERVICE_UNAVAILABLE' : 'FORBIDDEN' });
  }
}

function createOrganizationSettingsHandler(
  listAvailableModels: typeof listAvailableModelsProcedure
) {
  // Both REST callers retain the root-router procedure path and use the replica.
  const router = createTRPCRouter({
    organizations: createTRPCRouter({
      settings: createTRPCRouter({ listAvailableModels }),
    }),
  });
  return createTRPCRouteHandler(createCallerFactory(router), {
    fromDb: readDb,
    mapError: error => {
      if (error instanceof LegacyGatewayOrganizationRefusal) return error.response;
      if (error instanceof TRPCError && error.cause instanceof OrganizationFeaturesUnavailableError)
        return temporarilyUnavailableResponse();
      return undefined;
    },
  });
}

export const handleTRPCRequest = createOrganizationSettingsHandler(listAvailableModelsProcedure);

export const handleOrganizationCatalogRequest = createOrganizationSettingsHandler(
  createListAvailableModelsProcedure(async (ctx, organizationId) => {
    if (!ctx.authViaToken || ctx.userBearerFamily === 'uts') return;
    if (!ctx.headersList?.get(ORGANIZATION_ID_HEADER)?.trim()) return;
    const refusal = await refuseVerifiedLegacyGatewayOrganization(organizationId);
    if (refusal) throw new LegacyGatewayOrganizationRefusal(refusal.authFailedResponse);
  })
);
