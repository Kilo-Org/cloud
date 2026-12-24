import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { getKFactoryBrowserAccess } from '@/lib/kfactory/browser-access';

export const kfactoryRouter = createTRPCRouter({
  uiAccess: baseProcedure.query(async ({ ctx }) => {
    const access = await getKFactoryBrowserAccess(ctx.user.id, ctx.credential);
    if (access !== 'allowed') return { enabled: false } as const;
    return { enabled: true, email: ctx.user.google_user_email } as const;
  }),
});
