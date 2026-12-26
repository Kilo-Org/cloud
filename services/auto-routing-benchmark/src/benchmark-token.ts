import { stsBrokerProof, type AutoRoutingBenchmarkSecretsEnv } from './secrets';
import * as z from 'zod';
import {
  BENCHMARK_BOT,
  BENCHMARK_BOT_GRANT,
  BotTokenResponseSchema,
  KILO_API_AUDIENCE,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  matchesInternalBotGrant,
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_BOT_TOKEN_PATH,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { base64urlToBytes } from '@kilocode/worker-utils/base64url';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';

/**
 * The Worker's full `STS` handle: the secret bundle and the web service-token mint. Declared
 * here without the Worker-global `Env` so this module also typechecks in the web proof program.
 */
export type BenchmarkStsBinding = BundleBinding & NonNullable<WebInternalAuthEnv['STS']>;

/**
 * The one verifier a benchmark token is minted for. Each token goes only to routes that
 * verify that audience:
 * - `kilo-api`: the organization model catalog, `/api/organizations/<org>/models`.
 * - `kilo-gateway`: the gateway catalog reads the case proxy forwards
 *   (`/api/openrouter/models`, `/api/gateway/v1/models`) and the CLI container.
 */
export type BenchmarkTokenAudience = typeof KILO_API_AUDIENCE | typeof KILO_GATEWAY_AUDIENCE;

/** One audience and one scope: a UTS bot token carries exactly one of each. */
export type BenchmarkTokenDestination = {
  audience: BenchmarkTokenAudience;
  scope: string;
};

/**
 * The split debug proxy adds inference and custom-router list grants to the existing
 * catalog grants. Each is valid for only one audience and scope.
 */
export const DEBUG_CLI_GATEWAY_DESTINATION = {
  audience: KILO_GATEWAY_AUDIENCE,
  scope: KILO_GATEWAY_INFERENCE_SCOPE,
} as const satisfies BenchmarkTokenDestination;
export const DEBUG_CLI_API_DESTINATION = {
  audience: KILO_API_AUDIENCE,
  scope: KILO_API_AUTO_ROUTING_READ_SCOPE,
} as const satisfies BenchmarkTokenDestination;

export type BenchmarkBotTokenEnv = Omit<AutoRoutingBenchmarkSecretsEnv, 'STS'> & {
  STS?: BenchmarkStsBinding;
  KILO_CLI_API_URL: string;
};

const CATALOG_SCOPE = {
  [KILO_API_AUDIENCE]: KILO_API_BENCHMARK_CATALOG_SCOPE,
  [KILO_GATEWAY_AUDIENCE]: KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
} as const;

const LOCAL_BENCHMARK_HOSTS: Record<string, true> = {
  localhost: true,
  '127.0.0.1': true,
  'host.docker.internal': true,
};

function utsIssuerForDestination(baseUrl: string): string {
  if (baseUrl === 'https://api.kilo.ai') return UTS_ENDPOINTS.production.issuer;
  try {
    // Local stacks offset every port by KILO_PORT_OFFSET, so only the loopback host is fixed.
    const url = new URL(baseUrl);
    if (url.protocol === 'http:' && Object.hasOwn(LOCAL_BENCHMARK_HOSTS, url.hostname)) {
      return UTS_ENDPOINTS.development.issuer;
    }
  } catch {
    // An unparseable destination falls through to the one refusal below.
  }
  throw new Error('Benchmark UTS destination is not configured');
}

// This read of the issuer's response can only refuse; the receiver verifies the JWS.
function hasExpectedBotIdentity(
  token: string,
  issuer: string,
  destination: BenchmarkTokenDestination
) {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return false;
  try {
    const claims = BotTokenBinding.safeParse(
      JSON.parse(new TextDecoder().decode(base64urlToBytes(parts[1])))
    );
    return (
      claims.success &&
      claims.data.iss === issuer &&
      claims.data.aud === destination.audience &&
      claims.data.scope === destination.scope &&
      matchesInternalBotGrant(claims.data, BENCHMARK_BOT_GRANT)
    );
  } catch {
    return false;
  }
}

const BotTokenBinding = z.object({
  iss: z.string(),
  aud: z.string(),
  scope: z.string(),
  bot_user: z.literal(true),
  sub: z.string(),
  org: z.string(),
  client_id: z.string(),
  req: z.string(),
  iat: z.number().finite(),
  exp: z.number().finite(),
  act: z.undefined().optional(),
  sid: z.undefined().optional(),
  auth_time: z.undefined().optional(),
  amr: z.undefined().optional(),
});

const BOT_TOKEN_CACHE_MAX_ENTRIES = 16;
const BOT_TOKEN_EXPIRY_MARGIN_MS = 60_000;
const BOT_TOKEN_CACHE_MAX_TTL_MS = 300_000;

type BotTokenCacheEntry = { token: string; expiresAt: number };
type BotTokenCacheMap = Map<string, BotTokenCacheEntry>;

let botTokenCaches = new WeakMap<BenchmarkStsBinding, WeakMap<typeof fetch, BotTokenCacheMap>>();
let botTokenCacheGeneration = 0;

/** Clears every cached token and fences in-flight mints from repopulating the cache. */
export function invalidateBenchmarkBotTokenCache(): void {
  botTokenCacheGeneration += 1;
  botTokenCaches = new WeakMap();
}

function botTokenCacheFor(sts: BenchmarkStsBinding, fetchImpl: typeof fetch): BotTokenCacheMap {
  let byFetch = botTokenCaches.get(sts);
  if (byFetch === undefined) {
    byFetch = new WeakMap();
    botTokenCaches.set(sts, byFetch);
  }
  let cache = byFetch.get(fetchImpl);
  if (cache === undefined) {
    cache = new Map();
    byFetch.set(fetchImpl, cache);
  }
  return cache;
}

function botTokenExpSeconds(token: string): number | undefined {
  try {
    const claims: unknown = JSON.parse(
      new TextDecoder().decode(base64urlToBytes(token.split('.')[1]))
    );
    if (typeof claims !== 'object' || claims === null || !('exp' in claims)) return undefined;
    const exp = (claims as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp : undefined;
  } catch {
    return undefined;
  }
}

function cacheBotToken(cache: BotTokenCacheMap, key: string, entry: BotTokenCacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > BOT_TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function mintBotToken(
  env: BenchmarkBotTokenEnv,
  userId: string,
  organizationId: string,
  destination: BenchmarkTokenDestination,
  fetchImpl: typeof fetch,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (userId !== BENCHMARK_BOT.userId || organizationId !== BENCHMARK_BOT.organizationId) {
    throw new Error('Benchmark UTS bot identity does not match');
  }
  const issuer = utsIssuerForDestination(env.KILO_CLI_API_URL);
  if (env.STS === undefined) {
    throw new Error('Benchmark UTS mint unavailable: sts_binding_missing');
  }
  const sts = env.STS;
  const brokerProof = stsBrokerProof(env);
  const { audience, scope } = destination;
  const cacheKey = JSON.stringify([
    brokerProof.environment,
    issuer,
    userId,
    organizationId,
    audience,
    scope,
  ]);
  const generation = botTokenCacheGeneration;
  const cache = botTokenCacheFor(sts, fetchImpl);
  const cached = cache.get(cacheKey);
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) {
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      return cached.token;
    }
    cache.delete(cacheKey);
  }
  const mintedAt = Date.now();
  const credential = await readStsToken(
    sts,
    { audience: 'uts', scope: UTS_BOT_TOKEN_MINT_SCOPE },
    ctx,
    { brokerProof }
  );
  if (credential.kind !== 'token') {
    throw new Error(`Benchmark UTS mint unavailable: ${credential.reason}`);
  }
  const response = await fetchImpl(new URL(UTS_BOT_TOKEN_PATH, issuer), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${credential.token}` },
    body: JSON.stringify({ account: userId, audience, scope }),
    signal: AbortSignal.timeout(10_000),
    redirect: 'manual',
  }).catch(() => {
    throw new Error('Benchmark UTS mint transport unavailable');
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Benchmark UTS mint failed: HTTP ${response.status}`);
  }
  const parsed = BotTokenResponseSchema.safeParse(await response.json().catch(() => null));
  if (
    !parsed.success ||
    parsed.data.audience !== audience ||
    parsed.data.scope !== scope ||
    parsed.data.expires_in > BENCHMARK_BOT_GRANT.maxLifetimeSeconds ||
    !hasExpectedBotIdentity(parsed.data.access_token, issuer, destination)
  ) {
    throw new Error('Benchmark UTS mint returned unexpected response');
  }
  const token = parsed.data.access_token;
  const expiresInMs = parsed.data.expires_in * 1000;
  let expiresAt =
    mintedAt + Math.min(expiresInMs - BOT_TOKEN_EXPIRY_MARGIN_MS, BOT_TOKEN_CACHE_MAX_TTL_MS);
  const jwtExp = botTokenExpSeconds(token);
  if (jwtExp !== undefined) {
    expiresAt = Math.min(expiresAt, jwtExp * 1000 - BOT_TOKEN_EXPIRY_MARGIN_MS);
  }
  if (expiresAt > Date.now() && generation === botTokenCacheGeneration) {
    cacheBotToken(cache, cacheKey, { token, expiresAt });
  }
  return token;
}

