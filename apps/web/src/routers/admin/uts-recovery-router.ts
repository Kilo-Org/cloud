import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { UTS_RECOVERY_CLEAR_SCOPE } from '@kilocode/uts-contracts';
import { assertPrivilegedPermission } from '@/lib/admin/require-privileged-actor';
import { mintOperatorBrowserToken } from '@/lib/admin/operator-browser-token';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  redactEmailAddressesInAuditText,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  clearUtsAccountRecoveryInWeb,
  readUtsAccountAuthorityVersion,
} from '@kilocode/web-shared/lib/uts-bff/credential-recovery-clear';
import { utsCredentialRecoveryOperator } from '@kilocode/web-shared/lib/uts-bff/credential-recovery-operator';

function recoveryUnavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'UTS did not confirm the credential-recovery clear. Retrying is safe.',
  });
}

const refuseCode = (httpStatus: number) => {
  switch (httpStatus) {
    case 400:
      return 'BAD_REQUEST' as const;
    case 401:
      return 'UNAUTHORIZED' as const;
    case 403:
      return 'FORBIDDEN' as const;
    case 404:
      return 'NOT_FOUND' as const;
    default:
      return 'CONFLICT' as const;
  }
};

// The base guard binds the operation step-up proof to the requested account before this role
// check, so the operator confirms the exact user they are releasing.
const recoveryProcedure = adminProcedure.use(async ({ ctx, next }) => {
  assertPrivilegedPermission('superadmin', ctx.user);
  return next();
});

/**
 * The staff clear of one account's credential-recovery quarantine. UTS is the authority on the
 * quarantine, so it clears first and the Web mirror is repaired only on its success: the dead
 * authority events go, the authority version advances, and the stuck import row reopens so the
 * next drain tick imports the account again.
 */
export const adminUtsRecoveryRouter = createTRPCRouter({
  clear: recoveryProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user.uts_account.recovery_clear',
        target: inputFieldTarget('user', 'userId'),
      },
    })
    .input(
      z.strictObject({
        userId: z.string().min(1).max(200),
        reason: z.string().trim().min(1).max(500),
      })
    )
    .mutation(async ({ ctx, input }) => {
      setAdminAuditTarget({ type: 'user', id: input.userId });
      addAdminAuditMetadata({ reason: redactEmailAddressesInAuditText(input.reason) });
      const staffAccessToken = await mintOperatorBrowserToken(ctx, {
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        unavailable: recoveryUnavailable,
      });
      const sourceVersion = await readUtsAccountAuthorityVersion(input.userId);
      const result = await utsCredentialRecoveryOperator.clearCredentialRecovery({
        subject: input.userId,
        sourceVersion,
        staffAccessToken,
      });
      switch (result.outcome) {
        case 'cleared': {
          const sourceVersion = await clearUtsAccountRecoveryInWeb(input.userId);
          return { outcome: 'cleared' as const, sourceVersion };
        }
        case 'refused':
          throw new TRPCError({
            code: refuseCode(result.httpStatus),
            message: `UTS refused the credential-recovery clear: ${result.error}.`,
          });
        case 'retry_later':
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: `The account's block is too recent to clear yet. Retry in ${result.retryAfterSeconds} seconds.`,
          });
        case 'unavailable':
          throw recoveryUnavailable();
      }
    }),
});
