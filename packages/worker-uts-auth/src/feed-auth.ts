import { AsyncLocalStorage } from 'node:async_hooks';
import {
  brokerProofFromEnv,
  workerServiceTokensFor,
  type BrokerProofEnv,
  type BrokerProofOptions,
  type MintBinding,
  type ServiceTokenRequest,
  type ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import { STS_UTS_FEED_REVOCATION_READ } from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';

export type FeedAuth = (signal: AbortSignal) => Promise<string | undefined>;

const callbacks = new WeakMap<object, Map<string, FeedAuth>>();
const waitUntilStorage = new AsyncLocalStorage<(work: Promise<unknown>) => void>();

/**
 * Binds the owning request's `waitUntil` via `AsyncLocalStorage` while `run` executes so
 * background STS feed-token renewals attach strictly to the request that started them without
 * cross-request races or blocking feed reads that hold a usable token.
 */
export function runWithFeedAuthWaitUntil<T>(
  auth: FeedAuth | undefined,
  waitUntil: (work: Promise<unknown>) => void,
  run: () => Promise<T>
): Promise<T> {
  if (auth === undefined) return run();
  return waitUntilStorage.run(waitUntil, run);
}

function liveWaitUntilFor(
  fallback?: ServiceTokensExecutionContext
): ServiceTokensExecutionContext | undefined {
  const waitUntil = waitUntilStorage.getStore();
  return waitUntil === undefined ? fallback : { waitUntil };
}

export function createStsFeedAuth(
  sts: MintBinding | undefined,
  brokerProof: BrokerProofOptions | undefined,
  environment: UtsEnvironment,
  scope: ServiceTokenRequest = STS_UTS_FEED_REVOCATION_READ,
  ctx?: ServiceTokensExecutionContext
): FeedAuth | undefined {
  if (sts === undefined || environment !== 'production' || brokerProof === undefined) {
    return undefined;
  }
  // Construct eagerly so `workerServiceTokensFor` validates the proof and catches mismatched
  // workloads/keys on the same binding immediately instead of reusing an earlier closure.
  const tokens = workerServiceTokensFor(sts, { brokerProof });
  const key = `${brokerProof.caller}|${scope.audience}:${scope.scope}`;
  let byScope = callbacks.get(sts);
  if (byScope === undefined) {
    byScope = new Map();
    callbacks.set(sts, byScope);
  }
  let auth = byScope.get(key);
  if (auth === undefined) {
    const created: FeedAuth = async signal => {
      signal.throwIfAborted();
      return tokens.get(scope, liveWaitUntilFor(ctx), { signal });
    };
    byScope.set(key, created);
    auth = created;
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
  scope: ServiceTokenRequest = STS_UTS_FEED_REVOCATION_READ,
  ctx?: ServiceTokensExecutionContext
): FeedAuth | undefined {
  const sts = env.STS;
  if (environment !== 'production' || sts === undefined || !canMint(sts)) return undefined;
  // Production workloads hold `STS_BROKER_CALLER_HMAC_KEY`; bundle-only workerd test stubs (which
  // expose callable RPC proxies even for absent methods like `mintTokens`) omit it. A malformed
  // key throws here immediately.
  if (env.STS_BROKER_CALLER_HMAC_KEY === undefined) {
    return undefined;
  }
  const brokerProof = brokerProofFromEnv(env, workload, environment);
  if (brokerProof === undefined) return undefined;
  return createStsFeedAuth(sts, brokerProof, environment, scope, ctx);
}
