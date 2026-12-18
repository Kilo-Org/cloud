import 'server-only';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { eq, sql } from 'drizzle-orm';
import { user_model_preferences } from '@kilocode/db/schema';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import type { ModelStatsLoadClient } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';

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
  kiloUserId: string,
  options: {
    candidateModelIds: readonly string[];
    fromDb: ModelStatsLoadClient | undefined;
  }
): Promise<Set<string>> {
  const response = await getAvailableModelsForOrganization(
    organizationId,
    {
      type: 'member',
      kiloUserId,
      // Callers reach this after `ensureOrganizationAccess`, which also admits Kilo
      // admins and parent-organization owners without a membership row.
      allowNonMember: true,
    },
    'member',
    {
      countryCode: null,
      fromDb: options.fromDb,
      candidateModelIds: options.candidateModelIds,
      includeEnkryptBenchmarks: false,
    }
  );
  return new Set(response.data.map(model => model.id));
}

function isAllowed(id: string, allowed: Set<string> | null): boolean {
  return allowed === null || allowed.has(id);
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
      if (organizationId) {
        await ensureOrganizationAccess(ctx, organizationId);
      }

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, ctx.user.id),
      });
      const savedFavorites = row?.favorites ?? [];
      const savedLastSelected = row?.last_selected ?? null;

      if (!organizationId) {
        return { favorites: savedFavorites, lastSelected: savedLastSelected };
      }

      if (savedFavorites.length === 0 && savedLastSelected === null) {
        return { favorites: [], lastSelected: null };
      }

      const candidateModelIds = [
        ...new Set([...savedFavorites, ...(savedLastSelected ? [savedLastSelected.model] : [])]),
      ];
      const allowed = await getAllowedModelIdsForOrg(organizationId, ctx.user.id, {
        candidateModelIds,
        fromDb: ctx.fromDb,
      });

      const favorites = savedFavorites.filter(id => isAllowed(id, allowed));
      const lastSelected =
        savedLastSelected && isAllowed(savedLastSelected.model, allowed) ? savedLastSelected : null;

      return { favorites, lastSelected };
    }),

  setLastSelected: baseProcedure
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

  clearLastSelected: baseProcedure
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

  addFavorite: baseProcedure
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

  removeFavorite: baseProcedure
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

  setFavorites: baseProcedure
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
