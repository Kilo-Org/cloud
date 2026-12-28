import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  GatewayConfigSchema,
  GatewayConfigInputSchema,
  DEFAULT_GATEWAY_CONFIG,
  OrganizationFeaturesCompatibleInputSchema,
  AnthropicUserProfilesSettingsInputSchema,
  GatewayAnthropicUserProfilesConfigSchema,
  EnkryptLimitsInputSchema,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import type {
  AnthropicUserProfilesSettings,
  EnkryptLimits,
  GatewayConfig,
  OrganizationFeatures,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { readOrganizationFeatures } from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import { readLatestAliasTargets } from '@kilocode/web-shared/lib/ai-gateway/providers/latest-alias-targets';
import { readEnkryptLimits } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/limits';
import { readAnthropicUserProfilesSettings } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/settings';
import { readConfiguredAnthropicUserProfileHashKey } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/hash-key';
import { isClaudeOperatorConfigured } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import { isClaudeFederationConfigured } from '@kilocode/web-shared/lib/auth/claude/federation-jwt';
import {
  ai_gateway_config,
  anthropic_user_profile_deletions,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { TRPCError } from '@trpc/server';
import { desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';

async function readConfig(): Promise<GatewayConfig> {
  try {
    const [row] = await db
      .select({ config: ai_gateway_config.config })
      .from(ai_gateway_config)
      .where(eq(ai_gateway_config.id, 1))
      .limit(1);
    if (!row) return DEFAULT_GATEWAY_CONFIG;
    return GatewayConfigSchema.parse(row.config);
  } catch {
    return DEFAULT_GATEWAY_CONFIG;
  }
}

/** Each admin form owns some keys of the stored configuration, so a save must keep the others. */
async function mergeIntoConfig(values: Record<string, unknown>): Promise<void> {
  await db
    .insert(ai_gateway_config)
    .values({ config: values })
    .onConflictDoUpdate({
      target: ai_gateway_config.id,
      set: { config: sql`${ai_gateway_config.config} || ${JSON.stringify(values)}::jsonb` },
    });
}

// Admin tabs opened before the rollout call .join() on the retired list after reads and saves.
function organizationFeaturesResponse(features: OrganizationFeatures) {
  return { ...features, byok_private_providers: [] };
}

export const adminGatewayConfigRouter = createTRPCRouter({
  get: adminProcedure.query(async () => {
    return readConfig();
  }),

  set: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'gateway_config.set' } })
    .input(GatewayConfigInputSchema)
    .mutation(async ({ input, ctx }) => {
      const config: GatewayConfig = {
        vercel_routing_opt_out_models: input.vercel_routing_opt_out_models,
        updated_at: new Date().toISOString(),
        updated_by: ctx.user.id,
        updated_by_email: ctx.user.google_user_email,
        note: input.note,
      };
      await mergeIntoConfig(config);
      return config;
    }),

  getLatestAliasTargets: adminProcedure.query(async () => {
    const targets = await readLatestAliasTargets(db);
    return [...targets.values()];
  }),

  getOrganizationFeatures: adminProcedure.query(async () => {
    return organizationFeaturesResponse(await readOrganizationFeatures(db));
  }),

  previewOrganizationFeatures: adminProcedure
    .input(OrganizationFeaturesCompatibleInputSchema)
    .query(async ({ input }) => {
      const organizationIds = input.org_permission_policy ?? [];
      if (organizationIds.length === 0) return [];

      const rows = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          deleted_at: organizations.deleted_at,
        })
        .from(organizations)
        .where(inArray(organizations.id, organizationIds));

      return rows.map(({ id, name, deleted_at }) => ({
        id,
        name,
        isDeleted: deleted_at !== null,
      }));
    }),

  setOrganizationFeatures: adminProcedure
    .meta({
      adminAudit: { kind: 'declarative', action: 'gateway_config.organization_features.set' },
    })
    .input(OrganizationFeaturesCompatibleInputSchema)
    .mutation(async ({ input }) => {
      // Older clients may submit only retired features. Leave the current policy untouched.
      if (input.org_permission_policy === undefined) {
        return organizationFeaturesResponse(await readOrganizationFeatures(db));
      }
      const organization_features: OrganizationFeatures = {
        org_permission_policy: input.org_permission_policy,
      };
      await mergeIntoConfig({ organization_features });
      return organizationFeaturesResponse(organization_features);
    }),

  getEnkryptLimits: adminProcedure.query(async () => {
    return readEnkryptLimits(db);
  }),

  setEnkryptLimits: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'gateway_config.enkrypt_limits.set' } })
    .input(EnkryptLimitsInputSchema)
    .mutation(async ({ input }) => {
      const enkrypt: EnkryptLimits = input;
      await mergeIntoConfig({ enkrypt });
      return enkrypt;
    }),

  getAnthropicUserProfiles: adminProcedure.query(async () => {
    return readAnthropicUserProfilesSettings(db);
  }),

  /**
   * What this deployment is missing to create profiles; the gateway reads its own configuration.
   * A failed hash key read fails the query rather than reporting the key as missing.
   */
  getAnthropicUserProfilesStatus: adminProcedure.query(async () => {
    const [hashKey, federationConfigured] = await Promise.all([
      readConfiguredAnthropicUserProfileHashKey(),
      isClaudeFederationConfigured(),
    ]);
    return {
      hashKeyConfigured: hashKey !== null,
      operatorConfigured: isClaudeOperatorConfigured() && federationConfigured,
    };
  }),

  setAnthropicUserProfiles: adminProcedure
    .meta({
      adminAudit: { kind: 'declarative', action: 'gateway_config.anthropic_user_profiles.set' },
    })
    .input(AnthropicUserProfilesSettingsInputSchema)
    .mutation(async ({ input }) => {
      const anthropic_user_profiles: AnthropicUserProfilesSettings = {
        ...input,
        revision: input.revision + 1,
      };
      await db.transaction(async tx => {
        await tx.insert(ai_gateway_config).values({ id: 1 }).onConflictDoNothing();
        const [row] = await tx
          .select({ config: ai_gateway_config.config })
          .from(ai_gateway_config)
          .where(eq(ai_gateway_config.id, 1))
          .for('update');
        const current = GatewayAnthropicUserProfilesConfigSchema.parse(
          row?.config ?? {}
        ).anthropic_user_profiles;
        if (current.revision !== input.revision) {
          throw new TRPCError({
            code: 'CONFLICT',
            message:
              'The settings changed since you loaded them. Reload and apply your change again.',
          });
        }
        await tx
          .update(ai_gateway_config)
          .set({
            config: sql`${ai_gateway_config.config} || ${JSON.stringify({ anthropic_user_profiles })}::jsonb`,
          })
          .where(eq(ai_gateway_config.id, 1));
      });
      return anthropic_user_profiles;
    }),

  listAnthropicUserProfileDeletions: adminProcedure.query(async () => {
    return db
      .select()
      .from(anthropic_user_profile_deletions)
      .where(
        or(
          isNull(anthropic_user_profile_deletions.deleted_at),
          gte(anthropic_user_profile_deletions.deleted_at, sql`now() - interval '30 days'`)
        )
      )
      .orderBy(
        sql`${anthropic_user_profile_deletions.deleted_at} desc nulls first`,
        desc(anthropic_user_profile_deletions.queued_at)
      )
      .limit(500);
  }),
});
