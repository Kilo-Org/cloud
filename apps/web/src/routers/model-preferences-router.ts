import 'server-only';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { captureException } from '@sentry/nextjs';
import { z } from 'zod';
import { eq, sql } from 'drizzle-orm';
import { auto_routing_custom_routers, user_model_preferences } from '@kilocode/db/schema';
import {
  MAX_CUSTOM_ROUTERS_PER_OWNER,
  customRouterModelId,
  isCustomRouterModelId,
  parseCustomRouterModelId,
} from '@kilocode/auto-routing-contracts';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { getAutoFreeCandidates } from '@kilocode/web-shared/lib/ai-gateway/auto-model/resolution';
import { requestCountryCode } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';

const personalProcedure = baseProcedure.use(({ ctx, next }) => {
  assertSignedOrganizationScope(ctx, undefined);
  return next();
});

const lastSelectedInput = z.object({
  model: z.string().min(1),
  variant: z.string().min(1).optional(),
});

const modelIdInput = z.object({
  model: z.string().min(1),
});

const setFavoritesInput = z.object({
  models: z.array(z.string().min(1)).max(500),
});

const getInput = z
  .object({
    organizationId: z.string().min(1).optional(),
  })
  .optional();

async function getAllowedModelIdsForOrg(
  organizationId: string,
  ctx: TRPCContext,
  candidateModelIds: ReadonlySet<string>
): Promise<Set<string>> {
  // Use the same catalog composition as the organization model picker so saved
  // preferences agree with the models the picker lists (including custom routers
  // and auto-routing visibility), but validate only the saved candidate ids.
  // Callers reach this after `ensureOrganizationAccess`, which also admits Kilo
  // admins and parent-organization owners without a membership row, so mirror
  // its `allowNonMember: true` admission.
  const allowed = new Set<string>();
  const orgCustomRouterSlugs = new Set<string>();
  const catalogCandidateIds = new Set<string>();
  for (const id of candidateModelIds) {
    if (isCustomRouterModelId(id)) {
      const reference = parseCustomRouterModelId(id);
      if (reference?.scope === 'org') orgCustomRouterSlugs.add(reference.slug);
      // Personal custom routers are not usable in an organization scope.
      continue;
    }
    catalogCandidateIds.add(id);
  }

  if (orgCustomRouterSlugs.size > 0) {
    let rows: { slug: string }[] = [];
    try {
      rows = await db
        .select({ slug: auto_routing_custom_routers.slug })
        .from(auto_routing_custom_routers)
        .where(eq(auto_routing_custom_routers.owned_by_organization_id, organizationId))
        .limit(MAX_CUSTOM_ROUTERS_PER_OWNER);
    } catch (error) {
      captureException(error, {
        tags: { endpoint: 'organizations/models' },
        extra: { action: 'listing_custom_routers', organizationId },
      });
    }
    for (const row of rows) {
      if (orgCustomRouterSlugs.has(row.slug)) {
        allowed.add(customRouterModelId('org', row.slug));
      }
    }
  }

  if (catalogCandidateIds.size === 0) return allowed;

  let useFullCatalog = false;
  let autoFreeCandidates: readonly string[] | null | undefined;
  const candidateIdsWithAutoRouting = new Set(catalogCandidateIds);
  if (candidateIdsWithAutoRouting.has(KILO_AUTO_FREE_MODEL.id)) {
    try {
      autoFreeCandidates = await getAutoFreeCandidates(null);
      for (const id of autoFreeCandidates) {
        candidateIdsWithAutoRouting.add(id);
      }
    } catch {
      autoFreeCandidates = null;
      // Without the free candidate list, compose the full catalog so the
      // auto-routing visibility check sees exactly what the picker sees.
      useFullCatalog = true;
    }
  }

  const result = await getAvailableModelsForOrganization(
    organizationId,
    { type: 'member', kiloUserId: ctx.user.id, allowNonMember: true },
    'member',
    {
      countryCode: requestCountryCode(ctx.headersList),
      fromDb: ctx.fromDb,
      includeEnkrypt: false,
      ...(useFullCatalog ? {} : { candidateModelIds: candidateIdsWithAutoRouting }),
    }
  );
  const data = catalogCandidateIds.has(KILO_AUTO_FREE_MODEL.id)
    ? await addAutoRoutingModels(result.data, undefined, autoFreeCandidates)
    : result.data;
  for (const model of data) {
    allowed.add(model.id);
  }
  return allowed;
}

