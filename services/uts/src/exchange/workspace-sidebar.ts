import {
  SIDEBAR_OPERATION_SCOPES,
  SidebarGrantRequestSchema,
  WORKSPACE_PARENT_SCOPE,
  sidebarOperationTarget,
} from '@kilocode/worker-utils/workspace-sidebar-grant';
import {
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
} from '@kilocode/uts-contracts';
import { withIdentityStore } from '../db/client';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type OrgAuthority,
} from '../sso-authority/ports';
import { browserSessionConnectionById, sidebarSessionConnection } from '../sso-authority/prefetch';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import { verifySubject } from './endpoint';
import { sidebarGrant } from './workspace-grant-store';
import {
  chargeWorkspaceBudget,
  readWorkspaceBrowserAdmission,
  type WorkspaceGrantDeps,
} from './worktree-runtime';

export async function handleWorkspaceSidebarGrant(
  request: Request,
  deps: WorkspaceGrantDeps
): Promise<Response> {
  if (request.method !== 'POST')
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  const caller = await deps.callers(
    request.headers.get('authorization'),
    UTS_RUNTIME_DELEGATION_STS_SCOPE
  );
  if (caller.status === 'unavailable') return temporarilyUnavailable();
  if (caller.status !== 'verified' || caller.workload !== UTS_RUNTIME_DELEGATION_ACTOR) {
    return oauthError('invalid_client', 401, undefined, {
      'WWW-Authenticate': 'Bearer realm="uts"',
    });
  }
  try {
    const parsed = SidebarGrantRequestSchema.safeParse(await readBoundedJson(request, 12 * 1024));
    if (!parsed.success) return oauthError('invalid_request', 400);
    const input = parsed.data;
    const budget = chargeWorkspaceBudget(deps, caller.workload, input.action);
    if (budget !== null) return budget;
    const { parent } = input;
    const now = Math.floor(Date.now() / 1000);
    let source: { id: string; issuedAt: Date; kid: string } | undefined;
    let proofExpiresAt: number | undefined;
    let proofKid: string | undefined;
    let proofIssuedAt: number | undefined;
    if (input.action === 'register') {
      const verified = await readWorkspaceBrowserAdmission(
        deps,
        input.admission,
        WORKSPACE_PARENT_SCOPE,
        parent,
        now
      );
      if (verified.status === 'unavailable') return temporarilyUnavailable();
      if (verified.status !== 'valid') return oauthError('invalid_grant', 403);
      source = verified.source;
    } else if (input.action === 'verify') {
      const checked = await verifySubject(
        input.proof,
        deps.config,
        deps.keys,
        UTS_RUNTIME_DELEGATION_ACTOR,
        now,
        'work_launch'
      );
      if (checked.status === 'unavailable') return temporarilyUnavailable();
      if (checked.status !== 'ok') return oauthError('invalid_grant', 403);
      const { claims } = checked.subject;
      if (
        claims.exp <= now ||
        claims.iat > now ||
        claims.sid !== parent.grantId ||
        claims.sub !== parent.ownerId ||
        (claims.org ?? null) !== parent.organizationId ||
        claims.client_id !== UTS_RUNTIME_DELEGATION_ACTOR ||
        claims.req !== UTS_RUNTIME_DELEGATION_ACTOR ||
        claims.act?.sub !== UTS_RUNTIME_DELEGATION_ACTOR ||
        claims.scope !== SIDEBAR_OPERATION_SCOPES[input.operation.type] ||
        claims.target !== sidebarOperationTarget(parent, input.operation)
      ) {
        return oauthError('invalid_grant', 403);
      }
      proofExpiresAt = claims.exp;
      proofKid = checked.subject.kid;
      proofIssuedAt = claims.iat;
    }
    if (
      'operation' in input &&
      input.operation.type === 'move' &&
      input.operation.childSessionId === parent.workspaceSessionId
    )
      return oauthError('invalid_grant', 403);
    const authority = await resolveOrgAuthorityOrNull(
      deps.ports,
      parent.ownerId,
      parent.organizationId
    );
    const row = await withIdentityStore(deps.connectionString, deps.ctx, async store => {
      const target =
        source !== undefined
          ? await store.drizzle(db => browserSessionConnectionById(db, source.id))
          : await store.drizzle(db => sidebarSessionConnection(db, parent.grantId));
      const sessionSso: OrgAuthority | null | undefined =
        target === null
          ? undefined
          : target.connection === null
            ? null
            : await ssoAuthorityForConnection(deps.ports.sso, target.connection);
      return sidebarGrant(
        store,
        deps.config.environment,
        input,
        source,
        authority,
        proofKid,
        proofIssuedAt,
        sessionSso
      );
    });
    if (input.action === 'status')
      return jsonResponse({ allowed: row !== null && 'allowed' in row && row.allowed }, 200, {
        'Cache-Control': 'no-store',
      });
    if (input.action === 'revoke') return new Response(null, { status: 204 });
    const issuedAt = Math.floor(Date.now() / 1000);
    // Recheck against the time after the identity-store call: a proof may lapse while it runs.
    if (
      !row ||
      !('deadline' in row) ||
      !('parent' in row) ||
      row.deadline === undefined ||
      row.parent === undefined ||
      row.deadline <= issuedAt ||
      (proofExpiresAt !== undefined && proofExpiresAt <= issuedAt)
    )
      return oauthError('invalid_grant', 403);
    if (input.action !== 'derive') return new Response(null, { status: 204 });
    const checkedParent = row.parent;
    const signed = await deps.sign(checkedParent.grantId, [
      {
        iss: deps.config.endpoints.issuer,
        aud: UTS_RUNTIME_DELEGATION_ACTOR,
        sub: checkedParent.ownerId,
        ...(checkedParent.organizationId === null ? {} : { org: checkedParent.organizationId }),
        client_id: UTS_RUNTIME_DELEGATION_ACTOR,
        scope: SIDEBAR_OPERATION_SCOPES[input.operation.type],
        sid: checkedParent.grantId,
        workflow_grant: true,
        act: { sub: UTS_RUNTIME_DELEGATION_ACTOR },
        req: UTS_RUNTIME_DELEGATION_ACTOR,
        target: sidebarOperationTarget(checkedParent, input.operation),
        jti: crypto.randomUUID(),
        iat: issuedAt,
        exp: Math.min(row.deadline, issuedAt + 30),
        env: deps.config.environment,
      },
    ]);
    if (signed.status === 'unavailable') return temporarilyUnavailable();
    if (signed.status !== 'signed') return oauthError('server_error', 500);
    return jsonResponse({ token: signed.tokens[0] }, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return failureResponse(error, 'workspace_sidebar_grant');
  }
}
