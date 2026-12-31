import { type ConnectionConfig } from '@kilocode/cloud-agent-sdk';

import { CLOUD_AGENT_WS_URL, WEB_BASE_URL } from '@/lib/config';
import { createNativeUserWebConnectionLifecycleHooks } from '@/lib/user-web-connection-lifecycle';

/**
 * Build the shared raw cloud-agent stream connection config. `createConnection`
 * appends `ticket`; each connection gets its own native lifecycle hooks.
 */
export function buildCloudAgentStreamConnectionConfig(
  cloudAgentSessionId: string
): Pick<ConnectionConfig, 'websocketUrl' | 'websocketHeaders' | 'lifecycleHooks'> {
  const url = new URL('/stream', CLOUD_AGENT_WS_URL);
  url.searchParams.set('cloudAgentSessionId', cloudAgentSessionId);
  return {
    websocketUrl: url.toString(),
    websocketHeaders: { Origin: WEB_BASE_URL },
    lifecycleHooks: createNativeUserWebConnectionLifecycleHooks(),
  };
}
