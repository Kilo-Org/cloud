import {
  createWorkerServiceTokens,
  ServiceTokenError,
  type InvalidatableServiceTokens,
  type MintBinding,
} from '@kilocode/service-token-client';
import { STS_CLOUD_AGENT_NEXT_SESSION_PREPARE } from '@kilocode/sts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';

const tokensByBinding = new WeakMap<MintBinding, InvalidatableServiceTokens>();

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
  binding: MintBinding | undefined,
  controlToken: string
): Promise<HeadersInit> {
  if (!binding) {
    throw new CloudAgentPrepareAuthError(
      'INVALID_CONFIG',
      'Cloud Agent preparation requires the STS binding'
    );
  }
  let tokens = tokensByBinding.get(binding);
  if (!tokens) {
    tokens = createWorkerServiceTokens(binding);
    tokensByBinding.set(binding, tokens);
  }
  try {
    const serviceToken = await tokens.get(STS_CLOUD_AGENT_NEXT_SESSION_PREPARE);
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${controlToken}`,
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${serviceToken}`,
    };
  } catch (error) {
    if (!(error instanceof ServiceTokenError)) throw error;
    if (error.reason === 'unavailable') {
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
}
