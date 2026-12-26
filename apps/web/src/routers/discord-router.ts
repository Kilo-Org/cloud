import 'server-only';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import * as discordService from '@/lib/integrations/discord-service';
import { TRPCError } from '@trpc/server';
import {
  resolveOwner,
  resolveAuthorizedOwner,
  optionalOrgInput,
} from '@/lib/integrations/resolve-owner';
import { isPlatformIntegrationActive } from '@/lib/integrations/core/health';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';

export const discordRouter = createTRPCRouter({
  // Get Discord installation status
  getInstallation: baseProcedure.input(optionalOrgInput).query(async ({ ctx, input }) => {
    if (input?.organizationId) {
      await ensureOrganizationAccess(ctx, input.organizationId);
    }
    const owner = resolveOwner(ctx, input?.organizationId);
    const integration = await discordService.getInstallation(owner);

    if (!integration) {
      return {
        installed: false,
        installation: null,
      };
    }

    const isInstalled = isPlatformIntegrationActive(integration);
    const metadata = integration.metadata as { model_slug?: string } | null;

    return {
      installed: isInstalled,
      installation: {
        guildId: discordService.getDiscordGuildId(integration),
        guildName: integration.platform_account_login,
        scopes: integration.scopes,
        installedAt: integration.installed_at,
        modelSlug: metadata?.model_slug || null,
      },
    };
  }),

  // Uninstall Discord integration
  uninstallApp: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsIntegrationsWrite })
    .input(optionalOrgInput)
    .mutation(async ({ ctx, input }) => {
      const owner = await resolveAuthorizedOwner(
        ctx,
        input?.organizationId,
        ORGANIZATION_BILLING_ROLES
      );
      const result = await discordService.uninstallApp(owner);

      if (input?.organizationId) {
        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: { id: 'integration.disconnected', integration: 'discord' },
          message: 'Disconnected Discord integration',
        });
      }

      return result;
    }),

  // Test Discord connection
  testConnection: baseProcedure.input(optionalOrgInput).mutation(async ({ ctx, input }) => {
    if (input?.organizationId) {
      await ensureOrganizationAccess(ctx, input.organizationId);
    }
    const owner = resolveOwner(ctx, input?.organizationId);
    return discordService.testConnection(owner);
  }),

  // Update the model for Discord integration
  updateModel: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        modelSlug: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const owner = await resolveAuthorizedOwner(
        ctx,
        input.organizationId,
        ORGANIZATION_BILLING_ROLES
      );
      const result = await discordService.updateModel(owner, input.modelSlug);

      if (input.organizationId && result.success) {
        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'integration.modelUpdated',
            integration: 'discord',
            model: input.modelSlug,
          },
          message: `Updated Discord integration model to ${input.modelSlug}`,
        });
      }

      return result;
    }),

  // Dev-only: Remove only the database row without revoking the Discord token
  devRemoveDbRowOnly: baseProcedure.input(optionalOrgInput).mutation(async ({ ctx, input }) => {
    if (process.env.NODE_ENV !== 'development') {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This endpoint is only available in development mode',
      });
    }
    const owner = await resolveAuthorizedOwner(
      ctx,
      input?.organizationId,
      ORGANIZATION_BILLING_ROLES
    );
    return discordService.removeDbRowOnly(owner);
  }),
});