function isAllowed(id: string, allowed: Set<string>): boolean {
  return allowed.has(id);
}

export const modelPreferencesRouter = createTRPCRouter({
  get: baseProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.modelsRead,
      utsAlternate: KILO_API_UTS_SCOPES.modelPreferencesRead,
    })
    .input(getInput)
    .query(async ({ ctx, input }) => {
      const organizationId = input?.organizationId;
      assertSignedOrganizationScope(ctx, organizationId);
      if (organizationId) {
        await ensureOrganizationAccess(ctx, organizationId);
      }

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, ctx.user.id),
      });

      const favorites = row?.favorites ?? [];
      if (favorites.length === 0 && !row?.last_selected) {
        return { favorites: [], lastSelected: null };
      }

      if (!organizationId) {
        return { favorites, lastSelected: row?.last_selected ?? null };
      }

      const candidateModelIds = new Set<string>(favorites);
      if (row?.last_selected) candidateModelIds.add(row.last_selected.model);
      const allowed = await getAllowedModelIdsForOrg(organizationId, ctx, candidateModelIds);
      return {
        favorites: favorites.filter(id => isAllowed(id, allowed)),
        lastSelected:
          row?.last_selected && isAllowed(row.last_selected.model, allowed)
            ? row.last_selected
            : null,
      };
    }),

  setLastSelected: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelPreferencesWrite })
    .input(lastSelectedInput)
    .mutation(async ({ ctx, input }) => {
      await db
        .insert(user_model_preferences)
        .values({
          user_id: ctx.user.id,
          last_selected: { model: input.model, variant: input.variant },
        })
        .onConflictDoUpdate({
          target: user_model_preferences.user_id,
          set: {
            last_selected: { model: input.model, variant: input.variant },
            updated_at: sql`now()`,
          },
        });
      return { success: true };
    }),

  clearLastSelected: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelPreferencesWrite })
    .mutation(async ({ ctx }) => {
      await db
        .insert(user_model_preferences)
        .values({ user_id: ctx.user.id, last_selected: null })
        .onConflictDoUpdate({
          target: user_model_preferences.user_id,
          set: { last_selected: null, updated_at: sql`now()` },
        });
      return { success: true };
    }),

  addFavorite: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelPreferencesWrite })
    .input(modelIdInput)
    .mutation(async ({ ctx, input }) => {
      const appended = JSON.stringify([input.model]);
      await db
        .insert(user_model_preferences)
        .values({ user_id: ctx.user.id, favorites: [input.model] })
        .onConflictDoUpdate({
          target: user_model_preferences.user_id,
          set: {
            favorites: sql`CASE WHEN ${user_model_preferences.favorites} @> ${appended}::jsonb THEN ${user_model_preferences.favorites} ELSE ${user_model_preferences.favorites} || ${appended}::jsonb END`,
            updated_at: sql`now()`,
          },
        });
      return { success: true };
    }),

  removeFavorite: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelPreferencesWrite })
    .input(modelIdInput)
    .mutation(async ({ ctx, input }) => {
      await db
        .insert(user_model_preferences)
        .values({ user_id: ctx.user.id, favorites: [] })
        .onConflictDoUpdate({
          target: user_model_preferences.user_id,
          set: {
            favorites: sql`${user_model_preferences.favorites} - ${input.model}::text`,
            updated_at: sql`now()`,
          },
        });
      return { success: true };
    }),

  setFavorites: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelPreferencesWrite })
    .input(setFavoritesInput)
    .mutation(async ({ ctx, input }) => {
      const deduped = Array.from(new Set(input.models));
      await db
        .insert(user_model_preferences)
        .values({ user_id: ctx.user.id, favorites: deduped })
        .onConflictDoUpdate({
          target: user_model_preferences.user_id,
          set: { favorites: deduped, updated_at: sql`now()` },
        });
      return { success: true };
    }),
});
