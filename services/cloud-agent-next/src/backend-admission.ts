import { CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE } from '@kilocode/app-shared/cloud-agent';
import { DEFAULT_BACKEND_URL } from './constants.js';

export async function postBackendAdmission<DeniedStatus extends 403 | 404>(params: {
  backendBaseUrl: string | undefined;
  path: string;
  bearer: string;
  body: unknown;
  unavailableMessage: string;
  denied: { status: DeniedStatus; message: string };
}): Promise<
  { success: true } | { success: false; status: 402 | DeniedStatus | 503; message: string }
> {
  const url = new URL(params.path, params.backendBaseUrl || DEFAULT_BACKEND_URL);
  // Workerd rejects `redirect: 'error'` ("Invalid redirect value"), so a redirect is
  // surfaced as a 3xx response and refused below like any other non-success.
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${params.bearer}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params.body),
  }).catch(() => null);

  if (response !== null && response.status >= 300 && response.status < 400) {
    return { success: false, status: 503, message: params.unavailableMessage };
  }

  switch (response?.status) {
    case 204:
      return { success: true };
    case 402:
      return { success: false, status: 402, message: CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE };
    case 401:
    case 403:
      return { success: false, status: params.denied.status, message: params.denied.message };
    default:
      return { success: false, status: 503, message: params.unavailableMessage };
  }
}
