import 'server-only';
import { createTRPCUntypedClient, httpLink, TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import {
  hasInteractiveBrowserSignIn,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  resourceOriginOf,
  type PersonalRuntimeControl,
} from '@kilocode/uts-contracts';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { z, type ZodType } from 'zod';

const stale = { code: 'UNAUTHORIZED', message: 'Browser session is no longer current' } as const;
const unavailable = {
  code: 'SERVICE_UNAVAILABLE',
  message: 'Cloud Agent controls are temporarily unavailable',
} as const;

const workerErrorSchema = z.object({
  code: z.enum([
    'BAD_REQUEST',
    'UNAUTHORIZED',
    'FORBIDDEN',
    'NOT_FOUND',
    'PAYMENT_REQUIRED',
    'CONFLICT',
    'TOO_MANY_REQUESTS',
    'SERVICE_UNAVAILABLE',
  ]),
});

type BrowserContext = Pick<
  TRPCContext,
  | 'user'
  | 'headersList'
  | 'scopedUtsBrowserSession'
  | 'webSessionId'
  | 'utsBrowserSession'
  | 'credential'
  | 'deviceSessionId'
>;

export function usesLegacyPersonalRuntimeControl(
  ctx: Pick<BrowserContext, 'credential' | 'deviceSessionId' | 'scopedUtsBrowserSession'>
): boolean {
  if (ctx.credential === 'human_bearer' && ctx.deviceSessionId) return true;
  return ctx.scopedUtsBrowserSession !== true;
}

export async function controlPersonalRuntime<T>(
  ctx: BrowserContext,
  operation: PersonalRuntimeControl,
  input: { sessionId: string },
  output: ZodType<T>,
  legacy: () => Promise<T>
): Promise<T> {
  if (usesLegacyPersonalRuntimeControl(ctx)) return legacy();
  // Only a request the auth layer already verified as a current UTS browser session takes the
  // UTS path; every other caller keeps the previous issuer. A selected request never falls back.
  const { webSessionId, utsBrowserSession } = ctx;
  if (!webSessionId || !utsBrowserSession || ctx.headersList?.has('authorization')) {
    throw new TRPCError(stale);
  }
  const setup = existingBrowserSessionSetup();
  const audience = 'cloud-agent-next';
  const origin = setup && resourceOriginOf(setup.environment, audience);
  if (setup === null || origin === null) throw new TRPCError(unavailable);

  const minted = await mintFromRequestSession({
    session: utsBrowserSession,
    userId: ctx.user.id,
    webSessionId,
    target: { scope: PERSONAL_RUNTIME_CONTROL_SCOPES[operation], cloudSession: input.sessionId },
    setup,
  });
  if (minted.kind === 'invalid_session') throw new TRPCError(stale);
  if (minted.kind !== 'issued' || !hasInteractiveBrowserSignIn(minted.claims.amr)) {
    throw new TRPCError(unavailable);
  }

  const client = createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        headers: { authorization: `Bearer ${minted.token}` },
        fetch: (url, init) => fetch(url, { ...init, redirect: 'error', cache: 'no-store' }),
      }),
    ],
  });
  let reply: unknown;
  try {
    reply = await client.mutation(operation, input);
  } catch (cause) {
    if (!(cause instanceof TRPCClientError)) throw cause;
    const refused = workerErrorSchema.safeParse(cause.data);
    if (!refused.success) throw new TRPCError({ ...unavailable, cause });
    throw new TRPCError({ code: refused.data.code, message: cause.message, cause });
  }
  return output.parse(reply);
}
