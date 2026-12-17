import {
  brokerProofFromEnv,
  workerServiceTokensFor,
  type BrokerProofEnv,
  type BrokerProofOptions,
  type MintBinding,
  type ServiceTokenRequest,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import { STS_UTS_FEED_REVOCATION_READ } from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';

export type FeedAuth = (signal: AbortSignal) => Promise<string | undefined>;

const callbacks = new WeakMap<object, Map<string, FeedAuth>>();

export function createStsFeedAuth(
  sts: MintBinding | undefined,
  brokerProof: BrokerProofOptions | (() => BrokerProofOptions) | undefined,
  environment: UtsEnvironment,
  scope: ServiceTokenRequest = STS_UTS_FEED_REVOCATION_READ
): FeedAuth | undefined {
  if (sts === undefined || environment !== 'production') return undefined;
  const key = `${scope.audience}:${scope.scope}`;
  let byScope = callbacks.get(sts);
  if (byScope === undefined) {
    byScope = new Map();
    callbacks.set(sts, byScope);
  }
  let auth = byScope.get(key);
  if (auth === undefined) {
    let tokens: ServiceTokens | undefined;
    auth = async signal => {
      signal.throwIfAborted();
      if (tokens === undefined) {
        const proof = typeof brokerProof === 'function' ? brokerProof() : brokerProof;
        if (proof === undefined) throw new Error('STS feed broker proof is not configured');
        tokens = workerServiceTokensFor(sts, { brokerProof: proof });
      }
      return tokens.get(scope, undefined, { signal });
    };
    byScope.set(key, auth);
  }
  return auth;
}

export type StsFeedEnv = BrokerProofEnv & { STS?: object };

function canMint(sts: object | undefined): sts is MintBinding {
  // Bundle-only test bindings do not expose the mint RPC. A deployed broker exposes both RPCs.
  return sts !== undefined && typeof Reflect.get(sts, 'mintTokens') === 'function';
}

export function stsFeedAuthFromEnv(
  env: StsFeedEnv,
  environment: string | null | undefined,
  workload: string,
  scope: ServiceTokenRequest = STS_UTS_FEED_REVOCATION_READ
): FeedAuth | undefined {
  const sts = env.STS;
  if (environment !== 'production' || sts === undefined) return undefined;
  const cached = callbacks.get(sts)?.get(`${scope.audience}:${scope.scope}`);
  if (cached !== undefined) return cached;
  if (!canMint(sts)) return undefined;
  return createStsFeedAuth(
    sts,
    () => brokerProofFromEnv(env, workload, environment),
    environment,
    scope
  );
}
