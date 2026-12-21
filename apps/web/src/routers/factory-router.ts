import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { getFactoryBrowserAccess } from '@/lib/factory/browser-access';

export const factoryRouter = createTRPCRouter({
  uiAccess: baseProcedure.query(async ({ ctx }) => {
    const access = await getFactoryBrowserAccess(ctx.user.id, ctx.credential);
    if (access !== 'allowed') return { enabled: false } as const;
    return { enabled: true, email: ctx.user.google_user_email } as const;
  }),
});
