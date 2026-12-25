import type {
  BrokerProofOptions,
  MintBinding,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import {
  GIT_TOKEN_RPC_METHODS,
  GIT_TOKEN_RPC_SCOPES,
  type GitTokenRpcMethod,
  type GitTokenRpcRoute,
} from '@kilocode/sts-contracts';
import { readStsToken } from './sts-sender.js';

/** The bindings a `GIT_TOKEN_SERVICE` sender reads to mint its trailing RPC `auth` token. */
export type GitTokenRpcAuthEnv = { STS?: unknown; STS_BROKER_CALLER_HMAC_KEY?: string };

export type { GitTokenRpcMethod, GitTokenRpcRoute };

function routeFor(target: GitTokenRpcRoute | GitTokenRpcMethod): GitTokenRpcRoute {
  return Object.hasOwn(GIT_TOKEN_RPC_SCOPES, target)
    ? (target as GitTokenRpcRoute)
    : GIT_TOKEN_RPC_METHODS[target as GitTokenRpcMethod].route;
}

function canMint(binding: unknown): binding is MintBinding {
  return (
    typeof binding === 'object' &&
    binding !== null &&
    'mintTokens' in binding &&
    typeof binding.mintTokens === 'function'
  );
}

type GitTokenRpcCredentialFailure =
  | 'broker_proof_error'
  | 'sts_binding_missing'
  | 'token_denied'
  | 'token_unavailable';

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return SAFE_ERROR_NAME.test(error.name) ? error.name : 'Error';
}

function sanitizedReadErrorName(name: string): string {
  return SAFE_ERROR_NAME.test(name) ? name : 'Error';
}

function warnUnavailable(
  route: GitTokenRpcRoute,
  reason: GitTokenRpcCredentialFailure,
  detail: Record<string, string | number> = {}
): void {
  const target = GIT_TOKEN_RPC_SCOPES[route];
  // One line per failed credential, so a mint-failure monitor can count them by route and scope.
  // The token, the broker key and the error message never appear, and error names are bounded.
  console.warn(
    JSON.stringify({
      event: 'git_token_rpc_credential_unavailable',
      route,
      audience: target.audience,
      scope: target.scope,
      reason,
      ...detail,
    })
  );
}

/**
 * The STS token for one `GIT_TOKEN_SERVICE` RPC route or method, or `undefined` when this
 * deployment cannot mint (no `STS` binding or no broker key, as in unit tests and local
 * development) or the mint fails. `brokerProof` stays lazy so it is resolved inside the fail-open
 * boundary: a malformed broker key throws from the proof settings and the call goes out without a
 * token. The receiver decides whether an absent token is admitted, so a sender never fails here.
 */
export async function gitTokenRpcAuth(
  env: GitTokenRpcAuthEnv,
  target: GitTokenRpcRoute | GitTokenRpcMethod,
  ctx: ServiceTokensExecutionContext | undefined,
  brokerProof: () => BrokerProofOptions
): Promise<string | undefined> {
  if (!canMint(env.STS) || !env.STS_BROKER_CALLER_HMAC_KEY) return undefined;
  const route = routeFor(target);
  let proof: BrokerProofOptions;
  try {
    proof = brokerProof();
  } catch (error) {
    warnUnavailable(route, 'broker_proof_error', {
      error_name: sanitizedErrorName(error),
    });
    return undefined;
  }
  try {
    const read = await readStsToken(env.STS, GIT_TOKEN_RPC_SCOPES[route], ctx, {
      brokerProof: proof,
    });
    if (read.kind === 'token') return read.token;
    switch (read.reason) {
      case 'sts_binding_missing':
        warnUnavailable(route, 'sts_binding_missing');
        break;
      case 'token_denied':
        warnUnavailable(route, 'token_denied', {
          denied_reason: read.deniedReason ?? 'unknown',
        });
        break;
      case 'token_unavailable':
        warnUnavailable(
          route,
          'token_unavailable',
          read.errorName === undefined
            ? { retry_after_seconds: read.retryAfterSeconds ?? 0 }
            : { error_name: sanitizedReadErrorName(read.errorName) }
        );
        break;
    }
    return undefined;
  } catch (error) {
    warnUnavailable(route, 'token_unavailable', {
      error_name: sanitizedErrorName(error),
    });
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

/**
 * Binds an environment's broker proof into a `gitTokenRpcAuth` adapter. The proof is resolved
 * lazily inside the fail-open boundary, so a malformed broker key never throws.
 */
export function createGitTokenRpcAuth<TEnv extends GitTokenRpcAuthEnv>(
  brokerProof: (env: TEnv) => BrokerProofOptions
): (
  env: TEnv,
  target: GitTokenRpcRoute | GitTokenRpcMethod,
  ctx?: ServiceTokensExecutionContext
) => Promise<string | undefined> {
  return (env, target, ctx) => gitTokenRpcAuth(env, target, ctx, () => brokerProof(env));
}

/**
 * Binds an environment's broker proof into a `gitTokenReadAuth` adapter. The proof is resolved
 * lazily inside the fail-open boundary, so a malformed broker key never throws.
 */
export function createGitTokenReadAuth<TEnv extends GitTokenRpcAuthEnv>(
  brokerProof: (env: TEnv) => BrokerProofOptions
): (env: TEnv, ctx?: ServiceTokensExecutionContext) => Promise<string | undefined> {
  return (env, ctx) => gitTokenReadAuth(env, ctx, () => brokerProof(env));
}
