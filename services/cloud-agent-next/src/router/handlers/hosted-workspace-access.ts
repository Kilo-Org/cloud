import type {
  CloudAgentWorkspaceSummary,
  CloudAgentWorktreeId,
  GetCloudAgentWorkspaceParams,
  GetCloudAgentWorkspaceResult,
} from '@kilocode/session-ingest-contracts';
import { hasOrganizationAccess } from '@kilocode/worker-utils';
import { TRPCError } from '@trpc/server';
import { getPgDb } from '../../db/pg.js';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant.js';
import { sessionIngest } from '../../session-ingest-auth.js';
import type { TRPCContext } from '../../types.js';
import { canonicalOrganizationId, sameOrganizationId } from '../../shared/organization-id.js';
import { requireInteractiveSessionSso } from '../../interactive-session-sso.js';

type WorkspaceAccessContext = Pick<
  TRPCContext,
  'env' | 'userId' | 'hostedTenant' | 'legacyTokenOrganizationId' | 'executionCtx'
>;

/** Reads one workspace, within the hosted CLI token's tenant when there is one. */
export function getCloudAgentWorkspace(
  ctx: Pick<TRPCContext, 'env' | 'hostedTenant' | 'legacyTokenOrganizationId' | 'executionCtx'>,
  params: GetCloudAgentWorkspaceParams
): Promise<GetCloudAgentWorkspaceResult> {
  const tenant = effectiveHostedTenant(ctx);
  const ingest = sessionIngest(ctx.env, ctx.executionCtx);
  return tenant
    ? ingest.getTenantCloudAgentWorkspace(tenant.organizationId, params)
    : ingest.getCloudAgentWorkspace(params);
}

/**
 * Resolves one hosted workspace for the authenticated caller.
 *
 * The catalog read is owner-scoped, so a guessed or another owner's
 * `workspaceId` is indistinguishable from a missing one and never reveals the
 * workspace. An explicit organization scope must be one the caller can access
 * and must match the workspace's own tenant, and a workspace whose
 * organization the caller has left stays unreachable. A hosted CLI token
 * reaches only its own tenant, whatever else the caller is a member of.
 */
export async function getAuthorizedHostedWorkspace(
  ctx: WorkspaceAccessContext,
  input: { workspaceId: CloudAgentWorktreeId; kilocodeOrganizationId?: string },
  options: { sessionLimit?: number } = {}
): Promise<CloudAgentWorkspaceSummary> {
  const requestedOrganizationId =
    input.kilocodeOrganizationId === undefined
      ? null
      : canonicalOrganizationId(input.kilocodeOrganizationId);
  assertHostedTenant(effectiveHostedTenant(ctx), requestedOrganizationId);
  if (
    requestedOrganizationId !== null &&
    !(await hasOrganizationAccess(getPgDb(ctx.env), {
      kiloUserId: ctx.userId,
      organizationId: requestedOrganizationId,
    }))
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace access denied' });
  }
  if (requestedOrganizationId !== null) {
    await requireInteractiveSessionSso(ctx.env, requestedOrganizationId);
  }
  const workspace = await getCloudAgentWorkspace(ctx, {
    kiloUserId: ctx.userId,
    workspaceId: input.workspaceId,
    ...(options.sessionLimit === undefined ? {} : { sessionLimit: options.sessionLimit }),
  });
  if (!workspace) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found' });
  }
  if (
    requestedOrganizationId !== null &&
    !sameOrganizationId(workspace.organizationId, requestedOrganizationId)
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace scope mismatch' });
  }
  if (
    workspace.organizationId !== null &&
    !(await hasOrganizationAccess(getPgDb(ctx.env), {
      kiloUserId: ctx.userId,
      organizationId: workspace.organizationId,
    }))
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace access denied' });
  }
  if (workspace.organizationId !== null) {
    await requireInteractiveSessionSso(ctx.env, workspace.organizationId);
  }
  return workspace;
}
