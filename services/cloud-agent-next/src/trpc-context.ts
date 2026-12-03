import type { Context } from 'hono';
import type { HonoContext } from './hono-context.js';
import { requestContext } from './request-context.js';

/** The tRPC context of a request the Worker's middleware admitted. */
export function createTrpcContext(_opts: unknown, c: Context<HonoContext>) {
  return {
    env: c.env,
    executionCtx: requestContext(c),
    codeReviewBindingAction: c.get('codeReviewBindingAction'),
    securityAgentPrepareAttested: c.get('securityAgentPrepareAttested'),
    userId: c.get('userId'),
    authToken: c.get('authToken'),
    botWorkGrant: c.get('botWorkGrant'),
    legacyTokenOrganizationId: c.get('legacyTokenOrganizationId'),
    cloudAgentAuthority: c.get('cloudAgentAuthority'),
    utsSessionReaderUserId: c.get('utsSessionReaderUserId'),
    utsSessionReaderOrganizationId: c.get('utsSessionReaderOrganizationId'),
    utsOrgPendingInteractionsOrganizationId: c.get('utsOrgPendingInteractionsOrganizationId'),
    utsWriteBearer: c.get('utsWriteBearer'),
    utsPrepareBearer: c.get('utsPrepareBearer'),
    utsAdmittedModelId: c.get('utsAdmittedModelId'),
    utsEnvironmentBuildReadUserId: c.get('utsEnvironmentBuildReadUserId'),
    utsAllocationOffersUserId: c.get('utsAllocationOffersUserId'),
    utsAllocationOffersOrganizationId: c.get('utsAllocationOffersOrganizationId'),
    utsSoleWorktreeDeleteUserId: c.get('utsSoleWorktreeDeleteUserId'),
    worktreeChatAdmission: c.get('worktreeChatAdmission'),
    personalRuntimeControl: c.get('personalRuntimeControl'),
    utsSessionDeleteUserId: c.get('utsSessionDeleteUserId'),
    utsHostedWorkspaceDeleteUserId: c.get('utsHostedWorkspaceDeleteUserId'),
    botId: c.get('botId'),
    hostedTenant: c.get('hostedTenant'),
    validatedSessionAccess: c.get('validatedSessionAccess'),
    request: c.req.raw,
  };
}
