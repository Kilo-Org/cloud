import { type StsBrokerEnv } from './secrets';
import {
  AUTO_ROUTING_DENIED_MODELS_PATH,
  AutoRoutingDeniedModelsResponseSchema,
  type AutoRoutingDeniedModelsRequest,
  type AutoRoutingDeniedModelsResponse,
} from '@kilocode/auto-routing-contracts';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import { STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ } from '@kilocode/sts-contracts';
import { KILO_GATEWAY_AUDIENCE, resourceOriginOf } from '@kilocode/uts-contracts';
import { formatError } from '@kilocode/worker-utils';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { internalAuthorization } from './internal-authorization';
import { currentTraceContext, withTraceHeaders } from './trace';

const POLICY_CACHE_TTL_MS = 60_000;
const POLICY_CACHE_LIMIT = 2_000;
const IN_FLIGHT_POLICY_LIMIT = 256;
// The per-attempt fetch and token deadlines add up to under 5 s across both attempts.
const IN_FLIGHT_POLICY_DEADLINE_MS = 6_000;
const IN_FLIGHT_POLICY_POLL_MS = 10;
// Two gateway attempts stay inside the CLI's decide budget.
const DENIED_MODELS_ATTEMPT_TIMEOUT_MS = 1_500;
const DENIED_MODELS_TOKEN_WAIT_MS = 750;
const DENIED_MODELS_ATTEMPTS = 2;
const DENIED_MODELS_STS_ORIGIN = resourceOriginOf('production', KILO_GATEWAY_AUDIENCE);

type GatewayPolicyEnv = Pick<Env, 'KILO_AI_GATEWAY_BASE_URL'> &
  StsBrokerEnv & { STS?: MintBinding & BundleBinding };

type PolicyCacheEntry = {
  expiresAt: number;
  value: AutoRoutingDeniedModelsResponse;
  /** Start order of the lookup that produced this answer, so an older answer never replaces it. */
  sequence: number;
};

type LookupRecord = {
  key: string;
  /** Start order of this lookup, so an older answer never replaces a newer cached answer. */
  sequence: number;
  startedAt: number;
  generation: number;
};

type InFlightPolicy = LookupRecord & {
  deadline: number;
  state: 'pending' | 'resolved' | 'failed';
  result: AutoRoutingDeniedModelsResponse | null;
};

const deniedModelsCache = new Map<string, PolicyCacheEntry>();
const inFlightPolicies = new Map<string, InFlightPolicy>();

let lookupSequence = 0;
let cacheGeneration = 0;

export function clearOrganizationPolicyCache(): void {
  deniedModelsCache.clear();
  inFlightPolicies.clear();
  cacheGeneration += 1;
}

class DeniedModelsResponseError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`gateway denied-models responded ${status}`);
    this.name = 'DeniedModelsResponseError';
    this.status = status;
  }
}

async function fetchPolicy(
  env: GatewayPolicyEnv,
  request: AutoRoutingDeniedModelsRequest,
  ctx?: SecretsExecutionContext
): Promise<AutoRoutingDeniedModelsResponse> {
  const production = env.STS_ENVIRONMENT === 'production';
  const res = await fetch(new URL(AUTO_ROUTING_DENIED_MODELS_PATH, env.KILO_AI_GATEWAY_BASE_URL), {
    method: 'POST',
    headers: withTraceHeaders(
      {
        authorization: await internalAuthorization(
          env,
          production ? 'sts' : 'legacy',
          STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
          'auto_routing_denied_models_sender_unavailable',
          ctx,
          DENIED_MODELS_TOKEN_WAIT_MS
        ),
        'content-type': 'application/json',
      },
      currentTraceContext()
    ),
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(DENIED_MODELS_ATTEMPT_TIMEOUT_MS),
    redirect: production ? 'manual' : undefined,
  });
  if (!res.ok) throw new DeniedModelsResponseError(res.status);
  return AutoRoutingDeniedModelsResponseSchema.parse(await res.json());
}

