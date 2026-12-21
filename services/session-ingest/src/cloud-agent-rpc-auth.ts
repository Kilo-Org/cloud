import { STS_SESSION_INGEST_RPC_CLOUD_AGENT } from '@kilocode/sts-contracts';
import { createInternalRpcReceiver } from '@kilocode/worker-utils/internal-service-receiver';

/**
 * The one receiver of cloud-agent-next's `session-ingest:rpc.cloud-agent` token, shared by the
 * `SessionIngestRPC` entrypoint and the internal HTTP routes cloud-agent-next calls over the same
 * binding. Module scope keeps one STS verifier per isolate.
 */
export const cloudAgentRpcReceiver = createInternalRpcReceiver({
  receiver: 'session-ingest',
  audience: STS_SESSION_INGEST_RPC_CLOUD_AGENT.audience,
});

export const cloudAgentRpcRoute = {
  scope: STS_SESSION_INGEST_RPC_CLOUD_AGENT.scope,
  workloads: ['cloud-agent-next'],
};

/** The header an internal HTTP route reads the STS service token from. */
export const SERVICE_AUTHORIZATION_HEADER = 'X-Kilo-Service-Authorization';

/**
 * The token of a `Bearer <token>` service-authorization header; `undefined` when the header is
 * absent (a legacy tokenless caller) and the raw value when it is not a bearer, so the receiver
 * refuses it as malformed instead of treating it as tokenless.
 */
export function serviceAuthorizationToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer (\S+)$/.exec(header);
  return match ? match[1] : header;
}
