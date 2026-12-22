import {
  STS_WEB_COMPUTE_BALANCE_ALERT,
  webInternalSender,
  webInternalCredential,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import { requireWorkerEnvironment } from '@kilocode/secrets-client';
import {
  containerUsageMeterBrokerProof,
  readContainerUsageMeterSecret,
  type ContainerUsageMeterSecretsEnv,
} from './secrets';

export async function notifyOrganizationBalanceAlert(
  env: Pick<Cloudflare.Env, 'KILOCODE_BACKEND_BASE_URL'> &
    ContainerUsageMeterSecretsEnv &
    WebInternalAuthEnv,
  organizationId: string
): Promise<void> {
  try {
    const url = new URL(
      '/api/internal/organizations/compute-balance-alert',
      env.KILOCODE_BACKEND_BASE_URL
    );
    // Production and the local stack send a `web:compute-balance-alert.send` STS token; any other
    // development deployment sends the internal secret. The target URL reaches the credential so
    // an STS token is minted only for a web production origin.
    const workerEnv = requireWorkerEnvironment(env.WORKER_ENV);
    const credential = await webInternalCredential(
      webInternalSender(env, workerEnv === 'production'),
      STS_WEB_COMPUTE_BALANCE_ALERT,
      {
        header: 'X-Internal-Secret',
        secret: () => readContainerUsageMeterSecret(env),
      },
      url.href,
      { brokerProof: () => containerUsageMeterBrokerProof(env) }
    );
    if (credential.kind === 'unavailable') {
      throw new Error('Internal service authentication is unavailable');
    }
    const response = await fetch(url, {
      method: 'POST',
      // A redirect target must never receive the credential: the bearer is for this origin only.
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', [credential.header]: credential.value },
      body: JSON.stringify({ organizationId }),
      signal: AbortSignal.timeout(3_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Balance alert endpoint rejected the request');
  } catch {
    console.error(
      JSON.stringify({ event: 'organization_compute_balance_alert_failed', organizationId })
    );
  }
}
