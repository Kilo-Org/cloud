import {
  type FetchStreamTicketOptions,
  requestCloudAgentStreamTicket,
} from '@kilocode/cloud-agent-sdk';

import { kiloApiAccessToken } from '@/lib/auth/uts-api';
import { CLOUD_AGENT_SESSIONS_READ_SCOPE } from '@/lib/auth/uts-config';
import { API_BASE_URL } from '@/lib/config';

export { StreamTicketHttpError, StreamTicketResponseSchema } from '@kilocode/cloud-agent-sdk';
export type { FetchStreamTicketOptions };

/**
 * POST the cloud-agent stream ticket. The route, headers, body, response
 * contract, and HTTP-status error come from the shared SDK; mobile adds its
 * UTS bearer header.
 */
export async function fetchCloudAgentStreamTicket(
  sessionId: string,
  organizationId?: string,
  options?: FetchStreamTicketOptions
): Promise<{ ticket: string; expiresAt: number }> {
  // The route needs a session; a grant that cannot mint one leaves the header off, so the route
  // answers its own 401 and the caller classifies a status instead of an unmapped throw.
  let token: string | null = null;
  try {
    token = await kiloApiAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE);
  } catch {
    token = null;
  }
  return requestCloudAgentStreamTicket(sessionId, {
    baseUrl: API_BASE_URL,
    organizationId,
    token,
    signal: options?.signal,
    timeoutMs: options?.timeoutMs,
  });
}
