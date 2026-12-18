// Test-only: calls GitTokenRPCEntrypoint the way production cloud-agent-next does, with a real STS
// service token on every RPC method, so non-auth tests still pass the enforced admission.
import {
  STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
  STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
  STS_ISSUERS,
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

const READ = STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ;
const CLOUD_AGENT = STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT;
const PERMISSION_BY_METHOD: Readonly<Record<string, { audience: string; scope: string }>> = {
  getTokenForRepo: READ,
  getTokenForRepositoryId: READ,
  getToken: READ,
  getRepositoryToken: READ,
  getTokenForIntegration: READ,
  authorizeCloudAgentGitHubRepo: CLOUD_AGENT,
  listHostedWorkspaceGitHubRepositories: CLOUD_AGENT,
  resolveHostedWorkspaceGitHubRepositories: CLOUD_AGENT,
  getCloudAgentAuthForRepo: CLOUD_AGENT,
  issueGitHubSessionCapability: CLOUD_AGENT,
  redeemGitHubSessionCapability: CLOUD_AGENT,
  getGitLabToken: CLOUD_AGENT,
  getBitbucketToken: CLOUD_AGENT,
  issueBitbucketSessionCapability: CLOUD_AGENT,
  redeemBitbucketSessionCapability: CLOUD_AGENT,
  issueGitLabSessionCapability: CLOUD_AGENT,
  redeemGitLabSessionCapability: CLOUD_AGENT,
};
/** `getToken` and `getRepositoryToken` take four arguments before `auth`; the rest take one. */
const AUTH_INDEX: Readonly<Record<string, number>> = { getToken: 4, getRepositoryToken: 4 };

let signer: Promise<TestSigner> | undefined;

function route(method: string): RpcTokenRoute | undefined {
  if (!Object.hasOwn(PERMISSION_BY_METHOD, method)) return undefined;
  const permission = PERMISSION_BY_METHOD[method];
  return {
    audience: permission.audience,
    scope: permission.scope,
    authIndex: AUTH_INDEX[method] ?? 1,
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
