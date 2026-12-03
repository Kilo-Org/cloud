import { DEFAULT_BACKEND_URL } from './constants.js';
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
  const url = new URL(
    '/api/cloud-agent-next/write-admission',
    params.env.KILOCODE_BACKEND_BASE_URL || DEFAULT_BACKEND_URL
  );
  // Workerd rejects `redirect: 'error'` ("Invalid redirect value"), so a redirect is
  // surfaced as a 3xx response and refused below like any other non-success.
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${params.bearer}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      cloudAgentSessionId: params.cloudAgentSessionId,
      organizationId: params.organizationId,
      requiresBalance: params.requiresBalance,
      modelId: dispatchedKilocodeModelId(params.modelId) || undefined,
    }),
  }).catch(() => null);

  if (response !== null && response.status >= 300 && response.status < 400) {
    return { success: false, status: 503, message: 'Cloud Agent write admission is unavailable' };
  }

  switch (response?.status) {
    case 204:
      return { success: true };
    case 402:
      return { success: false, status: 402, message: 'Insufficient credits: $1 minimum required' };
    case 401:
    case 403:
      return { success: false, status: 403, message: 'Cloud Agent write access denied' };
    default:
      return { success: false, status: 503, message: 'Cloud Agent write admission is unavailable' };
  }
}
