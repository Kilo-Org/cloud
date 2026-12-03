import 'server-only';
import { createTRPCUntypedClient, httpLink, TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import {
  hasInteractiveBrowserSignIn,
  KILO_WEB_CLIENT_ID,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  resourceOriginOf,
  UtsAccessTokenClaimsSchema,
  type PersonalRuntimeControl,
} from '@kilocode/uts-contracts';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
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
  | 'webSessionPepper'
  | 'credential'
  | 'deviceSessionId'
>;

export async function controlPersonalRuntime<T>(
  ctx: BrowserContext,
  operation: PersonalRuntimeControl,
  input: { sessionId: string },
  output: ZodType<T>,
  legacy: () => Promise<T>
): Promise<T> {
  if (process.env.CLOUD_AGENT_PERSONAL_RUNTIME_CONTROL_TOKEN_ISSUER !== 'uts') return legacy();
  if (ctx.credential === 'human_bearer' && ctx.deviceSessionId) return legacy();
  // Only a request the auth layer already verified as a current UTS browser session takes the
  // UTS path; every other caller keeps the previous issuer. A selected request never falls back.
  if (ctx.scopedUtsBrowserSession !== true) return legacy();
  const { headersList, webSessionId, webSessionPepper } = ctx;
  if (
    !headersList ||
    headersList.has('authorization') ||
    !webSessionId ||
    webSessionPepper === undefined
  ) {
    throw new TRPCError(stale);
  }
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  const audience = 'cloud-agent-next';
  const origin = setup && resourceOriginOf(setup.environment, audience);
  if (setup === null || origin === null) throw new TRPCError(unavailable);

  const authority = await readBrowserAuthority(
    headersList.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (authority.kind === 'unavailable') throw new TRPCError(unavailable);
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== ctx.user.id
  ) {
    throw new TRPCError(stale);
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)) {
    throw new TRPCError(stale);
  }

  const scope = PERSONAL_RUNTIME_CONTROL_SCOPES[operation];
  const minted = await setup.client.mintAccountToken(credential.handle, {
    scope,
    cloudSession: input.sessionId,
  });
  if (minted.kind === 'invalid_session') throw new TRPCError(stale);
  if (minted.kind !== 'ok') throw new TRPCError(unavailable);
  let claims;
  try {
    claims = UtsAccessTokenClaimsSchema.safeParse(decodeJwt(minted.value)).data;
  } catch {
    throw new TRPCError(unavailable);
  }
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.aud !== audience ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.scope !== scope ||
    claims.sid !== webSessionId ||
    claims.sub !== ctx.user.id ||
    claims.cloud_session !== input.sessionId ||
    claims.org !== undefined ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined ||
    !hasInteractiveBrowserSignIn(claims.amr)
  )
    throw new TRPCError(unavailable);

  const client = createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        headers: { authorization: `Bearer ${minted.value}` },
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
