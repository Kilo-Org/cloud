import {
  BENCHMARK_BOT,
  UTS_BOT_TOKEN_MINT,
  UTS_BOT_TOKEN_PATH,
  UTS_ENDPOINTS,
  type BotTokenRequest,
} from '@kilocode/uts-contracts';
import { vi, type Mock } from 'vitest';
import { stsBinding } from './sts-bundle';

export type UtsMintFetch = Mock<typeof fetch>;

/** The development issuer `utsIssuerForDestination` resolves for a loopback CLI URL. */
export const UTS_TEST_ISSUER = UTS_ENDPOINTS.development.issuer;
export const UTS_TEST_MINT_URL = `${UTS_TEST_ISSUER}${UTS_BOT_TOKEN_PATH}`;

/** Reads the JSON string body of a fetch call; every fixture passes one. */
function requestBody(init: RequestInit | undefined): string {
  const body = init?.body;
  if (typeof body !== 'string') throw new Error('expected a string request body');
  return body;
}

/** The one STS request a benchmark mint makes before it calls UTS. */
export const UTS_MINT_STS_REQUEST = UTS_BOT_TOKEN_MINT;

/** The JWT claims every benchmark bot token carries. */
const BENCHMARK_BOT_CLAIMS = {
  iss: UTS_TEST_ISSUER,
  sub: BENCHMARK_BOT.userId,
  org: BENCHMARK_BOT.organizationId,
  client_id: BENCHMARK_BOT.workload,
  req: BENCHMARK_BOT.workload,
  bot_user: true,
} as const;

/**
 * The UTS mint answer for one audience and scope. `mintBotToken` reads the claims back, so the
 * token must be a three-part JWS whose payload names the fixed benchmark identity.
 */
export function utsBotTokenAnswer(
  audience: string,
  scope: string,
  claims: Record<string, unknown> = {}
) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      ...BENCHMARK_BOT_CLAIMS,
      jti: '00000000-0000-4000-8000-000000000001',
      env: 'development',
      aud: audience,
      scope,
      iat: now,
      exp: now + BENCHMARK_BOT.maxLifetimeSeconds,
      ...claims,
    })
  ).toString('base64url');
  return {
    access_token: `fixture.${payload}.fixture`,
    token_type: 'Bearer' as const,
    expires_in: 600,
    audience,
    scope,
  };
}

/** The access token `utsBotTokenAnswer` issues for one audience and scope. */
export function utsBotToken(audience: string, scope: string): string {
  return utsBotTokenAnswer(audience, scope).access_token;
}

/**
 * A secret-bundle binding that also mints the `uts:bot-token.mint` STS token. Every other mint
 * still fails loudly, so a test that reaches an unexpected service token names it.
 */
export function mintingStsBinding(
  secrets: Record<string, string | undefined>,
  workload = BENCHMARK_BOT.workload
) {
  const binding = stsBinding(secrets, workload);
  return {
    ...binding,
    mintTokens: vi.fn(async (request: { tokens: Array<{ audience: string; scope: string }> }) => {
      for (const token of request.tokens) {
        if (
          token.audience !== UTS_MINT_STS_REQUEST.audience ||
          token.scope !== UTS_MINT_STS_REQUEST.scope
        ) {
          throw new Error(
            `unexpected service token mint: audience=${token.audience} scope=${token.scope}`
          );
        }
      }
      return {
        status: 'ok' as const,
        tokens: request.tokens.map(token => ({
          ...token,
          status: 'issued' as const,
          jti: 'fixture',
          token: 'uts-sts-fixture',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      };
    }),
  };
}

/**
 * Stubs the global fetch for the UTS mint, answering each request with a token for exactly the
 * audience and scope it names. Every other request goes to `handle`, which must answer it.
 */
export function stubUtsBotTokenFetch(
  handle?: (url: URL, init: RequestInit) => Response | undefined,
  answerMint: (
    audience: string,
    scope: string
  ) => ReturnType<typeof utsBotTokenAnswer> = utsBotTokenAnswer
): UtsMintFetch {
  const mintFetch = vi.fn<typeof fetch>(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === UTS_TEST_MINT_URL) {
      const body = JSON.parse(requestBody(init)) as BotTokenRequest;
      return Response.json(answerMint(body.audience, body.scope));
    }
    const answer = handle?.(url, init ?? {});
    if (answer) return answer;
    throw new Error(`Unexpected fixture request: ${url.href}`);
  });
  vi.stubGlobal('fetch', mintFetch);
  return mintFetch;
}

/** The JSON bodies of the UTS mints a fetch stub observed, in call order. */
export function utsMintRequestBodies(fetch: UtsMintFetch): BotTokenRequest[] {
  return fetch.mock.calls
    .filter(([url]) => (url as URL).href === UTS_TEST_MINT_URL)
    .map(([, init]) => JSON.parse(requestBody(init)) as BotTokenRequest);
}
