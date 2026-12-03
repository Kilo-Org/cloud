import { NextResponse, type NextRequest } from 'next/server';
import * as z from 'zod';
import { ORGANIZATION_MODEL_AUDIENCES } from '@kilocode/app-shared/organizations';
import { KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE } from '@kilocode/uts-contracts';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify/limits';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { decodeJwt } from 'jose';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { handleTRPCRequest } from '@kilocode/web-shared/lib/organizations/organization-settings-route-handler';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { loadAvailableModelsForOrganization } from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import { getUserFromRuntimeUtsBearer } from '@kilocode/web-shared/lib/user/server';
import { CATALOG_CACHE_HEADERS } from './catalog-cache-headers';
import { authorizeBenchmarkCatalog } from './benchmark-catalog-auth';

const AudienceSchema = z.enum(ORGANIZATION_MODEL_AUDIENCES).optional();

const RUNTIME_ACTOR = 'cloud-agent-next';

function isRuntimeCatalogAttempt(authorization: string | null): boolean {
  return (
    authorization
      ?.slice(0, MAX_AUTHORIZATION_LENGTH)
      .split(',')
      .some(value => {
        const token = extractBearerToken(value);
        if (token === null || kiloApiBearerFamily(token) !== 'uts') return false;
        try {
          const { scope, client_id: clientId, req } = decodeJwt(token);
          return (
            scope === KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE ||
            clientId === RUNTIME_ACTOR ||
            req === RUNTIME_ACTOR
          );
        } catch {
          return false;
        }
      }) ?? false
  );
}

async function handleRuntimeCatalog(
  request: NextRequest,
  organizationId: string,
  audience: z.infer<typeof AudienceSchema>
) {
  const headers = CATALOG_CACHE_HEADERS.perCaller;
  if (process.env.KILO_API_RUNTIME_CATALOG_ACCEPT !== 'true') {
    return new NextResponse(null, { status: 404, headers });
  }
  const auth = await getUserFromRuntimeUtsBearer(request.headers, {
    scope: KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE,
    organizationId,
    requiresSession: true,
    runtimeActor: RUNTIME_ACTOR,
  });
  if (!auth.user) {
    auth.authFailedResponse.headers.set('Cache-Control', headers['Cache-Control']);
    return auth.authFailedResponse;
  }
  if (audience !== undefined && audience !== 'member') {
    return NextResponse.json(
      { error: 'Unsupported runtime catalog audience' },
      { status: 403, headers }
    );
  }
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
    { headers }
  );
}

export async function handleOrganizationModelsRequest(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const organizationId = (await params).id;
  const audience = AudienceSchema.safeParse(
    request.nextUrl.searchParams.get('audience') ?? undefined
  );
  if (!audience.success) {
    return NextResponse.json({ error: 'Invalid audience' }, { status: 400 });
  }
  if (isRuntimeCatalogAttempt(request.headers.get('authorization'))) {
    return handleRuntimeCatalog(request, organizationId, audience.data);
  }
  const benchmark = await authorizeBenchmarkCatalog(request, {
    kind: 'organization',
    organizationId,
  });
  if (benchmark.kind === 'refused') return benchmark.response;
  if (benchmark.kind === 'benchmark') {
    if (audience.data !== undefined && audience.data !== 'member') {
      return NextResponse.json(
        { error: 'Unsupported benchmark catalog audience' },
        {
          status: 403,
          headers: CATALOG_CACHE_HEADERS.perCaller,
        }
      );
    }
    try {
      const result = await loadAvailableModelsForOrganization({
        userId: benchmark.userId,
        organizationId: benchmark.organizationId,
        audience: 'member',
        allowNonMember: false,
        headersList: request.headers,
        fromDb: readDb,
      });
      return NextResponse.json(
        { ...result, data: await addAutoRoutingModels(result.data) },
        { headers: CATALOG_CACHE_HEADERS.perCaller }
      );
    } catch {
      return NextResponse.json(
        { error: 'Benchmark catalog unavailable' },
        {
          status: 503,
          headers: CATALOG_CACHE_HEADERS.perCaller,
        }
      );
    }
  }
  return handleTRPCRequest<OpenRouterModelsResponse>(request, async caller => {
    const result = await caller.organizations.settings.listAvailableModels({
      organizationId,
      audience: audience.data,
    });
    return {
      ...result,
      data: await addAutoRoutingModels(result.data),
    };
  });
}
