import { TRPCError } from '@trpc/server';
import { fetchRequestHandler, type FetchCreateContextFnOptions } from '@trpc/server/adapters/fetch';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { clientIpFromHeaders } from '@kilocode/web-shared/lib/admin/admin-access-log';
import { appShellProceduresRouter } from '@/routers/app-shell-procedures-router';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import { boundTRPCRequest } from '@/lib/trpc/bounded-trpc-request';

export const maxDuration = 800;

/**
 * The shell's own tRPC entry point. It resolves the caller from the shell
 * cookie (the only cookie scoped to `/app-shell`), refuses a cross-origin
 * caller, and mounts only the procedures shell pages call, so a shell session
 * cannot reach the rest of the web API. See `appShellProceduresRouter`.
 */
async function createAppShellTRPCContext({
  req,
}: FetchCreateContextFnOptions): Promise<TRPCContext> {
  const origin = req.headers.get('origin');
  if (origin && origin !== new URL(req.url).origin) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Cross-origin app-shell request' });
  }

  const active = await readActiveAppShellSession();
  if (!active) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'App-shell session required',
    });
  }

  const headersList = new Headers(req.headers);
  return {
    user: active.user,
    browserSso: active.browserSso ?? {},
    headersList,
    ip: clientIpFromHeaders(headersList),
  };
}

const handler = async (incoming: Request): Promise<Response> => {
  const req = await boundTRPCRequest(incoming, appShellProceduresRouter);
  if (req instanceof Response) return req;
  return fetchRequestHandler({
    endpoint: '/app-shell/api/trpc',
    req,
    router: appShellProceduresRouter,
    createContext: createAppShellTRPCContext,
    allowMethodOverride: true,
  });
};

export { handler as GET, handler as POST };
