// Test-only: calls SessionIngestRPC the way production cloud-agent-next does, with a real STS
// service token on every RPC method, so non-auth tests still pass the enforced admission.
import { STS_ISSUERS, STS_SESSION_INGEST_RPC_CLOUD_AGENT } from '@kilocode/sts-contracts';
import {
  testSigner,
  withRpcServiceTokens,
  type RpcTokenRoute,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { SessionIngestRPC } from './session-ingest-rpc';
import { CLOUD_AGENT_NEXT_WORKLOAD } from './internal-service-config';

const CALLER = CLOUD_AGENT_NEXT_WORKLOAD;

/** Tenant methods take `organizationId` before `params`; the rest take `params` then `auth`. */
const AUTH_INDEX: Readonly<Record<string, number>> = {
  resolveTenantCloudAgentRootSession: 2,
  listTenantCloudAgentRootSessions: 2,
  listTenantCloudAgentWorkspaces: 2,
  getTenantCloudAgentWorkspace: 2,
};

let signer: Promise<TestSigner> | undefined;

/**
 * The one test signer of this module graph. The receiver keeps the production key set it first
 * loaded, so tests in the same file that sign their own tokens must use this key too.
 */
export function rpcTestSigner(): Promise<TestSigner> {
  return (signer ??= testSigner('session-ingest-rpc-fixture'));
}

function route(method: string): RpcTokenRoute | undefined {
  if (method === 'constructor' || !Object.hasOwn(SessionIngestRPC.prototype, method)) {
    return undefined;
  }
  return {
    audience: STS_SESSION_INGEST_RPC_CLOUD_AGENT.audience,
    scope: STS_SESSION_INGEST_RPC_CLOUD_AGENT.scope,
    authIndex: AUTH_INDEX[method] ?? 1,
  };
}

/**
 * The entrypoint as production cloud-agent-next calls it: `env` in the production STS environment
 * and a fresh `cloud-agent-next` token on every RPC call. `ctx` carries the caller's binding props.
 */
export function cloudAgentRpc(
  ctx: ExecutionContext,
  env: ConstructorParameters<typeof SessionIngestRPC>[1]
): SessionIngestRPC {
  const mutable = env as { STS_ENVIRONMENT?: string };
  mutable.STS_ENVIRONMENT ??= 'production';
  return withRpcServiceTokens(new SessionIngestRPC(ctx, env), {
    signer: rpcTestSigner,
    issuer: STS_ISSUERS.production,
    workload: CALLER,
    route,
  });
}
