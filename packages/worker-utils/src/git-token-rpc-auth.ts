import type {
  BrokerProofOptions,
  MintBinding,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import {
  STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
  STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
} from '@kilocode/sts-contracts';
import { readStsToken } from './sts-sender.js';

/** The bindings a `GIT_TOKEN_SERVICE` sender reads to mint its trailing RPC `auth` token. */
export type GitTokenRpcAuthEnv = { STS?: unknown; STS_BROKER_CALLER_HMAC_KEY?: string };

/**
 * `tokens.read` admits the plain token reads (`getTokenForRepo`, `getTokenForRepositoryId`,
 * `getToken`, `getRepositoryToken`, `getTokenForIntegration`); `cloud-agent` admits every other
 * Cloud Agent GitHub, GitLab and Bitbucket RPC.
 */
export type GitTokenRpcRoute = 'tokens.read' | 'cloud-agent';

const SCOPES = {
  'tokens.read': STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
  'cloud-agent': STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
} as const;

function canMint(binding: unknown): binding is MintBinding {
  return (
    typeof binding === 'object' &&
    binding !== null &&
    'mintTokens' in binding &&
    typeof binding.mintTokens === 'function'
  );
}

/**
 * The STS token for one `GIT_TOKEN_SERVICE` RPC route, or `undefined` when this deployment cannot
 * mint (no `STS` binding or no broker key, as in unit tests and local development) or the mint
 * fails. `brokerProof` stays lazy so it is resolved inside the fail-open boundary: a malformed
 * broker key throws from the proof settings and the call goes out without a token. The receiver
 * decides whether an absent token is admitted, so a sender never fails here.
 */
export async function gitTokenRpcAuth(
  env: GitTokenRpcAuthEnv,
  route: GitTokenRpcRoute,
  ctx: ServiceTokensExecutionContext | undefined,
  brokerProof: () => BrokerProofOptions
): Promise<string | undefined> {
  if (!canMint(env.STS) || !env.STS_BROKER_CALLER_HMAC_KEY) return undefined;
  try {
    const read = await readStsToken(env.STS, SCOPES[route], ctx, {
      brokerProof: brokerProof(),
    });
    return read.kind === 'token' ? read.token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `git-token-service:rpc.tokens.read` STS token every `GIT_TOKEN_SERVICE` read takes as its
 * trailing `auth` argument, or `undefined` when this deployment cannot mint or the mint fails.
 */
export function gitTokenReadAuth(
  env: GitTokenRpcAuthEnv,
  ctx: ServiceTokensExecutionContext | undefined,
  brokerProof: () => BrokerProofOptions
): Promise<string | undefined> {
  return gitTokenRpcAuth(env, 'tokens.read', ctx, brokerProof);
}