// Network errors, timeouts, 429, and 5xx can clear on a second attempt. Any other status (a
// wrong secret, a contract mismatch, a route not deployed yet) fails the same way again.
function isTransientLookupFailure(error: unknown): boolean {
  return (
    !(error instanceof DeniedModelsResponseError) || error.status === 429 || error.status >= 500
  );
}

async function fetchPolicyWithRetry(
  env: GatewayPolicyEnv,
  request: AutoRoutingDeniedModelsRequest,
  ctx?: SecretsExecutionContext
): Promise<AutoRoutingDeniedModelsResponse | null> {
  for (let attempt = 1; attempt <= DENIED_MODELS_ATTEMPTS; attempt++) {
    try {
      return await fetchPolicy(env, request, ctx);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'auto_routing_denied_models_lookup_failed',
          attempt,
          ...formatError(error),
        })
      );
      if (!isTransientLookupFailure(error)) return null;
    }
  }
  return null;
}

function storeCompletedPolicy(lookup: LookupRecord, policy: AutoRoutingDeniedModelsResponse): void {
  // Invalidation means a lookup that was already running must not repopulate the cache.
  if (lookup.generation !== cacheGeneration) return;
  const existing = deniedModelsCache.get(lookup.key);
  // A lookup that started before the cached answer must not replace it, and the TTL runs from the
  // lookup's start, not from when the gateway happened to answer.
  if (existing !== undefined && existing.sequence > lookup.sequence) return;
  deniedModelsCache.delete(lookup.key);
  deniedModelsCache.set(lookup.key, {
    expiresAt: lookup.startedAt + POLICY_CACHE_TTL_MS,
    value: policy,
    sequence: lookup.sequence,
  });
  if (deniedModelsCache.size > POLICY_CACHE_LIMIT) {
    const oldest = deniedModelsCache.keys().next().value;
    if (oldest !== undefined) deniedModelsCache.delete(oldest);
  }
}

function removeInFlightPolicy(flight: InFlightPolicy): void {
  // Only remove the exact flight we hold; a replacement for the same key may have taken its place.
  if (inFlightPolicies.get(flight.key) === flight) inFlightPolicies.delete(flight.key);
}

function finishInFlightPolicy(
  flight: InFlightPolicy,
  policy: AutoRoutingDeniedModelsResponse | null
): void {
  if (flight.state !== 'pending') return;
  removeInFlightPolicy(flight);
  flight.state = policy === null ? 'failed' : 'resolved';
  flight.result = policy;
  if (policy !== null) storeCompletedPolicy(flight, policy);
}

function expireInFlightPolicy(flight: InFlightPolicy): void {
  if (flight.state !== 'pending') return;
  removeInFlightPolicy(flight);
  flight.state = 'failed';
  flight.result = null;
}

function pruneExpiredInFlightPolicies(now: number): void {
  for (const flight of inFlightPolicies.values()) {
    if (flight.state !== 'pending' || flight.deadline <= now) expireInFlightPolicy(flight);
  }
}

// Joiners read plain shared state on their own bounded timer instead of awaiting the originating
// request's promise, which can be dropped when that request ends.
async function waitForInFlightPolicy(
  flight: InFlightPolicy
): Promise<AutoRoutingDeniedModelsResponse | null> {
  while (flight.state === 'pending') {
    const remaining = flight.deadline - Date.now();
    if (remaining <= 0) {
      expireInFlightPolicy(flight);
      break;
    }
    await new Promise<void>(resolve => {
      setTimeout(resolve, Math.min(IN_FLIGHT_POLICY_POLL_MS, remaining));
    });
  }
  return flight.result;
}

