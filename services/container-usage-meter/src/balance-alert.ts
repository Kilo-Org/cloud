import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_WEB_COMPUTE_BALANCE_ALERT,
  productionWebInternalAuth,
  webInternalCredential,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import { readContainerUsageMeterSecret, type ContainerUsageMeterSecretsEnv } from './secrets';

export async function notifyOrganizationBalanceAlert(
  env: Pick<Cloudflare.Env, 'KILOCODE_BACKEND_BASE_URL'> &
    ContainerUsageMeterSecretsEnv &
    WebInternalAuthEnv,
  organizationId: string,
  ctx?: SecretsExecutionContext
): Promise<void> {
  try {
    // Production pins `sts`; elsewhere `WEB_INTERNAL_AUTH` selects the internal secret or a
    // `web:compute-balance-alert.send` STS token.
    const credential = await webInternalCredential(
      productionWebInternalAuth(env, env.WORKER_ENV === 'production'),
      STS_WEB_COMPUTE_BALANCE_ALERT,
      {
        header: 'X-Internal-Secret',
        secret: () => readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET', ctx),
      }
    );
    if (credential.kind === 'unavailable') {
      throw new Error('Internal service authentication is unavailable');
    }
    const response = await fetch(
      new URL('/api/internal/organizations/compute-balance-alert', env.KILOCODE_BACKEND_BASE_URL),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [credential.header]: credential.value },
        body: JSON.stringify({ organizationId }),
        signal: AbortSignal.timeout(3_000),
      }
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error('Balance alert endpoint rejected the request');
  } catch {
    console.error(
      JSON.stringify({ event: 'organization_compute_balance_alert_failed', organizationId })
    );
  }
}
