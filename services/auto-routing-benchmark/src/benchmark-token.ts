import * as z from 'zod';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import { STS_WEB_BENCHMARK_BOT_TOKEN_MINT } from '@kilocode/sts-contracts';
import {
  BotTokenResponseSchema,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_BOT_TOKEN_PATH,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { base64urlToBytes } from '@kilocode/worker-utils/base64url';
import { INTERNAL_CALLER_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { readStsToken, senderAuth } from '@kilocode/worker-utils/sts-sender';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { readAutoRoutingBenchmarkSecret, type AutoRoutingBenchmarkSecretsEnv } from './secrets';

const TokenResponseSchema = z.object({ token: z.string().min(1), expiresAt: z.string() });

/**
 * The one verifier a benchmark token is minted for. Each token goes only to routes that
 * verify that audience:
 * - `kilo-api`: the organization model catalog, `/api/organizations/<org>/models`.
 * - `kilo-gateway`: the gateway catalog reads the case proxy forwards
 *   (`/api/openrouter/models`, `/api/gateway/v1/models`) and the CLI container.
 */
export type BenchmarkTokenAudience = typeof KILO_API_AUDIENCE | typeof KILO_GATEWAY_AUDIENCE;

/**
 * The CLI run without the case proxy (`/admin/debug-cli`) sends its one key to the gateway
 * and to any `kilo-api` setup route it calls, and it cannot hold one token per audience.
 * That mint names no audience, so it keeps the shape every unsplit caller gets until
 * strict multi-audience refusal, which waits for a CLI that exchanges per audience.
 */
export const UNSPLIT_CLI_TOKEN = 'unsplit-cli';

export type BenchmarkBotTokenEnv = Omit<AutoRoutingBenchmarkSecretsEnv, 'STS'> &
  Pick<WebInternalAuthEnv, 'STS'> & {
    KILO_CLI_API_URL: string;
    KILO_WEB_API_BASE_URL: string;
    BENCHMARK_BOT_TOKEN_SOURCE?: string;
    BENCHMARK_BOT_MINT_SENDER_AUTH?: string;
  };

const CATALOG_SCOPE = {
  [KILO_API_AUDIENCE]: KILO_API_BENCHMARK_CATALOG_SCOPE,
  [KILO_GATEWAY_AUDIENCE]: KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
} as const;

function utsIssuerForCatalog(baseUrl: string): string {
  switch (baseUrl) {
    case 'https://api.kilo.ai':
      return UTS_ENDPOINTS.production.issuer;
    case 'http://localhost:3000':
    case 'http://host.docker.internal:3000':
      return UTS_ENDPOINTS.development.issuer;
    default:
      throw new Error('Benchmark UTS catalog destination is not configured');
  }
}

// This read of the issuer's response can only refuse; the catalog receiver verifies the JWS.
function hasExpectedCatalogIdentity(
  token: string,
  issuer: string,
  audience: BenchmarkTokenAudience
) {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return false;
  try {
    const claims = CatalogTokenBinding.safeParse(
      JSON.parse(new TextDecoder().decode(base64urlToBytes(parts[1])))
    );
    return (
      claims.success &&
      claims.data.iss === issuer &&
      claims.data.aud === audience &&
      claims.data.scope === CATALOG_SCOPE[audience]
    );
  } catch {
    return false;
  }
}

const CatalogTokenBinding = z.object({
  iss: z.string(),
  aud: z.string(),
  scope: z.string(),
  bot_user: z.literal(true),
  sub: z.literal(DEFAULT_BENCHMARK_USER_ID),
  org: z.literal(DEFAULT_BENCHMARK_ORG_ID),
  client_id: z.literal('auto-routing-benchmark'),
  req: z.literal('auto-routing-benchmark'),
});

async function mintCatalogBotToken(
  env: BenchmarkBotTokenEnv,
  userId: string,
  organizationId: string,
  audience: BenchmarkTokenAudience,
  fetchImpl: typeof fetch,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (userId !== DEFAULT_BENCHMARK_USER_ID || organizationId !== DEFAULT_BENCHMARK_ORG_ID) {
    throw new Error('Benchmark UTS catalog bot identity does not match');
  }
  const issuer = utsIssuerForCatalog(env.KILO_CLI_API_URL);
  const scope = CATALOG_SCOPE[audience];
  const credential = await readStsToken(
    env.STS,
    { audience: 'uts', scope: UTS_BOT_TOKEN_MINT_SCOPE },
    ctx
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
    parsed.data.expires_in > UTS_ACCESS_TOKEN_LIFETIME_SECONDS ||
    !hasExpectedCatalogIdentity(parsed.data.access_token, issuer, audience)
  ) {
    throw new Error('Benchmark UTS mint returned unexpected response');
  }
  return parsed.data.access_token;
}

// The split catalog paths may mint directly at UTS. The legacy arm below calls apps/web.
//
// `userId` and `organizationId` name the account and organization to mint for,
// and the endpoint checks that pair against its eligibility rule before it
// issues anything. The rule lives in apps/web/src/lib/bot-users/eligibility.ts,
// shared with the catalog mint:
// - the user id starts with `bot-internal-`, the account is `is_bot`, it is not
//   blocked, and it has a non-empty API-token pepper;
// - the bot holds an `owner` or `member` role in the requested organization.
// Humans and per-org product bots are refused, and a missing user, a missing
// membership, or any other role fails the request.
export async function fetchBenchmarkUserToken(
  env: BenchmarkBotTokenEnv,
  userId: string,
  organizationId: string,
  audience: BenchmarkTokenAudience | typeof UNSPLIT_CLI_TOKEN,
  fetchImpl: typeof fetch = fetch,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (audience !== UNSPLIT_CLI_TOKEN) {
    switch (env.BENCHMARK_BOT_TOKEN_SOURCE) {
      case 'uts':
        return mintCatalogBotToken(env, userId, organizationId, audience, fetchImpl, ctx);
      case undefined:
      case 'legacy':
        break;
      default:
        throw new Error('Benchmark bot token source is not configured');
    }
  }
  const mode = senderAuth(env.BENCHMARK_BOT_MINT_SENDER_AUTH);
  if (!mode) throw new Error('Benchmark bot mint authentication is not configured');
  const url = new URL('/api/internal/bot-token', env.KILO_WEB_API_BASE_URL);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (mode === 'sts') {
    if (url.origin !== 'https://app.kilo.ai' || url.username || url.password) {
      throw new Error('Benchmark bot mint destination is not configured');
    }
    const proof = await readStsToken(env.STS, STS_WEB_BENCHMARK_BOT_TOKEN_MINT, ctx);
    if (proof.kind !== 'token') throw new Error(`Benchmark bot mint unavailable: ${proof.reason}`);
    headers.authorization = `Bearer ${proof.token}`;
    headers[INTERNAL_CALLER_HEADER] = 'auto-routing-benchmark';
  } else {
    const secret = await readAutoRoutingBenchmarkSecret(env, 'BOT_TOKEN_MINT_SECRET', ctx);
    headers.authorization = `Bearer ${secret}`;
  }
  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    ...(mode === 'sts' ? { redirect: 'manual' } : {}),
    body: JSON.stringify(
      audience === UNSPLIT_CLI_TOKEN
        ? { userId, organizationId }
        : { userId, organizationId, audience }
    ),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`token mint failed: HTTP ${response.status}`);
  const parsedToken = TokenResponseSchema.safeParse(await response.json());
  if (!parsedToken.success) throw new Error('token mint returned unexpected response shape');
  return parsedToken.data.token;
}