/**
 * Mints the catalog token for one audience. `userId` and `organizationId` name the account and
 * organization to mint for, and UTS checks that pair against its `BOT_TOKEN_POLICIES` entry
 * before it issues anything: only the `bot-internal-benchmark` account in the default benchmark
 * organization is allowed, so any other pair fails before a token exists.
 */
export async function fetchBenchmarkUserToken(
  env: BenchmarkBotTokenEnv,
  userId: string,
  organizationId: string,
  audience: BenchmarkTokenAudience,
  fetchImpl: typeof fetch = fetch,
  ctx?: SecretsExecutionContext
): Promise<string> {
  return mintBotToken(
    env,
    userId,
    organizationId,
    { audience, scope: CATALOG_SCOPE[audience] },
    fetchImpl,
    ctx
  );
}

/**
 * Mints one credential for one destination of the split debug CLI. Unlike the catalog helper
 * this names the destination's scope, so the inference and custom-router list grants stay
 * separate from the catalog ones.
 */
export async function fetchBenchmarkDestinationToken(
  env: BenchmarkBotTokenEnv,
  userId: string,
  organizationId: string,
  destination: BenchmarkTokenDestination,
  fetchImpl: typeof fetch = fetch,
  ctx?: SecretsExecutionContext
): Promise<string> {
  return mintBotToken(env, userId, organizationId, destination, fetchImpl, ctx);
}
