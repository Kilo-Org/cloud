import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_WEB_COMPUTE_BALANCE_ALERT,
  webInternalAuthMode,
  webInternalCredential,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import { readContainerUsageMeterSecret } from './secrets';
import { secretsComparison, type SecretsCompareEnv } from './secrets-compare';

export async function notifyOrganizationBalanceAlert(
  env: Pick<Cloudflare.Env, 'KILOCODE_BACKEND_BASE_URL'> & SecretsCompareEnv & WebInternalAuthEnv,
  organizationId: string,
  ctx?: SecretsExecutionContext
): Promise<void> {
  try {
    const credential = await webInternalCredential(env, STS_WEB_COMPUTE_BALANCE_ALERT, {
      header: 'X-Internal-Secret',
      secret: () => readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET', ctx),
    });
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
    // Web accepted the legacy header, which carries the secret exactly as the serving source gave
    // it; the comparison reuses that value and runs in the background.
    if (webInternalAuthMode(env.WEB_INTERNAL_AUTH) === 'legacy') {
      secretsComparison.accepted(env, ctx, credential.value);
    }
  } catch {
    console.error(
      JSON.stringify({ event: 'organization_compute_balance_alert_failed', organizationId })
    );
  }
}
