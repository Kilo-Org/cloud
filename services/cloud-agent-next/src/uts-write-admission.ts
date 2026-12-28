import { postBackendAdmission } from './backend-admission.js';
import { dispatchedKilocodeModelId } from './shared/model-utils.js';
import type { Env } from './types.js';

type WriteAdmission =
  | { success: true }
  | { success: false; status: 402 | 403 | 503; message: string };

export async function validateUtsWriteAdmission(params: {
  env: Pick<Env, 'KILOCODE_BACKEND_BASE_URL'>;
  bearer: string;
  cloudAgentSessionId: string;
  organizationId: string | null;
  requiresBalance: boolean;
  modelId?: string;
}): Promise<WriteAdmission> {
  return postBackendAdmission({
    backendBaseUrl: params.env.KILOCODE_BACKEND_BASE_URL,
    path: '/api/cloud-agent-next/write-admission',
    bearer: params.bearer,
    body: {
      cloudAgentSessionId: params.cloudAgentSessionId,
      organizationId: params.organizationId,
      requiresBalance: params.requiresBalance,
      modelId: dispatchedKilocodeModelId(params.modelId) || undefined,
    },
    unavailableMessage: 'Cloud Agent write admission is unavailable',
    denied: { status: 403, message: 'Cloud Agent write access denied' },
  });
}

export async function validateUtsPrepareAdmission(params: {
  env: Pick<Env, 'KILOCODE_BACKEND_BASE_URL'>;
  bearer: string;
  organizationId: string | null;
  requiresBalance: boolean;
  modelId?: string;
}): Promise<WriteAdmission> {
  return postBackendAdmission({
    backendBaseUrl: params.env.KILOCODE_BACKEND_BASE_URL,
    path: '/api/cloud-agent-next/write-admission',
    bearer: params.bearer,
    body: {
      operation: 'prepare',
      organizationId: params.organizationId,
      requiresBalance: params.requiresBalance,
      modelId: dispatchedKilocodeModelId(params.modelId) || undefined,
    },
    unavailableMessage: 'Cloud Agent write admission is unavailable',
    denied: { status: 403, message: 'Cloud Agent write access denied' },
  });
}
