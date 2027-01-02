import { type ConnectionConfig } from '@kilocode/cloud-agent-sdk';

import { CLOUD_AGENT_WS_URL, WEB_BASE_URL } from '@/lib/config';
import { createNativeUserWebConnectionLifecycleHooks } from '@/lib/user-web-connection-lifecycle';

export type CloudAgentStreamConfigInput = Omit<
  ConnectionConfig,
  'websocketUrl' | 'websocketHeaders' | 'lifecycleHooks'
>;

/**
 * Build the raw cloud-agent `/stream` connection config. The URL carries the
 * session id and no ticket param; `createConnection` appends the ticket. The
 * Origin header and native lifecycle hooks are owned here so every raw stream
 * client sends the same origin and recovers on AppState/NetInfo transitions.
 */
export function buildCloudAgentStreamConfig(
  cloudAgentSessionId: string,
  config: CloudAgentStreamConfigInput
): ConnectionConfig {
  const url = new URL('/stream', CLOUD_AGENT_WS_URL);
  url.searchParams.set('cloudAgentSessionId', cloudAgentSessionId);
  return {
    ...config,
    websocketUrl: url.toString(),
    websocketHeaders: { Origin: WEB_BASE_URL },
    lifecycleHooks: createNativeUserWebConnectionLifecycleHooks(),
  };
}
