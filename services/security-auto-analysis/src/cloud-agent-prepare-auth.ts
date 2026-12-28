import { stsBrokerProof, type StsBrokerEnv } from './secrets';
import type { MintBinding, ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { STS_CLOUD_AGENT_NEXT_SESSION_PREPARE } from '@kilocode/sts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';

type PrepareAuthFailureCode =
  | 'INVALID_CONFIG'
  | 'PERMISSION_DENIED_PERMANENT'
  | 'REQUEUE_TEMPORARY_PRECONDITION';

export class CloudAgentPrepareAuthError extends Error {
  constructor(
    readonly failureCode: PrepareAuthFailureCode,
    message: string
  ) {
    super(message);
  }
}

export async function cloudAgentPrepareHeaders(
  env: StsBrokerEnv & { STS?: MintBinding },
  controlToken: string,
  ctx?: ServiceTokensExecutionContext
): Promise<HeadersInit> {
  const read = await readStsToken(env.STS, STS_CLOUD_AGENT_NEXT_SESSION_PREPARE, ctx, {
    brokerProof: stsBrokerProof(env),
  });
  if (read.kind === 'token') {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${controlToken}`,
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${read.token}`,
    };
  }
  if (read.reason === 'sts_binding_missing') {
    throw new CloudAgentPrepareAuthError(
      'INVALID_CONFIG',
      'Cloud Agent preparation requires the STS binding'
    );
  }
  if (read.reason === 'token_unavailable') {
    throw new CloudAgentPrepareAuthError(
      'REQUEUE_TEMPORARY_PRECONDITION',
      'Cloud Agent preparation credentials are temporarily unavailable'
    );
  }
  throw new CloudAgentPrepareAuthError(
    'PERMISSION_DENIED_PERMANENT',
    'Cloud Agent preparation credentials were denied'
  );
}
