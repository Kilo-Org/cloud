import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { AuthorityEnrollmentSubjectSchema } from '@kilocode/uts-contracts';
import { assertPrivilegedPermission } from '@/lib/admin/require-privileged-actor';
import { setAdminAuditTarget } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  isUtsAccountCanary,
  loadUtsAccountSnapshot,
} from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { utsAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import { reconcileUtsBulkImport } from '@kilocode/web-shared/lib/uts-bff/reconcile-import';

const accountInput = z.strictObject({ userId: z.string().min(1).max(200) });

// The base guard binds operation step-up to the requested account before this role check.
const accountOperatorProcedure = adminProcedure.use(async ({ ctx, next }) => {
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
  importAccount: accountOperatorProcedure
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
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: 'UTS did not confirm the import. Check the account before retrying.',
          });
      }
    }),
  checkAccount: accountOperatorProcedure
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
  reconcileBulkImport: accountOperatorProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'user.uts_account.reconcile_bulk_import' } })
    .input(z.strictObject({ userId: AuthorityEnrollmentSubjectSchema }))
    .mutation(async ({ input }) => {
      setAdminAuditTarget({ type: 'user', id: input.userId });
      const result = await reconcileUtsBulkImport(input.userId);
      if (result.outcome === 'unavailable') {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'UTS receipt unavailable; the bulk import was not changed.',
        });
      }
      return result;
    }),
});
