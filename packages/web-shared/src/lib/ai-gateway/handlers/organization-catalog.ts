import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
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
  userId: string | null;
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
 * The canonical organization catalog composition for a `listAvailableModels` procedure
 * result: applies the auto-routing step so listings and validation answer against the
 * same catalog.
 */
export async function withAutoRoutingModels<T extends { data: OpenRouterModelsResponse['data'] }>(
  result: T
): Promise<T> {
  return { ...result, data: await addAutoRoutingModels(result.data) };
}

/**
 * The member-effective organization catalog composed exactly as `GET /api/v1/models`
 * serves it: organization policy, the auto-routing step, and the custom routers usable in
 * that context.
 */
export async function organizationMemberCatalog(params: {
  organizationId: string;
  kiloUserId: string;
  countryCode: string | null;
  endpoint: string;
  fromDb?: typeof readDb;
  requireCustomRouterLookup?: boolean;
  /** An organization bot key: organization-scoped routers and shared-services connections only. */
  organizationBot?: boolean;
}): Promise<OpenRouterModelsResponse> {
  const catalog = getAvailableModelsForOrganization(
    params.organizationId,
    // An organization bot key is not a member: organization-level policy only, no member groups.
    params.organizationBot === true
      ? { type: 'defaultAccess' }
      : { type: 'member', kiloUserId: params.kiloUserId },
    'member',
    {
      fromDb: params.fromDb ?? readDb,
      countryCode: params.countryCode,
      organizationBot: params.organizationBot === true,
      includeEnkrypt: false,
    }
  ).then(async result => ({
    result,
    models: await addAutoRoutingModels(result.data),
  }));
  const [composed, customRouters] = await Promise.all([
    catalog,
    usableCustomRouters({
      userId: params.organizationBot === true ? null : params.kiloUserId,
      organizationId: params.organizationId,
      endpoint: params.endpoint,
      ...(params.requireCustomRouterLookup && { requireLookup: true }),
    }),
  ]);
  return { ...composed.result, data: addCustomRouterModels(composed.models, customRouters) };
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
