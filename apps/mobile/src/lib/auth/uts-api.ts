import {
  cloudAgentEntryTicketResource,
  cloudAgentEntryTicketScopeAndAudience,
  type CloudAgentEntryTicketTarget,
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  KILO_MCP_AUDIENCE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  LATENCY_INGEST_AUDIENCE,
  resourceOriginOf,
} from '@kilocode/uts-contracts';

import { currentAuthEpoch } from './auth-epoch';
import { GATEWAY_SCOPE, LATENCY_INGEST_SCOPE, mobileUtsConfig } from './uts-config';
import { MobileUtsError } from './uts-error';
import { mobileAccessToken, type MobileAccessTokenOptions, mobileUtsTicket } from './uts-session';

/** The origin the selected environment registers for `audience`, or null when it names none. */
function originOf(audience: string): string {
  const origin = resourceOriginOf(mobileUtsConfig().environment, audience);
  if (origin === null) {
    throw new MobileUtsError('resource_not_available');
  }
  return origin;
}

/** The app origin the environment registers for the Kilo API (development may be reached on the LAN). */
export function kiloApiOrigin(): string {
  return originOf(KILO_API_AUDIENCE);
}

/**
 * A token for one `kilo-api` scope, addressed to the app origin the environment registers for the
 * API. Every REST route the app calls on that origin takes the same bearer family the tRPC link
 * uses, so a request and its scope stay together.
 */
export function kiloApiAccessToken(
  scope: string,
  epoch = currentAuthEpoch(),
  options?: MobileAccessTokenOptions
): Promise<string> {
  return options === undefined
    ? mobileAccessToken(scope, originOf(KILO_API_AUDIENCE), epoch)
    : mobileAccessToken(scope, originOf(KILO_API_AUDIENCE), epoch, options);
}

/** The Kilo tools server's resource identifier in the selected environment. */
function kiloMcpOrigin(): string {
  return originOf(KILO_MCP_AUDIENCE);
}

/**
 * A token for the Kilo tools server's catalog, addressed to its own resource. The app's first-party
 * grant holds the invoke scope: the read-only scope would let it discover tools but refuse every
 * call.
 */
export function kiloMcpAccessToken(epoch = currentAuthEpoch()): Promise<string> {
  return mobileAccessToken(KILO_MCP_CATALOG_INVOKE_SCOPE, kiloMcpOrigin(), epoch);
}

/**
 * A token for the client latency telemetry write, addressed to the ingest Worker's resource. The
 * Worker verifies this scope, so a Kilo API identity token would be refused.
 */
export function latencyIngestAccessToken(epoch = currentAuthEpoch()): Promise<string> {
  return mobileAccessToken(LATENCY_INGEST_SCOPE, originOf(LATENCY_INGEST_AUDIENCE), epoch);
}

/**
 * A one-time Cloud Agent entry ticket for exactly `target`, minted at UTS from the app's grant:
 * the Worker redeems it for that one session stream or PTY. `organizationId` names the
 * organization that owns the session; absent for a personal session.
 */
export function cloudAgentEntryTicket(
  target: CloudAgentEntryTicketTarget,
  organizationId?: string,
  epoch = currentAuthEpoch()
): Promise<{ ticket: string; expiresAt: number }> {
  return mobileUtsTicket({
    purpose: target.purpose,
    audience: cloudAgentEntryTicketScopeAndAudience(target.purpose).audience,
    resourceId: cloudAgentEntryTicketResource(target),
    organizationId,
    epoch,
  });
}

/** The AI gateway origin the selected environment registers. */
export function gatewayOrigin(): string {
  return originOf(KILO_GATEWAY_AUDIENCE);
}

/**
 * A token for the AI gateway's inference scope. The gateway serves its own origin and metadata;
 * a call routed through the web app's rewrite must instead name the same gateway resource.
 */
export function gatewayAccessToken(epoch = currentAuthEpoch()): Promise<string> {
  return mobileAccessToken(GATEWAY_SCOPE, gatewayOrigin(), epoch);
}
