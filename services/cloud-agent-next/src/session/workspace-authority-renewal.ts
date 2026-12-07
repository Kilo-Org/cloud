import jwt from 'jsonwebtoken';
import {
  createRuntimeAuthorization,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { readCloudAgentNextSecret } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { getWorkspaceStub } from '../control-plane/workspace/workspace-stub.js';
import { logger } from '../logger.js';
import type { Env } from '../types.js';
import { withDORetry } from '../utils/do-retry.js';
import {
  logRuntimeAuthorizationDiagnostic,
  type RuntimeAuthorizationDiagnosticPolicy,
} from './runtime-authorization-diagnostics.js';
import { runtimeAuthorizationLifetime } from './runtime-authorization-lifetime.js';
import { runtimeTokenAudienceMode } from './runtime-authorization-persistence.js';

/**
 * Whether a send carries the owner's own user credential. Delegated runtime
 * tokens, Cloud Agent authority and automation admissions never renew a
 * workspace authority.
 */
function isUserAdmission(token: string): boolean {
  const claims = jwt.decode(token);
  if (claims === null || typeof claims !== 'object') return false;
  const admission: unknown = claims.runtimeAdmission;
  return (
    !('cloudAgentAuthority' in claims) &&
    !('runtimeAuthorization' in claims) &&
    typeof admission === 'object' &&
    admission !== null &&
    'source' in admission &&
    admission.source === 'user'
  );
}

/**
 * A user send in any chat of a workspace is the owner re-authorizing that
 * workspace. When its Cloud Agent authority has expired, mint a new
 * delegation from the user's credential, with live owner, organization and
 * device-session checks, and hand it to the workspace. A revoked, deleted or
 * still active authority is left unchanged. MCP is optional, so a failure here
 * never fails the user's send.
 */
export async function renewWorkspaceAuthorityForUserSend(input: {
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken: string | undefined;
  workspaceSessionId: string | undefined;
  /** A hosted CLI send logs without the workspace ID. */
  diagnosticPolicy?: RuntimeAuthorizationDiagnosticPolicy;
}): Promise<void> {
  const { env, ctx, userId, authToken, workspaceSessionId } = input;
  const policy = input.diagnosticPolicy ?? 'session';
  if (authToken === undefined || workspaceSessionId === undefined) return;
  if (!isUserAdmission(authToken)) return;
  const stub = () => getWorkspaceStub(env, userId, workspaceSessionId);
  try {
    const status = await withDORetry(stub, workspace => workspace.describe(), 'describe');
    if (status.state !== 'expired' || status.authorizationId === null) return;
    const expectedAuthorizationId = status.authorizationId;
    const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null);
    if (!secret) return;
    const created = await createRuntimeAuthorization({
      token: authToken,
      secret,
      connectionString: env.HYPERDRIVE.connectionString,
      resourceKind: 'cloud-agent-next',
      resourceId: workspaceSessionId,
      environment: resolveRuntimeEnvironment(env.ENVIRONMENT),
      ...runtimeAuthorizationLifetime(env),
      audienceMode: runtimeTokenAudienceMode(env),
      ...(status.organizationId === null ? {} : { organizationId: status.organizationId }),
      onAdmissionRejected: reason =>
        logRuntimeAuthorizationDiagnostic(workspaceSessionId, 'admission', reason, policy),
      onBindingRejected: reason =>
        logRuntimeAuthorizationDiagnostic(
          workspaceSessionId,
          'workspace_authority',
          reason,
          policy
        ),
    });
    const result = await withDORetry(
      stub,
      async workspace =>
        workspace.reauthorize({
          expectedAuthorizationId,
          runtimeAuthorizationSeal: await sealRuntimeAuthorization(created.authorization, secret),
          ...(policy === 'identifier-free' ? { diagnosticPolicy: policy } : {}),
        }),
      'reauthorize'
    );
    if (result.status !== 'renewed' && result.status !== 'not-needed') {
      if (policy === 'identifier-free') {
        logger
          .withFields({
            event: 'cloud_agent_next_hosted_cli_send_refused',
            stage: 'workspace_authority',
            reason: 'renewal_refused',
          })
          .warn('Workspace Cloud Agent authority renewal refused');
      } else {
        logger
          .withFields({ workspaceSessionId, status: result.status })
          .warn('Workspace Cloud Agent authority renewal refused');
      }
    }
  } catch (error) {
    if (policy === 'identifier-free') {
      logger
        .withFields({
          event: 'cloud_agent_next_hosted_cli_send_failed',
          stage: 'workspace_authority',
          reason: 'renewal_unavailable',
        })
        .warn('Workspace Cloud Agent authority renewal unavailable');
    } else {
      logger
        .withFields({
          workspaceSessionId,
          error: error instanceof Error ? error.name : 'unknown',
        })
        .warn('Workspace Cloud Agent authority renewal unavailable');
    }
  }
}
