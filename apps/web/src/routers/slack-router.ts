import 'server-only';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import * as slackService from '@/lib/integrations/slack-service';
import { TRPCError } from '@trpc/server';
import {
  resolveOwner,
  resolveAuthorizedOwner,
  optionalOrgInput,
} from '@/lib/integrations/resolve-owner';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { unlinkTeamKiloUsers } from '@/lib/bot-identity';
import type { SlackCleanupContext } from '@/lib/integrations/slack-service';

async function getInitializedBot() {
  const { getBot } = await import('@/lib/bot');
  const bot = await getBot('slack');
  await bot.initialize();
  return bot;
}

async function deleteChatSdkSlackInstallation(
  teamId: string,
  context?: SlackCleanupContext
): Promise<void> {
  if (context?.signal.aborted) return;
  const bot = await getInitializedBot();
  await slackService.deleteSlackAdapterInstallation(teamId, bot.getAdapter('slack'), context);
}

async function deleteChatSdkSlackIdentityCache(
  teamId: string,
  context?: SlackCleanupContext
): Promise<void> {
  if (context?.signal.aborted) return;
  const bot = await getInitializedBot();
  if (context?.signal.aborted) return;
  await unlinkTeamKiloUsers(
    bot.getState(),
    'slack',
    teamId,
    context ? { signal: context.signal, deadlineMs: context.deadlineMs } : {}
  );
}

export const slackRouter = createTRPCRouter({
  // Get Slack installation status
  getInstallation: baseProcedure.input(optionalOrgInput).query(async ({ ctx, input }) => {
    if (input?.organizationId) {
      await ensureOrganizationAccess(ctx, input.organizationId);
    }
    const owner = resolveOwner(ctx, input?.organizationId);
    const integration = await slackService.getInstallation(owner);

    if (!integration) {
      return {
        installed: false,
        installation: null,
      };
    }

    const isInstalled = integration.integration_status === 'active';
    const metadata = integration.metadata as { model_slug?: string } | null;

    return {
      installed: isInstalled,
      installation: {
        teamId: integration.platform_account_id,
        teamName: integration.platform_account_login,
        status: integration.integration_status,
        suspendedAt: integration.suspended_at,
        suspendedBy: integration.suspended_by,
        scopes: integration.scopes,
        missingScopes: slackService.getMissingSlackScopes(integration.scopes),
        installedAt: integration.installed_at,
        modelSlug: metadata?.model_slug || null,
      },
    };
  }),

  // Uninstall Slack integration
  uninstallApp: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsIntegrationsWrite })
    .input(optionalOrgInput)
    .mutation(async ({ ctx, input }) => {
      if (input?.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
        await requireActiveSubscriptionOrTrial(input.organizationId);
      }
      const owner = await resolveAuthorizedOwner(
        ctx,
        input?.organizationId,
        ORGANIZATION_MANAGE_ROLES
      );
      const result = await slackService.uninstallApp(owner, {
        deleteChatSdkInstallation: deleteChatSdkSlackInstallation,
        deleteChatSdkIdentityCache: deleteChatSdkSlackIdentityCache,
      });

      if (input?.organizationId) {
        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: { id: 'integration.disconnected', integration: 'slack' },
          message: 'Disconnected Slack integration',
        });
      }

      return result;
    }),

  // Test Slack connection
  testConnection: baseProcedure.input(optionalOrgInput).mutation(async ({ ctx, input }) => {
    if (input?.organizationId) {
      await ensureOrganizationAccess(ctx, input.organizationId);
      await requireActiveSubscriptionOrTrial(input.organizationId);
    }
    const owner = resolveOwner(ctx, input?.organizationId);
    return slackService.testConnection(owner);
  }),

  // Update the model for Slack integration
  updateModel: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        modelSlug: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
        await requireActiveSubscriptionOrTrial(input.organizationId);
      }
      const owner = await resolveAuthorizedOwner(
        ctx,
        input.organizationId,
        ORGANIZATION_MANAGE_ROLES
      );
      const result = await slackService.updateModel(owner, input.modelSlug);

      if (input.organizationId) {
        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: { id: 'integration.modelUpdated', integration: 'slack', model: input.modelSlug },
          message: `Updated Slack integration model to ${input.modelSlug}`,
        });
      }

      return result;
    }),

  // Dev-only: Remove only the database row without revoking the Slack token
  devRemoveDbRowOnly: baseProcedure.input(optionalOrgInput).mutation(async ({ ctx, input }) => {
    if (process.env.NODE_ENV !== 'development') {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This endpoint is only available in development mode',
      });
    }
    if (input?.organizationId) {
      await ensureOrganizationAccess(ctx, input.organizationId);
      await requireActiveSubscriptionOrTrial(input.organizationId);
    }
    const owner = await resolveAuthorizedOwner(ctx, input?.organizationId);
    return slackService.removeDbRowOnly(owner, {
      deleteChatSdkInstallation: deleteChatSdkSlackInstallation,
    });
  }),
});
