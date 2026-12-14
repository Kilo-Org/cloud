import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import { OrganizationFeaturesUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import * as z from 'zod';
import {
  ORGANIZATION_MODEL_AUDIENCES,
  type OrganizationModelAudience,
} from '@kilocode/app-shared/organizations';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import { addCustomRouterModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { listUsableCustomRouters } from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import { requestCountryCode } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import type { ModelStatsLoadClient } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import {
  OrganizationIdInputSchema,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';

/**
 * The model list an organization member may choose from, with the organization's
 * usable custom routers folded in. The caller has already been admitted by the
 * organization gate: this function does not check membership itself, so every
 * surface that calls it owes the same check before (the procedure's middleware
 * on the web router, `resolveOrganizationAccess` on `models.selectorList`).
 */
export async function loadAvailableModelsForOrganization(params: {
  userId: string;
  organizationId: string;
  audience: OrganizationModelAudience;
  scopeProvidersToMember?: boolean;
  allowNonMember?: boolean;
  headersList?: Headers;
  fromDb?: ModelStatsLoadClient;
}): Promise<OpenRouterModelsResponse> {
  const { userId, organizationId, audience, headersList, fromDb, allowNonMember = true } = params;

  const result = await getAvailableModelsForOrganization(
    organizationId,
    {
      type: 'member',
      kiloUserId: userId,
      // `ensureOrganizationAccess` also admits Kilo admins and parent-organization
      // owners, who hold no membership row and belong to no group; they resolve
      // against organization-level policy instead of being rejected.
      allowNonMember,
    },
    audience,
    {
      countryCode: requestCountryCode(headersList),
      fromDb,
      scopeProvidersToMember: params.scopeProvidersToMember,
    }
  );
  const routers = await listUsableCustomRouters({
    userId,
    organizationId,
  }).catch(error => {
    captureException(error, {
      tags: { endpoint: 'organizations/models' },
      extra: { action: 'listing_custom_routers', organizationId },
    });
    return [];
  });
  return {
    ...result,
    data: addCustomRouterModels(
      result.data,
      routers.filter(router => router.ownerType === 'org' && router.ownerId === organizationId)
    ),
  };
}

// Its own module so the gateway's organization model routes can mount this
// procedure without the rest of the settings router, and so `models.selectorList`
// can answer the same list over the shell's tRPC entry point.
export function createListAvailableModelsProcedure(
  beforeLoad?: (ctx: TRPCContext, organizationId: string) => Promise<void>
) {
  return organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      utsOrganizationBound: true,
    })
    .input(
      OrganizationIdInputSchema.extend({
        audience: z.enum(ORGANIZATION_MODEL_AUDIENCES).default('member'),
        scopeProvidersToMember: z.boolean().optional(),
      })
    )
    .output(z.custom<OpenRouterModelsResponse>())
    .query(async ({ input, ctx }) => {
      if (beforeLoad) await beforeLoad(ctx, input.organizationId);
      return loadAvailableModelsForOrganization({
        userId: ctx.user.id,
        organizationId: input.organizationId,
        audience: input.audience,
        scopeProvidersToMember: input.scopeProvidersToMember,
        headersList: ctx.headersList,
        fromDb: ctx.fromDb,
      }).catch((error: unknown) => {
        if (error instanceof OrganizationFeaturesUnavailableError) {
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            cause: error,
            message: error.message,
          });
        }
        throw error;
      });
    });
}

export const listAvailableModelsProcedure = createListAvailableModelsProcedure();
