import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createTRPCRouteHandler } from '@kilocode/web-shared/lib/trpc/route-handler';
import { createListAvailableModelsProcedure } from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
import { TRPCError } from '@trpc/server';
import { refuseVerifiedLegacyGatewayOrganization } from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { NextRequest, type NextResponse } from 'next/server';

class LegacyGatewayOrganizationRefusal extends TRPCError {
  constructor(readonly response: NextResponse<{ error: string }>) {
    super({ code: response.status === 503 ? 'SERVICE_UNAVAILABLE' : 'FORBIDDEN' });
  }
}

const listAvailableModels = createListAvailableModelsProcedure(async (ctx, organizationId) => {
  if (!ctx.authViaToken || ctx.userBearerFamily === 'uts') return;
  const refusal = await refuseVerifiedLegacyGatewayOrganization(organizationId);
  if (refusal) throw new LegacyGatewayOrganizationRefusal(refusal.authFailedResponse);
});

// Both REST callers retain the root-router procedure path and use the replica.
const router = createTRPCRouter({
  organizations: createTRPCRouter({
    settings: createTRPCRouter({ listAvailableModels }),
  }),
});

const handleCatalogRequest = createTRPCRouteHandler(createCallerFactory(router), {
  fromDb: readDb,
  mapError: error => {
    if (error instanceof LegacyGatewayOrganizationRefusal) return error.response;
    return undefined;
  },
});

export const handleOrganizationCatalogRequest: typeof handleCatalogRequest = (
  request,
  handler,
  uts
) => {
  const organizationHeader = request.headers.get(ORGANIZATION_ID_HEADER);
  if (organizationHeader === null || organizationHeader.trim() !== '') {
    return handleCatalogRequest(request, handler, uts);
  }
  const headers = new Headers(request.headers);
  headers.delete(ORGANIZATION_ID_HEADER);
  return handleCatalogRequest(
    new NextRequest(request.url, { method: request.method, headers }),
    handler,
    uts
  );
};
