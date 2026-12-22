import 'server-only';
import { z } from 'zod';
import { inputFieldTarget } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  adminUnlinkClaudeBillingProfile,
  lookupClaudeBillingConnectionForAdmin,
} from '@/lib/claude-billing/admin';
import {
  ClaudeBillingLookupIdentifierSchema,
  ClaudeBillingUserProfileIdSchema,
} from '@/lib/claude-billing/admin-schemas';

const lookupInput = z.strictObject({
  identifier: ClaudeBillingLookupIdentifierSchema,
});

const unlinkInput = z.strictObject({
  userProfileId: ClaudeBillingUserProfileIdSchema,
});

export const adminClaudeBillingRouter = createTRPCRouter({
  lookup: adminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason:
          'Mutation-typed read to keep Anthropic profile and connection IDs out of request URLs',
      },
    })
    .input(lookupInput)
    .mutation(async ({ input }) => {
      return await lookupClaudeBillingConnectionForAdmin(input.identifier);
    }),

  unlink: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'claude_billing.connection.unlink',
        target: inputFieldTarget('other', 'userProfileId'),
      },
    })
    .input(unlinkInput)
    .mutation(async ({ input }) => {
      return await adminUnlinkClaudeBillingProfile(input.userProfileId);
    }),
});
