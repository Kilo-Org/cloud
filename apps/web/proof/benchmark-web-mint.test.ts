import { NextRequest } from 'next/server';
import jwt from 'jsonwebtoken';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import {
  JWKS_PATH,
  LOCAL_STS_ISSUER,
  STS_WEB_BENCHMARK_BOT_TOKEN_MINT,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  fetchBenchmarkUserToken,
  UNSPLIT_CLI_TOKEN,
} from '../../../services/auto-routing-benchmark/src/benchmark-token';
import { POST } from '../src/app/api/internal/bot-token/route';

const mockConfig = { modern: true };
const mockBody = { userId: DEFAULT_BENCHMARK_USER_ID, organizationId: DEFAULT_BENCHMARK_ORG_ID };
const KID = 'benchmark-mint-proof';
const WORKLOAD = 'auto-routing-benchmark';
const SIGNING_KEY = 'fixture-web-signer';
const LEGACY_KEY = 'fixture-legacy-mint';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  STS_URL: 'http://localhost:8825',
  isResourceTokenIssuanceEnabled: () => mockConfig.modern,
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const { PgDialect } = jest.requireActual('drizzle-orm/pg-core');
  const { kilocode_users } = jest.requireActual('@kilocode/db/schema');
  const dialect = new PgDialect();
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: (condition: unknown) => ({
            limit: async () => {
              const { params } = dialect.sqlToQuery(condition) as { params: unknown[] };
              if (!params.includes(mockBody.userId)) return [];
              if (table !== kilocode_users) {
                return params.includes(mockBody.organizationId) ? [{ role: 'owner' }] : [];
              }
              return [
                {
                  id: mockBody.userId,
                  is_bot: true,
                  api_token_pepper: 'fixture-pepper',
                  blocked_at: null,
                  blocked_reason: null,
                },
              ];
            },
          }),
        }),
      }),
    },
  };
});

const originalEnv = process.env;
let signingKey: CryptoKey;
let restoreFetch: () => void;

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  signingKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'EdDSA' };
  const scopedFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input) !== `${LOCAL_STS_ISSUER}${JWKS_PATH}`)
      throw new Error('Unexpected proof fetch');
    return Response.json({ keys: [jwk] });
  });
  restoreFetch = () => scopedFetch.mockRestore();
});

afterAll(() => restoreFetch());

beforeEach(() => {
  process.env = {
    ...originalEnv,
    BOT_TOKEN_MINT_SECRET: LEGACY_KEY,
    NEXTAUTH_SECRET: SIGNING_KEY,
    BENCHMARK_BOT_MINT_RECEIVER_AUTH: 'sts',
  };
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.BENCHMARK_BOT_MINT_ADDITIONAL_IDENTITIES;
});

afterEach(() => {
  process.env = originalEnv;
});

it.each([
  { modern: true, audience: KILO_API_AUDIENCE, expected: KILO_API_AUDIENCE },
  { modern: true, audience: KILO_GATEWAY_AUDIENCE, expected: KILO_GATEWAY_AUDIENCE },
  {
    modern: true,
    audience: UNSPLIT_CLI_TOKEN,
    expected: [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE],
  },
  { modern: false, audience: UNSPLIT_CLI_TOKEN, expected: undefined },
  { modern: false, audience: KILO_API_AUDIENCE, expected: undefined },
] as const)(
  'preserves Web issuance with flags $modern / $audience',
  async ({ modern, audience, expected }) => {
    mockConfig.modern = modern;
    const { userId, organizationId } = mockBody;
    const now = Math.floor(Date.now() / 1000);
    const { audience: serviceAudience, scope } = STS_WEB_BENCHMARK_BOT_TOKEN_MINT;
    const sts = await new SignJWT({ client_id: WORKLOAD, req: WORKLOAD, env: 'staging', scope })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: KID })
      .setIssuer(LOCAL_STS_ISSUER)
      .setSubject(`service:${WORKLOAD}`)
      .setAudience(serviceAudience)
      .setJti(crypto.randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .sign(signingKey);
    const mintTokens = jest.fn(async (request: MintRequest): Promise<MintResult> => {
      expect(request).toEqual({ tokens: [STS_WEB_BENCHMARK_BOT_TOKEN_MINT] });
      return {
        status: 'ok',
        tokens: [
          {
            ...STS_WEB_BENCHMARK_BOT_TOKEN_MINT,
            status: 'issued',
            token: sts,
            jti: 'fixture',
            expiresAt: now + 60,
          },
        ],
      };
    });
    const getBundle = jest.fn(async () => ({
      status: 'ok' as const,
      workload: 'auto-routing-benchmark',
      environment: 'production' as const,
      etag: '"auto-routing-benchmark-proof"',
      stale: false,
      fetchedAt: '2026-12-02T00:00:00.000Z',
      secrets: { BOT_TOKEN_MINT_SECRET: { value: LEGACY_KEY, version: 1 } },
      missing: [],
    }));
    const fetchRoute: typeof fetch = async (input, init) => {
      expect(String(input)).toBe('https://app.kilo.ai/api/internal/bot-token');
      return POST(
        new NextRequest('http://127.0.0.1:3000/api/internal/bot-token', {
          ...init,
          signal: init?.signal ?? undefined,
        })
      );
    };
    const env = {
      KILO_CLI_API_URL: 'http://127.0.0.1:9',
      KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
      STS: { mintTokens, getBundle },
    };
    const legacy = await fetchBenchmarkUserToken(env, userId, organizationId, audience, fetchRoute);
    expect(getBundle).toHaveBeenCalledTimes(1);
    expect(mintTokens).not.toHaveBeenCalled();
    const previous = globalThis.__kilocodeServerSecretRead;
    const read = jest.fn(async (_name: string, fallback: string) => fallback);
    installServerSecretRead(read);
    try {
      const token = await fetchBenchmarkUserToken(
        { ...env, BENCHMARK_BOT_MINT_SENDER_AUTH: 'sts' },
        userId,
        organizationId,
        audience,
        fetchRoute
      );
      expect(mintTokens).toHaveBeenCalledTimes(1);
      expect(getBundle).toHaveBeenCalledTimes(1);
      expect(read.mock.calls.map(([name]) => name)).not.toContain('BOT_TOKEN_MINT_SECRET');
      expect(token === sts).toBe(false);
      for (const issued of [legacy, token]) {
        const claims = jwt.verify(issued, SIGNING_KEY, { algorithms: ['HS256'] }) as jwt.JwtPayload;
        expect(claims).toMatchObject({
          kiloUserId: userId,
          organizationId,
          organizationRole: 'owner',
          tokenSource: 'internal-bot',
        });
        expect(claims.aud).toEqual(expected);
        expect(claims.exp! - claims.iat!).toBe(3600);
        expect(claims.tokenPurpose).toBe(modern ? 'delegated-workload' : undefined);
        expect(claims.credentialExchange).toBe(modern ? false : undefined);
        expect(claims).not.toHaveProperty('scope');
      }
    } finally {
      globalThis.__kilocodeServerSecretRead = previous;
    }
  }
);
