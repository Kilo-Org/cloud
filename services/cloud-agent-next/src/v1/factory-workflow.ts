import { STS_UTS_WORKFLOW_GRANT_VERIFY } from '@kilocode/sts-contracts';
import {
  FactoryWorkflowVerifyResponseSchema,
  UTS_ENDPOINTS,
  UTS_FACTORY_WORKFLOW_VERIFY_PATH,
  readCapped,
  type FactoryWorkflowBinding,
} from '@kilocode/uts-contracts';
import { readStsToken, type HonoExecutionContext } from '@kilocode/worker-utils/sts-sender';
import { stsBrokerProof } from '../secrets.js';
import type { Env } from '../types.js';
import {
  workspaceEnvironmentId,
  type WorkspaceSpecPayload,
} from '../control-plane/sandbox/workspace-spec.js';
import { authenticationUnavailable, forbidden, notFound, unauthorized } from './errors.js';
import type { V1Auth } from './auth.js';
import type { CreateSandboxInput } from './workspaces.js';
import {
  traceHeaders,
  type TraceContext,
} from '../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

export type FactoryGrant = FactoryWorkflowBinding & { grantId: string };

export async function assertFactoryRequestLive(auth: V1Auth): Promise<void> {
  if (auth.factory && !(await auth.revalidate())) throw unauthorized('Workflow access expired');
}

// Only UTS can check the original SSO connection and the live grant together.
export async function verifyFactoryGrant(
  env: Env,
  input: { userId: string; orgId: string; grantId: string },
  ctx?: HonoExecutionContext,
  traceContext?: TraceContext
): Promise<FactoryWorkflowBinding | null> {
  if (env.ENVIRONMENT !== 'development') return null;
  try {
    const verificationDeadline = AbortSignal.timeout(7_000);
    const caller = await readStsToken(env.STS, STS_UTS_WORKFLOW_GRANT_VERIFY, ctx, {
      brokerProof: stsBrokerProof(env),
      signal: verificationDeadline,
    });
    if (caller.kind !== 'token') throw authenticationUnavailable();
    const signal = AbortSignal.any([verificationDeadline, AbortSignal.timeout(4_500)]);
    const response = await fetch(
      `${UTS_ENDPOINTS[env.ENVIRONMENT].issuer}${UTS_FACTORY_WORKFLOW_VERIFY_PATH}`,
      {
        method: 'POST',
        redirect: 'manual',
        signal,
        headers: {
          authorization: `Bearer ${caller.token}`,
          'content-type': 'application/json',
          ...traceHeaders(traceContext),
        },
        body: JSON.stringify({ grant_id: input.grantId, user_id: input.userId, org: input.orgId }),
      }
    );
    if (response.status !== 200 || response.body === null) {
      await response.body?.cancel();
      if (response.status === 403) return null;
      throw authenticationUnavailable();
    }
    const body = await readCapped(response, 4096, signal);
    return FactoryWorkflowVerifyResponseSchema.parse(JSON.parse(new TextDecoder().decode(body)))
      .factory;
  } catch {
    throw authenticationUnavailable();
  }
}

export function assertFactoryRepository(grant: FactoryGrant, input: CreateSandboxInput): void {
  if (
    input.environmentId !== undefined ||
    input.profileId !== undefined ||
    input.repositories?.length !== 1 ||
    input.repositories[0]?.platform !== 'github' ||
    input.repositories[0].fullName.toLowerCase() !== grant.repository
  ) {
    throw forbidden(
      'repository_not_authorized',
      'The workflow requires its approved GitHub repository'
    );
  }
}

export function assertFactorySandbox(
  grant: FactoryGrant,
  spec: WorkspaceSpecPayload | undefined
): void {
  if (!matchesFactorySandbox(grant, spec)) throw notFound('No such sandbox');
}

export function matchesFactorySandbox(
  grant: FactoryGrant,
  spec: WorkspaceSpecPayload | undefined
): boolean {
  return (
    spec?.factoryGrantId === grant.grantId &&
    spec.mode === 'repository' &&
    spec.owner.orgId !== null &&
    spec.payer.type === 'org' &&
    spec.payer.id === spec.owner.orgId &&
    workspaceEnvironmentId(spec) === null &&
    spec.profileId === null &&
    spec.repositories.length === 1 &&
    spec.repositories[0]?.fullName.toLowerCase() === grant.repository
  );
}
