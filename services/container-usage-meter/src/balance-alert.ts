import {
  STS_WEB_COMPUTE_BALANCE_ALERT,
  webInternalSender,
  webInternalCredential,
  type WebInternalAuthEnv,
  type WebInternalCredentialFailure,
} from '@kilocode/worker-utils/web-internal-credential';
import { requireWorkerEnvironment } from '@kilocode/secrets-client';
import {
  containerUsageMeterBrokerProof,
  readContainerUsageMeterSecret,
  type ContainerUsageMeterSecretsEnv,
} from './secrets';

type BalanceAlertFailureReason =
  | 'invalid_url'
  | 'invalid_environment'
  | 'credential_unavailable'
  | 'credential_error'
  | 'timeout'
  | 'aborted'
  | 'redirect'
  | 'network'
  | 'http_error'
  | 'unknown';

type BalanceAlertFailureDetails = {
  reason: BalanceAlertFailureReason;
  credentialReason?: WebInternalCredentialFailure;
  status?: number;
  errorName?: string;
};

function errorNameOf(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'NonErrorThrow';
  const name = (error as { name?: unknown }).name;
  if (typeof name !== 'string') return 'Error';
  return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) ? name : 'Error';
}

function logFailure(organizationId: string, details: BalanceAlertFailureDetails): void {
  console.error(
    JSON.stringify({
      event: 'organization_compute_balance_alert_failed',
      organizationId,
      ...details,
    })
  );
}

function fetchFailureDetails(
  error: unknown
): Pick<BalanceAlertFailureDetails, 'reason' | 'errorName'> {
  const errorName = errorNameOf(error);
  const reason: BalanceAlertFailureReason =
    errorName === 'TimeoutError'
      ? 'timeout'
      : errorName === 'AbortError'
        ? 'aborted'
        : error instanceof TypeError
          ? 'network'
          : 'unknown';
  return { reason, errorName };
}

export async function notifyOrganizationBalanceAlert(
  env: Pick<Cloudflare.Env, 'KILOCODE_BACKEND_BASE_URL'> &
    ContainerUsageMeterSecretsEnv &
    WebInternalAuthEnv,
  organizationId: string
): Promise<void> {
  try {
    let url: URL;
    try {
      url = new URL(
        '/api/internal/organizations/compute-balance-alert',
        env.KILOCODE_BACKEND_BASE_URL
      );
    } catch (error) {
      logFailure(organizationId, { reason: 'invalid_url', errorName: errorNameOf(error) });
      return;
    }

    // Production and the local stack send a `web:compute-balance-alert.send` STS token; any other
    // development deployment sends the internal secret. The target URL reaches the credential so
    // an STS token is minted only for a web production origin.
    let workerEnv: ReturnType<typeof requireWorkerEnvironment>;
    try {
      workerEnv = requireWorkerEnvironment(env.WORKER_ENV);
    } catch (error) {
      logFailure(organizationId, { reason: 'invalid_environment', errorName: errorNameOf(error) });
      return;
    }

    let credential: Awaited<ReturnType<typeof webInternalCredential>>;
    try {
      credential = await webInternalCredential(
        webInternalSender(env, workerEnv === 'production'),
        STS_WEB_COMPUTE_BALANCE_ALERT,
        {
          header: 'X-Internal-Secret',
          secret: () => readContainerUsageMeterSecret(env),
        },
        url.href,
        { brokerProof: () => containerUsageMeterBrokerProof(env) }
      );
    } catch (error) {
      logFailure(organizationId, { reason: 'credential_error', errorName: errorNameOf(error) });
      return;
    }
    if (credential.kind === 'unavailable') {
      logFailure(organizationId, {
        reason: 'credential_unavailable',
        credentialReason: credential.reason,
      });
      return;
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        // A redirect target must never receive the credential: the bearer is for this origin only.
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json', [credential.header]: credential.value },
        body: JSON.stringify({ organizationId }),
        signal: AbortSignal.timeout(3_000),
      });
    } catch (error) {
      logFailure(organizationId, fetchFailureDetails(error));
      return;
    }

    // Capture the status before cancelling the body so a cancellation failure still attributes it.
    const status = response.status;
    // Workers exposes `opaqueredirect` for manual redirects even though the DOM lib types omit it.
    const responseType: string = response.type;
    const isRedirect = responseType === 'opaqueredirect' || (status >= 300 && status < 400);
    try {
      await response.body?.cancel();
    } catch (error) {
      const errorName = errorNameOf(error);
      if (isRedirect) {
        logFailure(organizationId, { reason: 'redirect', status, errorName });
      } else if (!response.ok) {
        logFailure(organizationId, { reason: 'http_error', status, errorName });
      } else {
        // The endpoint accepted the alert; only local body cleanup failed.
        logFailure(organizationId, { reason: 'unknown', status, errorName });
      }
      return;
    }

    if (isRedirect) {
      logFailure(organizationId, { reason: 'redirect', status });
    } else if (!response.ok) {
      logFailure(organizationId, { reason: 'http_error', status });
    }
  } catch (error) {
    logFailure(organizationId, { reason: 'unknown', errorName: errorNameOf(error) });
  }
}
