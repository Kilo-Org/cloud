import {
  WORKTREE_CHAT_SCOPE,
  WORKTREE_GRANT_ACTOR,
  WORKTREE_GRANT_TOKEN_SECONDS,
  WORKTREE_RUNTIME_SCOPE,
  WorktreeGrantDestinationSchema,
  WorktreeGrantRequestSchema,
  worktreeRuntimeTarget,
} from '@kilocode/worker-utils/worktree-runtime-grant';
import {
  KILO_API_AUDIENCE,
  KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE,
  KILO_WEB_CLIENT_ID,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
} from '@kilocode/uts-contracts';
import { withIdentityStore, type WaitUntil } from '../db/client';
import type { UtsConfig } from '../env';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
  type OrgAuthority,
} from '../sso-authority/ports';
import { browserSessionConnectionById, worktreeSessionConnection } from '../sso-authority/prefetch';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import { slowDown, verifySubject } from './endpoint';
import { exchangeRetryAfter, type ExchangeWindows } from './limits';
import { revokeWorktreeGrant, worktreeGrant } from './workspace-grant-store';

export type WorkspaceGrantDeps = {
  callers: ServiceTokenVerifier;
  keys: Parameters<typeof verifySubject>[2];
  sign: SignerAccess;
  config: UtsConfig;
  connectionString: string;
  ctx: WaitUntil;
  ports: AuthorityPorts;
  /** A worktree revoke answers only once a feed object took its `workflow_grant` entry. */
  publish: FeedPublish;
  /** Per-isolate workload/operation attempt budgets, charged after caller verification. */
  windows?: ExchangeWindows;
};

/** Charge one action of the verified workload its budget; a revoke keeps its own bucket. */
export function chargeWorkspaceBudget(
  deps: WorkspaceGrantDeps,
  workload: string,
  action: string
): Response | null {
  if (deps.windows === undefined) return null;
  const wait = exchangeRetryAfter(deps.windows, 'caller', `${workload}:${action}`, Date.now());
  return wait === null ? null : slowDown('caller', wait);
}

export async function readWorkspaceBrowserAdmission(
  deps: WorkspaceGrantDeps,
  token: string,
  scope: string,
  binding: { ownerId: string; organizationId: string | null },
  now: number
) {
  const verified = await verifySubject(token, deps.config, deps.keys, WORKTREE_GRANT_ACTOR, now);
  if (verified.status !== 'ok') return { status: verified.status } as const;
  const { claims, kid } = verified.subject;
  if (
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.scope !== scope ||
    claims.sub !== binding.ownerId ||
    (claims.org ?? null) !== binding.organizationId ||
    claims.exp <= now ||
    claims.iat > now ||
    claims.req !== undefined ||
    claims.bot_user !== undefined ||
    claims.workflow_grant !== undefined
  ) {
    return { status: 'invalid' } as const;
  }
  return {
    status: 'valid',
    source: { id: claims.sid, issuedAt: new Date(claims.iat * 1000), kid },
  } as const;
}

export async function handleWorktreeRuntimeGrant(
  request: Request,
  deps: WorkspaceGrantDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const invalidGrant = () => oauthError('invalid_grant', 403);
  try {
    const caller = await deps.callers(
      request.headers.get('authorization'),
      UTS_RUNTIME_DELEGATION_STS_SCOPE
    );
    if (caller.status === 'unavailable') return temporarilyUnavailable();
    if (caller.status !== 'verified' || caller.workload !== WORKTREE_GRANT_ACTOR) {
      return oauthError('invalid_client', 401, undefined, {
        'WWW-Authenticate': 'Bearer realm="uts"',
      });
    }
    const parsed = WorktreeGrantRequestSchema.safeParse(await readBoundedJson(request, 12 * 1024));
    if (!parsed.success) return oauthError('invalid_request', 400);
    const input = parsed.data;
    const budget = chargeWorkspaceBudget(deps, caller.workload, input.action);
    if (budget !== null) return budget;
    const { binding } = input;
    if (input.action === 'revoke') {
      const entries = await withIdentityStore(deps.connectionString, deps.ctx, store =>
        revokeWorktreeGrant(store, binding)
      );
      if (entries.length !== 0 && (await deps.publish(entries)) !== 'published') {
        return temporarilyUnavailable();
      }
      return new Response(null, { status: 204 });
    }
    const destination = WorktreeGrantDestinationSchema.strip().parse(binding);
    const catalog = input.action === 'renew' && input.audience === KILO_API_AUDIENCE;
    if (catalog && destination.organizationId === null) return invalidGrant();
    let source: { id: string; issuedAt: Date; kid: string } | null = null;
    if (input.action === 'issue') {
      const verified = await readWorkspaceBrowserAdmission(
        deps,
        input.admission,
        WORKTREE_CHAT_SCOPE,
        destination,
        Math.floor(Date.now() / 1000)
      );
      if (verified.status === 'unavailable') return temporarilyUnavailable();
      if (verified.status !== 'valid') return invalidGrant();
      source = verified.source;
    }
    const authority = await resolveOrgAuthorityOrNull(
      deps.ports,
      destination.ownerId,
      destination.organizationId
    );
    const row = await withIdentityStore(deps.connectionString, deps.ctx, async store => {
      const target =
        source !== null
          ? await store.drizzle(db => browserSessionConnectionById(db, source.id))
          : await store.drizzle(db => worktreeSessionConnection(db, destination.grantId));
      const sessionSso: OrgAuthority | null | undefined =
        target === null
          ? undefined
          : target.connection === null
            ? null
            : await ssoAuthorityForConnection(deps.ports.sso, target.connection);
      return worktreeGrant(
        store,
        deps.config.environment,
        input,
        destination,
        source,
        authority,
        sessionSso
      );
    });
    const now = Math.floor(Date.now() / 1000);
    if (!row || row.deadline <= now) return invalidGrant();
    const checkedDestination = row.destination;
    const signed = await deps.sign(checkedDestination.grantId, [
      {
        iss: deps.config.endpoints.issuer,
        aud: catalog ? KILO_API_AUDIENCE : WORKTREE_GRANT_ACTOR,
        sub: checkedDestination.ownerId,
        ...(checkedDestination.organizationId === null
          ? {}
          : { org: checkedDestination.organizationId }),
        client_id: WORKTREE_GRANT_ACTOR,
        scope: catalog ? KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE : WORKTREE_RUNTIME_SCOPE,
        sid: checkedDestination.grantId,
        workflow_grant: true,
        workflow_root: row.browser_session_id,
        act: { sub: WORKTREE_GRANT_ACTOR },
        req: WORKTREE_GRANT_ACTOR,
        target: worktreeRuntimeTarget(checkedDestination),
        jti: crypto.randomUUID(),
        iat: now,
        exp: Math.min(row.deadline, now + WORKTREE_GRANT_TOKEN_SECONDS),
        env: deps.config.environment,
      },
    ]);
    if (signed.status === 'unavailable') return temporarilyUnavailable();
    if (signed.status !== 'signed') return oauthError('server_error', 500);
    return jsonResponse(
      {
        destination: checkedDestination,
        browserSessionId: row.browser_session_id,
        issuedAt: row.issued_at,
        deadline: row.deadline,
        token: signed.tokens[0],
      },
      200,
      { 'Cache-Control': 'no-store' }
    );
  } catch (error) {
    return failureResponse(error, 'worktree_runtime_grant');
  }
}
