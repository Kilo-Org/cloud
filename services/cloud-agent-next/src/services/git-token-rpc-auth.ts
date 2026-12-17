import type { MintBinding, ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import {
  STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
  STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
} from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { stsBrokerProof, type StsBrokerEnv } from '../secrets.js';

/**
 * The bindings a `GIT_TOKEN_SERVICE` sender reads to mint its trailing RPC `auth` token. `STS` is
 * `unknown` because the generated `Cloudflare.Env` types it as an untyped `Service`.
 */
export type GitTokenRpcAuthEnv = StsBrokerEnv & { STS?: unknown };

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
 * fails. The receiver decides whether an absent token is admitted, so a sender never fails here.
 */
export async function gitTokenRpcAuth(
  env: GitTokenRpcAuthEnv,
  route: GitTokenRpcRoute,
  ctx?: ServiceTokensExecutionContext
): Promise<string | undefined> {
  if (!canMint(env.STS) || !env.STS_BROKER_CALLER_HMAC_KEY) return undefined;
  try {
    const read = await readStsToken(env.STS, SCOPES[route], ctx, {
      brokerProof: stsBrokerProof(env),
    });
    return read.kind === 'token' ? read.token : undefined;
  } catch {
    // A malformed broker key throws from the proof settings; the call goes out without a token.
    return undefined;
  }
}
