import 'server-only';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { eq, sql } from 'drizzle-orm';
import { user_model_preferences } from '@kilocode/db/schema';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { loadOrganizationModelCatalog } from '@kilocode/web-shared/lib/ai-gateway/handlers/organization-model-catalog';
import { loadAvailableModelsForOrganization } from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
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
  ctx: TRPCContext
): Promise<Set<string>> {
  // Use the same catalog composition as the organization model picker so saved
  // preferences agree with the models the picker lists (including custom routers
  // and auto-routing visibility). Callers reach this after
  // `ensureOrganizationAccess`, which also admits Kilo admins and
  // parent-organization owners without a membership row, so mirror its
  // `allowNonMember: true` admission.
  const catalog = await loadOrganizationModelCatalog(() =>
    loadAvailableModelsForOrganization({
      userId: ctx.user.id,
      organizationId,
      audience: 'member',
      allowNonMember: true,
      headersList: ctx.headersList,
      fromDb: ctx.fromDb,
    })
  );
  return new Set(catalog.data.map(model => model.id));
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

      const allowed = await getAllowedModelIdsForOrg(organizationId, ctx);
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
