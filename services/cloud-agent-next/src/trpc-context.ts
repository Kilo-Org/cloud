import type { Context } from 'hono';
import type { HonoContext } from './hono-context.js';
import { requestContext } from './request-context.js';
import type { RequestAuthContext } from './types.js';

const AUTH_CONTEXT_KEYS = {
  cloudAgentAuthority: true,
  botWorkGrant: true,
  utsSessionReaderUserId: true,
  utsPersonalSessionReader: true,
  utsSessionReaderOrganizationId: true,
  utsOrgPendingInteractionsOrganizationId: true,
  utsWriteBearer: true,
  utsPrepareBearer: true,
  utsAdmittedModelId: true,
  utsEnvironmentBuildReadUserId: true,
  utsAllocationOffersUserId: true,
  utsAllocationOffersOrganizationId: true,
  utsReviewOffersOnly: true,
  utsSoleWorktreeDeleteUserId: true,
  worktreeChatAdmission: true,
  personalRuntimeControl: true,
  utsSessionDeleteUserId: true,
  utsHostedWorkspaceDeleteUserId: true,
  userId: true,
  authToken: true,
  legacyTokenOrganizationId: true,
  botId: true,
  hostedTenant: true,
  validatedSessionAccess: true,
} as const satisfies Record<keyof RequestAuthContext, true>;

const authContextKeys = Object.keys(AUTH_CONTEXT_KEYS) as (keyof RequestAuthContext)[];

function readAuthContext(c: Context<HonoContext>): RequestAuthContext {
  return Object.fromEntries(
    authContextKeys.map(key => [key, c.get(key)] as const)
  ) as RequestAuthContext;
}

/** The tRPC context of a request the Worker's middleware admitted. */
export function createTrpcContext(_opts: unknown, c: Context<HonoContext>) {
  const auth = readAuthContext(c);
  return {
    env: c.env,
    executionCtx: requestContext(c),
    ...auth,
    userId: auth.userId as string,
    authToken: auth.authToken as string,
    request: c.req.raw,
  };
}
