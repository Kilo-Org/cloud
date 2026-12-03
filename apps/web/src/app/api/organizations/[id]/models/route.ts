import { NextResponse, type NextRequest } from 'next/server';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { CATALOG_CACHE_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/handlers/catalog-cache-headers';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { getUserFromRuntimeUtsBearer } from '@kilocode/web-shared/lib/user/server';
import { loadAvailableModelsForOrganization } from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';

/**
 * A Cloud Agent runtime's read of its organization's model catalog. It admits only the runtime's
 * delegated UTS token for exactly this organization; with the selector off the route does not exist.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (process.env.KILO_API_RUNTIME_CATALOG_ACCEPT !== 'true') {
    return new NextResponse(null, { status: 404 });
  }
  const organizationId = (await params).id;
  const auth = await getUserFromRuntimeUtsBearer(request.headers, {
    scope: KILO_API_UTS_SCOPES.runtimeOrganizationModelsRead,
    organizationId,
    requiresSession: true,
    runtimeActor: 'cloud-agent-next',
  });
  if (!auth.user) return auth.authFailedResponse;
  const result = await loadAvailableModelsForOrganization({
    userId: auth.user.id,
    organizationId,
    audience: 'member',
    allowNonMember: false,
    headersList: request.headers,
    fromDb: readDb,
  });
  return NextResponse.json(
    { ...result, data: await addAutoRoutingModels(result.data) },
    { headers: CATALOG_CACHE_HEADERS.perCaller }
  );
}
