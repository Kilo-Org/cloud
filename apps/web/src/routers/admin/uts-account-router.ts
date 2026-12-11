import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { UTS_CREATED_ACCOUNT_ID } from '@kilocode/uts-contracts';
import { assertPrivilegedPermission } from '@/lib/admin/require-privileged-actor';
import { setAdminAuditTarget } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  isUtsAccountCanary,
  loadUtsAccountSnapshot,
} from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { utsAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';

const accountInput = z.strictObject({ userId: z.string().min(1).max(200) });

// The base guard binds operation step-up to the requested account before this role check.
const canaryProcedure = adminProcedure.use(async ({ ctx, next }) => {
  assertPrivilegedPermission('superadmin', ctx.user);
  return next();
});

function requireCanary(userId: string): void {
  if (!isUtsAccountCanary(userId)) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'UTS account canary is not enabled for this user.',
    });
  }
}

export const adminUtsAccountRouter = createTRPCRouter({
  importAccount: canaryProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'user.uts_account.import' } })
    .input(accountInput)
    .mutation(async ({ input }) => {
      requireCanary(input.userId);
      setAdminAuditTarget({ type: 'user', id: input.userId });
      const source = await loadUtsAccountSnapshot(input.userId).catch(() => null);
      if (source === null) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Could not read the Web account snapshot.',
        });
      }
      if (source.outcome === 'temporarily_unavailable') {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Could not verify the current UTS provider registration. Retry the import.',
        });
      }
      if (source.outcome !== 'snapshot') {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `UTS import not sent: ${source.outcome}.`,
        });
      }
      const result = await utsAccountOperator.importAccount(source.snapshot);
      switch (result.outcome) {
        case 'imported':
        case 'already_imported':
          return { outcome: result.outcome };
        case 'refused':
        case 'retry_later':
          throw new TRPCError({
            code: 'CONFLICT',
            message: `UTS import not applied: ${result.error}.`,
          });
        case 'unsupported_snapshot':
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'The Web account snapshot does not meet the UTS import contract.',
          });
        case 'unavailable':
        case 'budget_exhausted':
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: 'UTS did not confirm the import. Check the account before retrying.',
          });
      }
    }),
  checkAccount: canaryProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason:
          'mutation-typed read: exact account existence in UTS; POST keeps the input out of the URL',
      },
    })
    .input(accountInput)
    .mutation(async ({ input }) => {
      requireCanary(input.userId);
      const result = await utsAccountOperator.checkAccount(input.userId);
      if (result === null) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'UTS did not confirm account existence.',
        });
      }
      return result;
    }),
  retireUtsOnlyAccount: canaryProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'user.uts_account.retire' } })
    .input(accountInput)
    .mutation(async ({ ctx, input }) => {
      // Only an account a UTS sign-in created: no Web user id has this form, so a Web account
      // can never be deleted here.
      if (!UTS_CREATED_ACCOUNT_ID.test(input.userId)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'Only an account that UTS created (uts_ followed by 26 characters) can be retired.',
        });
      }
      if ((await findUserById(input.userId)) !== undefined) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'A Web account has this ID; delete it through the Web account deletion.',
        });
      }
      setAdminAuditTarget({ type: 'user', id: input.userId });
      const result = await utsAccountOperator.retireAccount(input.userId, `admin:${ctx.user.id}`);
      switch (result.outcome) {
        case 'applied':
        case 'already_applied':
        case 'no_subject':
          return { outcome: result.outcome };
        case 'refused':
          throw new TRPCError({
            code: 'CONFLICT',
            message: `UTS refused the retirement: ${result.error}.`,
          });
        case 'unavailable':
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: 'UTS did not confirm the retirement. Retrying is safe.',
          });
      }
    }),
});
