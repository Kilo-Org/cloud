// Test-only: calls GitTokenRPCEntrypoint the way production cloud-agent-next does, with a real STS
// service token on every RPC method, so non-auth tests still pass the enforced admission.
import {
  GIT_TOKEN_RPC_METHODS,
  GIT_TOKEN_RPC_SCOPES,
  STS_ISSUERS,
  type GitTokenRpcMethod,
} from '@kilocode/sts-contracts';
import {
  testSigner,
  withRpcServiceTokens,
  type RpcTokenRoute,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import type { GitTokenRPCEntrypoint } from './index.js';

/** Binding props of the production caller. */
export const RPC_TEST_PROPS = { caller: 'cloud-agent-next' } as const;
/** The STS environment the test tokens are issued for. */
export const RPC_TEST_STS_ENV = { STS_ENVIRONMENT: 'production' } as const;

let signer: Promise<TestSigner> | undefined;

function route(method: string): RpcTokenRoute | undefined {
  if (!Object.hasOwn(GIT_TOKEN_RPC_METHODS, method)) return undefined;
  const entry = GIT_TOKEN_RPC_METHODS[method as GitTokenRpcMethod];
  const permission = GIT_TOKEN_RPC_SCOPES[entry.route];
  return {
    audience: permission.audience,
    scope: permission.scope,
    authIndex: entry.authIndex,
  };
}

/**
 * `service` with a fresh `cloud-agent-next` token on every RPC call. Construct it with
 * `RPC_TEST_PROPS` and `RPC_TEST_STS_ENV`.
 */
export function withCloudAgentRpcTokens(service: GitTokenRPCEntrypoint): GitTokenRPCEntrypoint {
  return withRpcServiceTokens(service, {
    signer: () => (signer ??= testSigner('git-token-rpc-fixture')),
    issuer: STS_ISSUERS.production,
    workload: RPC_TEST_PROPS.caller,
    route,
  });
}
