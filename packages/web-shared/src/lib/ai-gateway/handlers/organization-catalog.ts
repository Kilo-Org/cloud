import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import type { OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import type { CustomRouterDefinition } from '@kilocode/auto-routing-contracts';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import { listUsableCustomRouters } from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import {
  addAutoRoutingModels,
  addCustomRouterModels,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';

/**
 * The custom routers usable with the given personal or organization scope. A listing
 * failure answers no routers so the catalog still serves; the route that asked keeps its
 * own failure behaviour for the rest of its work. Callers that must tell a lookup outage
 * apart from a genuinely absent router pass `requireLookup` to rethrow instead.
 */
export async function usableCustomRouters(params: {
  userId: string;
  organizationId: string | null;
  endpoint: string;
  requireLookup?: boolean;
}): Promise<CustomRouterDefinition[]> {
  try {
    return await listUsableCustomRouters({
      userId: params.userId,
      organizationId: params.organizationId,
    });
  } catch (error) {
    captureException(error, {
      tags: { endpoint: params.endpoint },
      extra: {
        action: 'listing_custom_routers',
        userId: params.userId,
        organizationId: params.organizationId,
      },
    });
    if (params.requireLookup) throw error;
    return [];
  }
}

/**
 * The organization catalog composed exactly as `GET /api/v1/models` serves it:
 * organization policy for the requested audience, the auto-routing step, and the
 * custom routers usable in that context. `shared_services` runs a platform service
 * for the organization, so only the organization's own routers can be listed; a
 * member's personal router belongs to the member, not to that service.
 */
export async function organizationMemberCatalog(params: {
  organizationId: string;
  kiloUserId: string;
  countryCode: string | null;
  endpoint: string;
  audience?: OrganizationModelAudience;
  fromDb?: typeof readDb;
  requireCustomRouterLookup?: boolean;
}): Promise<OpenRouterModelsResponse> {
  const audience = params.audience ?? 'member';
  const result = await getAvailableModelsForOrganization(
    params.organizationId,
    { type: 'member', kiloUserId: params.kiloUserId },
    audience,
    { fromDb: params.fromDb ?? readDb, countryCode: params.countryCode }
  );
  const [models, customRouters] = await Promise.all([
    addAutoRoutingModels(result.data),
    usableCustomRouters({
      userId: params.kiloUserId,
      organizationId: params.organizationId,
      endpoint: params.endpoint,
      ...(params.requireCustomRouterLookup && { requireLookup: true }),
    }),
  ]);
  const routable =
    audience === 'shared_services'
      ? customRouters.filter(
          router => router.ownerType === 'org' && router.ownerId === params.organizationId
        )
      : customRouters;
  return { ...result, data: addCustomRouterModels(models, routable) };
}

/**
 * The credential cannot read this organization's catalog: either the organization is gone
 * or the membership row is not visible to this read. Neither is retryable and neither is a
 * server fault.
 */
export function isUnreadableOrganizationError(error: unknown): boolean {
  return (
    error instanceof TRPCError && (error.code === 'NOT_FOUND' || error.code === 'UNAUTHORIZED')
  );
}
