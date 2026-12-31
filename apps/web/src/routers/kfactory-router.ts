import { z } from 'zod';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { getKFactoryBrowserAccess } from '@/lib/kfactory/browser-access';
import {
  canonicalKFactoryOrganizationId,
  type KFactoryWorkspaceSelection,
} from '@/lib/kfactory/workspace';

const UiAccessInput = z
  .object({
    organizationId: z.string().optional(),
  })
  .optional();

export const kfactoryRouter = createTRPCRouter({
  uiAccess: baseProcedure.input(UiAccessInput).query(async ({ ctx, input }) => {
    if (!ctx.user.can_access_factory) return { enabled: false } as const;
    let selection: KFactoryWorkspaceSelection = { kind: 'personal' };
    if (input?.organizationId !== undefined) {
      const organizationId = canonicalKFactoryOrganizationId(input.organizationId);
      if (organizationId === null) return { enabled: false } as const;
      selection = { kind: 'organization', organizationId };
    }
    const access = await getKFactoryBrowserAccess(ctx.user.id, ctx.credential, selection, {
      browserSso: ctx.browserSso ?? {},
    });
    if (access !== 'allowed') return { enabled: false } as const;
    return { enabled: true, email: ctx.user.google_user_email } as const;
  }),
});
