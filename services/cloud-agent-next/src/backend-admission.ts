import { CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE } from '@kilocode/app-shared/cloud-agent';
import { DEFAULT_BACKEND_URL } from './constants.js';
import { logger } from './logger.js';

export const BACKEND_ADMISSION_FAILED_LOG_TAG = 'cloud_agent_backend_admission_failed';
export const BACKEND_ADMISSION_TIMEOUT_MS = 5_000;

type BackendAdmissionResult<DeniedStatus extends 403 | 404> =
  | { success: true }
  | { success: false; status: 402 | DeniedStatus | 503; message: string };

function sanitizedErrorMessage(error: unknown, bearer: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const sanitized = bearer ? message.replaceAll(bearer, '[redacted]') : message;
  return sanitized.slice(0, 500);
}

async function cancelUnreadResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Body cancellation is best-effort teardown and must not change the admission result.
  }
}

export async function postBackendAdmission<DeniedStatus extends 403 | 404>(params: {
  backendBaseUrl: string | undefined;
  path: string;
  bearer: string;
  body: unknown;
  unavailableMessage: string;
  denied: { status: DeniedStatus; message: string };
  timeoutMs?: number;
}): Promise<BackendAdmissionResult<DeniedStatus>> {
  const url = new URL(params.path, params.backendBaseUrl || DEFAULT_BACKEND_URL);
  // Workerd rejects `redirect: 'error'` ("Invalid redirect value"), so a redirect is
  // surfaced as a 3xx response and refused below like any other non-success.
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${params.bearer}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(params.body),
      signal: AbortSignal.timeout(params.timeoutMs ?? BACKEND_ADMISSION_TIMEOUT_MS),
    });
  } catch (error) {
    logger
      .withFields({
        logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
        path: params.path,
        error: sanitizedErrorMessage(error, params.bearer),
      })
      .error('Backend admission transport failed');
    return { success: false, status: 503, message: params.unavailableMessage };
  }

  try {
    if (response.status >= 300 && response.status < 400) {
      logger
        .withFields({
          logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
          path: params.path,
          httpStatus: response.status,
        })
        .error('Backend admission returned a redirect');
      return { success: false, status: 503, message: params.unavailableMessage };
    }

    switch (response.status) {
      case 204:
        return { success: true };
      case 402:
        return { success: false, status: 402, message: CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE };
      case 401:
      case 403:
        return { success: false, status: params.denied.status, message: params.denied.message };
      default:
        logger
          .withFields({
            logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
            path: params.path,
            httpStatus: response.status,
          })
          .error('Backend admission returned an unexpected status');
        return { success: false, status: 503, message: params.unavailableMessage };
    }
  } finally {
    await cancelUnreadResponseBody(response);
  }
}
