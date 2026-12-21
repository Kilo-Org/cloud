import 'server-only';
import { z } from 'zod';
import type { ContainerUsageBillingMode } from '@kilocode/db/schema';
import type { CloudflareContainersInstance } from '@kilocode/worker-utils/sandbox-allocation';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ } from '@kilocode/sts-contracts';
import { readCloudAgentBillingJson } from '@/lib/cloud-agent-next/sender-auth';

/** Whether a user's personal Cloud Agent sandboxes of this size are charged or only metered. */
export async function readPersonalContainersBillingMode(
  userId: string,
  instance: CloudflareContainersInstance
): Promise<ContainerUsageBillingMode> {
  return (await readContainersBilling({ type: 'user', id: userId }, instance)).billingMode;
}

export async function readContainersBilling(
  owner: { type: 'user' | 'org'; id: string },
  instance: CloudflareContainersInstance
) {
  const baseUrl = getEnvVariable('CLOUD_AGENT_NEXT_API_URL');
  if (!baseUrl) throw new Error('Cloud Agent billing status is unavailable');
  const data = await readCloudAgentBillingJson(
    baseUrl,
    `/internal/containers/billing/${owner.type}/${encodeURIComponent(owner.id)}/${instance}`,
    STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ
  );
  return z
    .object({
      billingMode: z.enum(['shadow', 'paid']),
      policy: z.enum(['charged', 'exempt', 'shadow']).optional(),
      admitted: z.boolean().optional(),
    })
    .parse(data);
}
