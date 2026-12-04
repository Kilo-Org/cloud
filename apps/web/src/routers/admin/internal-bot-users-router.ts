import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations } from '@kilocode/db/schema';
import {
  CiBotAccountInputSchema,
  CiBotAccountResponseSchema,
  UTS_CI_BOT_ACCOUNT_PATH,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { TRPCError } from '@trpc/server';
import { and, eq, isNull } from 'drizzle-orm';
import * as z from 'zod';
import {
  ensureBotUserForOrg,
  ensureInternalBotUser,
  InternalBotUnusableError,
  listInternalBotUsers,
} from '@/lib/bot-users/bot-user-service';
import { INTERNAL_BOT_SLUG_PATTERN } from '@/lib/bot-users/types';
import {
  addAdminAuditMetadata,
  setAdminAuditTarget,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

export const CreateInternalBotUserInputSchema = z.object({
  slug: z
    .string()
    .regex(
      INTERNAL_BOT_SLUG_PATTERN,
      'Slug must start with a lowercase letter or digit and use only a-z, 0-9 and hyphens (max 41)'
    ),
  displayName: z.string().trim().min(1).max(100),
  organizationId: z.string().uuid(),
});

export const adminInternalBotUsersRouter = createTRPCRouter({
  list: adminProcedure.query(() => listInternalBotUsers()),

  ensureCiBot: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'internal_bot_user.ensure_ci_bot' } })
    .input(CiBotAccountInputSchema)
    .mutation(async ({ input }) => {
      const { organizationId } = input;
      addAdminAuditMetadata({ organizationId });
      const payers = [
        process.env.CI_BOT_PAYER_ORGANIZATION_ID,
        process.env.BENCH_BOT_PAYER_ORGANIZATION_ID,
      ].flatMap(payer => (payer === undefined || payer.trim() === '' ? [] : [payer.toLowerCase()]));
      if (payers.length === 0 || new Set(payers).size !== payers.length) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'CI bot payers must be configured and distinct',
        });
      }
      if (!payers.includes(organizationId)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Organization is not a CI bot payer' });
      }
      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
        .limit(1);
      if (!organization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      const bot = await ensureBotUserForOrg(organizationId, 'ci').catch((error: unknown) => {
        if (error instanceof InternalBotUnusableError) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message });
        }
        throw error;
      });
      setAdminAuditTarget(userActionTarget(bot.id));
      const token = await stsServiceToken('production', {
        audience: 'uts',
        scope: UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
      });
      const response = await fetch(
        new URL(UTS_CI_BOT_ACCOUNT_PATH, UTS_ENDPOINTS.production.issuer),
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        }
      );
      if (response.status === 409) {
        throw new TRPCError({ code: 'CONFLICT', message: 'CI bot account is unusable in UTS' });
      }
      if (
        response.status !== 200 ||
        !CiBotAccountResponseSchema.safeParse(await response.json().catch(() => null)).success
      ) {
        throw new TRPCError({
          code: 'BAD_GATEWAY',
          message: 'UTS did not confirm CI bot provisioning',
        });
      }
      return { id: bot.id };
    }),

  create: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'internal_bot_user.create' } })
    .input(CreateInternalBotUserInputSchema)
    .mutation(async ({ input }) => {
      addAdminAuditMetadata({ slug: input.slug, organizationId: input.organizationId });
      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deleted_at)))
        .limit(1);
      if (!organization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      try {
        const { user, created } = await ensureInternalBotUser(input);
        setAdminAuditTarget(userActionTarget(user.id));
        addAdminAuditMetadata({ created });
        return { id: user.id, created };
      } catch (error) {
        if (error instanceof InternalBotUnusableError) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message });
        }
        throw error;
      }
    }),
});
