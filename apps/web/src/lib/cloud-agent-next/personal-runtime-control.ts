import 'server-only';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import {
  hasInteractiveBrowserSignIn,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  type PersonalRuntimeControl,
} from '@kilocode/uts-contracts';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { z, type ZodType } from 'zod';
import {
  assertCurrentBrowserAuthority,
  createScopedBrowserTrpcClient,
  mintScopedBrowserToken,
  resolveScopedBrowserSession,
} from './scoped-browser-session';

const stale = { code: 'UNAUTHORIZED', message: 'Browser session is no longer current' } as const;
const unavailable = {
  code: 'SERVICE_UNAVAILABLE',
  message: 'Cloud Agent controls are temporarily unavailable',
} as const;
const errors = {
  stale: () => new TRPCError(stale),
  unavailable: () => new TRPCError(unavailable),
};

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
  const resolved = resolveScopedBrowserSession(ctx, errors);
  await assertCurrentBrowserAuthority(resolved, errors);
  const minted = await mintScopedBrowserToken(
    resolved,
    { scope: PERSONAL_RUNTIME_CONTROL_SCOPES[operation], cloudSession: input.sessionId },
    errors
  );
  if (!hasInteractiveBrowserSignIn(minted.claims.amr)) {
    throw new TRPCError(unavailable);
  }

  const client = createScopedBrowserTrpcClient(resolved.origin, minted.token);
  let reply: unknown;
  try {
    reply = await client.mutation(operation, input);
  } catch (cause) {
    if (!(cause instanceof TRPCClientError)) throw cause;
    const refused = workerErrorSchema.safeParse({
      code: readCloudAgentErrorFields(cause).code,
    });
    if (!refused.success) throw new TRPCError({ ...unavailable, cause });
    throw new TRPCError({ code: refused.data.code, message: cause.message, cause });
  }
  return output.parse(reply);
}
