import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { UTS_KEYS_REVOKE_KID_SCOPE, UtsSignerKidSchema } from '@kilocode/uts-contracts';
import { mintOperatorBrowserToken, utsRefusalCode } from '@/lib/admin/operator-browser-token';
import { superadminProcedure } from '@/lib/trpc/admin-procedures';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  redactEmailAddressesInAuditText,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { utsSigningKeyOperator } from '@kilocode/web-shared/lib/uts-bff/signing-key-operator';

function signingKeyUnavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'UTS did not confirm the signing-key revocation. Retrying is safe.',
  });
}

export const adminUtsSigningKeysRouter = createTRPCRouter({
  revoke: superadminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'uts.signing_key.revoke',
        target: inputFieldTarget('other', 'kid'),
      },
    })
    .input(
      z.strictObject({
        kid: UtsSignerKidSchema,
        reason: z.string().trim().min(1).max(500),
      })
    )
    .mutation(async ({ ctx, input }) => {
      setAdminAuditTarget({ type: 'other', id: input.kid });
      addAdminAuditMetadata({
        kid: input.kid,
        reason: redactEmailAddressesInAuditText(input.reason),
      });
      const staffAccessToken = await mintOperatorBrowserToken(ctx, {
        scope: UTS_KEYS_REVOKE_KID_SCOPE,
        revokeKid: input.kid,
        unavailable: signingKeyUnavailable,
      });
      const result = await utsSigningKeyOperator.revokeKid({
        kid: input.kid,
        staffAccessToken,
      });
      switch (result.outcome) {
        case 'revoked':
          return {
            outcome: 'revoked' as const,
            kid: result.answer.kid,
            signer: result.answer.signer,
            revokeUntil: result.answer.revokeUntil,
          };
        case 'refused':
          throw new TRPCError({
            code: utsRefusalCode(result.httpStatus),
            message: `UTS refused the signing-key revocation: ${result.error}.`,
          });
        case 'unavailable':
          throw signingKeyUnavailable();
      }
    }),
});
