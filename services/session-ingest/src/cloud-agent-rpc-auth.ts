import { STS_SESSION_INGEST_RPC_CLOUD_AGENT } from '@kilocode/sts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { createInternalRpcReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { CLOUD_AGENT_NEXT_WORKLOAD, SESSION_INGEST_RECEIVER } from './internal-service-config';

/**
 * The one receiver of cloud-agent-next's `session-ingest:rpc.cloud-agent` token, shared by the
 * `SessionIngestRPC` entrypoint and the internal HTTP routes cloud-agent-next calls over the same
 * binding. Module scope keeps one STS verifier per isolate.
 */
export const cloudAgentRpcReceiver = createInternalRpcReceiver({
  receiver: SESSION_INGEST_RECEIVER,
  audience: STS_SESSION_INGEST_RPC_CLOUD_AGENT.audience,
});

export const cloudAgentRpcRoute = {
  scope: STS_SESSION_INGEST_RPC_CLOUD_AGENT.scope,
  workloads: [CLOUD_AGENT_NEXT_WORKLOAD],
};

/** The header an internal HTTP route reads the STS service token from. */
export const SERVICE_AUTHORIZATION_HEADER = INTERNAL_SERVICE_AUTHORIZATION_HEADER;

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