function startInFlightPolicy(
  env: GatewayPolicyEnv,
  request: AutoRoutingDeniedModelsRequest,
  ctx: SecretsExecutionContext | undefined,
  lookup: LookupRecord
): Promise<AutoRoutingDeniedModelsResponse | null> {
  const flight: InFlightPolicy = {
    ...lookup,
    deadline: lookup.startedAt + IN_FLIGHT_POLICY_DEADLINE_MS,
    state: 'pending',
    result: null,
  };
  inFlightPolicies.set(lookup.key, flight);

  const settledLookup = fetchPolicyWithRetry(env, request, ctx).then(
    policy => {
      finishInFlightPolicy(flight, policy);
      return policy;
    },
    () => {
      finishInFlightPolicy(flight, null);
      return null;
    }
  );
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<AutoRoutingDeniedModelsResponse | null>(resolve => {
    deadlineTimer = setTimeout(() => {
      expireInFlightPolicy(flight);
      resolve(null);
    }, IN_FLIGHT_POLICY_DEADLINE_MS);
  });
  const result = Promise.race([settledLookup, deadline]).finally(() => {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  });
  // The detached work stays in the originating request context, bounded by the overall deadline.
  ctx?.waitUntil(result.then(() => undefined));
  return result;
}

async function runIndependentLookup(
  env: GatewayPolicyEnv,
  request: AutoRoutingDeniedModelsRequest,
  ctx: SecretsExecutionContext | undefined,
  lookup: LookupRecord
): Promise<AutoRoutingDeniedModelsResponse | null> {
  let timedOut = false;
  const settledLookup = fetchPolicyWithRetry(env, request, ctx).then(
    policy => {
      if (!timedOut && policy !== null) storeCompletedPolicy(lookup, policy);
      return policy;
    },
    () => null
  );
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<AutoRoutingDeniedModelsResponse | null>(resolve => {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, IN_FLIGHT_POLICY_DEADLINE_MS);
  });
  const result = Promise.race([settledLookup, deadline]).finally(() => {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  });
  ctx?.waitUntil(result.then(() => undefined));
  return result;
}

// The gateway evaluates the organization model policy for a member (ADR 0005). Null means the
// policy could not be read after a retry; the caller must not admit any gateway entry or classify
// the prompt then. Completed answers are cached; simultaneous misses with the same identity share
// one in-flight lookup, while failures are shared only with the joiners that were already waiting.
export async function organizationRoutingPolicy(
  env: GatewayPolicyEnv,
  request: AutoRoutingDeniedModelsRequest,
  ctx?: SecretsExecutionContext
): Promise<AutoRoutingDeniedModelsResponse | null> {
  if (
    env.STS_ENVIRONMENT === 'production' &&
    env.KILO_AI_GATEWAY_BASE_URL !== DENIED_MODELS_STS_ORIGIN
  ) {
    console.warn(
      JSON.stringify({
        event: 'auto_routing_denied_models_sender_unavailable',
        reason: 'untrusted_origin',
      })
    );
    return null;
  }
  const modelIds = [...new Set(request.modelIds)].sort();
  const normalizedRequest = { ...request, modelIds };
  const key = JSON.stringify([
    env.STS_ENVIRONMENT ?? null,
    env.KILO_AI_GATEWAY_BASE_URL,
    request.organizationId,
    request.userId,
    modelIds,
  ]);
  const now = Date.now();
  const hit = deniedModelsCache.get(key);
  if (hit && hit.expiresAt > now) return hit.value;

  let existing = inFlightPolicies.get(key);
  if (existing !== undefined && (existing.state !== 'pending' || existing.deadline <= now)) {
    expireInFlightPolicy(existing);
    existing = undefined;
  }
  if (existing !== undefined) return waitForInFlightPolicy(existing);

  pruneExpiredInFlightPolicies(now);
  lookupSequence += 1;
  const lookup: LookupRecord = {
    key,
    sequence: lookupSequence,
    startedAt: now,
    generation: cacheGeneration,
  };
  if (inFlightPolicies.size < IN_FLIGHT_POLICY_LIMIT) {
    return startInFlightPolicy(env, normalizedRequest, ctx, lookup);
  }
  // Do not evict live work when the registry is full; this request simply performs its own lookup.
  return runIndependentLookup(env, normalizedRequest, ctx, lookup);
}
