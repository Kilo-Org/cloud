import { NextResponse, type NextRequest } from 'next/server';
import * as z from 'zod';
import { ORGANIZATION_MODEL_AUDIENCES } from '@kilocode/app-shared/organizations';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { handleTRPCRequest } from '@kilocode/web-shared/lib/organizations/organization-settings-route-handler';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { loadAvailableModelsForOrganization } from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
import { CATALOG_CACHE_HEADERS } from './catalog-cache-headers';
import { authorizeBotCatalog } from './bot-catalog-auth';

const AudienceSchema = z.enum(ORGANIZATION_MODEL_AUDIENCES).optional();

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
  const bot = await authorizeBotCatalog(request, {
    kind: 'organization',
    organizationId,
  });
  if (bot.kind === 'refused') return bot.response;
  if (bot.kind === 'bot') {
    if (audience.data !== undefined && audience.data !== 'member') {
      return NextResponse.json(
        { error: 'Unsupported bot catalog audience' },
        {
          status: 403,
          headers: CATALOG_CACHE_HEADERS.perCaller,
        }
      );
    }
    try {
      const result = await loadAvailableModelsForOrganization({
        userId: bot.userId,
        organizationId: bot.organizationId,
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
        { error: 'Bot catalog unavailable' },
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
