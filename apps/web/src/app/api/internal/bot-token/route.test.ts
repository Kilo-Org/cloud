import { isResourceTokenIssuanceEnabled } from '@kilocode/web-shared/lib/config.server';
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
  STS_ISSUERS,
  STS_WEB_BENCHMARK_BOT_TOKEN_MINT,
  STS_WEB_WATCH_BOT_TOKEN_MINT,
} from '@kilocode/sts-contracts';
import type * as StsContracts from '@kilocode/sts-contracts';
import type * as WebConstants from '@kilocode/web-shared/lib/constants';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { validateAuthorizationHeader } from '@kilocode/web-shared/lib/tokens';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  SESSION_INGEST_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { verifyKiloTokenForResource } from '@kilocode/worker-utils/kilo-token-policy';

const mockConfig = { modern: true };
const originalEnv = process.env;
jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/config.server'
  );
  const { LOCAL_STS_ISSUER: localIssuer, STS_ISSUERS: issuers } =
    jest.requireActual<typeof StsContracts>('@kilocode/sts-contracts');
  return {
    ...actual,
    // The loopback `sts-local` issuer outside Vercel; the production issuer on production's own
    // target, whose canonical origin the constants mock below serves.
    get STS_URL() {
      return process.env.VERCEL_ENV === 'production' ? issuers.production : localIssuer;
    },
    isResourceTokenIssuanceEnabled: jest.fn(() => mockConfig.modern),
  };
});

jest.mock('@kilocode/web-shared/lib/constants', () => {
  const actual = jest.requireActual<typeof WebConstants>('@kilocode/web-shared/lib/constants');
  return {
    ...actual,
    get APP_URL() {
      return process.env.VERCEL_ENV === 'production' ? 'https://app.kilo.ai' : actual.APP_URL;
    },
  };
});

type MockMembership = { kilo_user_id: string; organization_id: string; role: string };
const mockUserRows: Array<{ id: string }> = [];
const mockMembershipRows: MockMembership[] = [];
let mockSelectCallCount = 0;
// Rows are filtered by the bound parameters of the real `where` SQL, so a
// route that drops the user or organization predicate stops matching.
jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const { PgDialect } = jest.requireActual('drizzle-orm/pg-core');
  const { kilocode_users } = jest.requireActual('@kilocode/db/schema');
  const dialect = new PgDialect();
  return {
    db: {
      select: () => {
        mockSelectCallCount++;
        return {
          from: (table: unknown) => ({
            where: (condition: unknown) => ({
              limit: () => {
                const { params } = dialect.sqlToQuery(condition) as { params: unknown[] };
                return Promise.resolve(
                  table === kilocode_users
                    ? mockUserRows.filter(user => params.includes(user.id))
                    : mockMembershipRows.filter(
                        m =>
                          params.includes(m.kilo_user_id) &&
                          params.some(
                            param =>
                              typeof param === 'string' && param.toLowerCase() === m.organization_id
                          )
                      )
                );
              },
            }),
          }),
        };
      },
    },
  };
});

import { POST } from './route';

const BOT_ID = 'bot-internal-bouncer-watch';
const ORG_ID = '9d278969-0000-4000-8000-000000000001';
const OTHER_ORG_ID = '9d278969-0000-4000-8000-000000000002';
const AUTH = { authorization: 'Bearer mint-secret' };

function eligibleBot(overrides: Record<string, unknown> = {}) {
  return {
    id: BOT_ID,
    is_bot: true,
    api_token_pepper: 'pepper',
    blocked_at: null,
    blocked_reason: null,
    ...overrides,
  };
}

function membership(role: string, overrides: Partial<MockMembership> = {}): MockMembership {
  return { kilo_user_id: BOT_ID, organization_id: ORG_ID, role, ...overrides };
}

function createRequest(body: unknown, headers: Record<string, string> = AUTH) {
  return new NextRequest('http://localhost:3000/api/internal/bot-token', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const validBody = { userId: BOT_ID, organizationId: ORG_ID };
const WATCH_ORG_ID = '9d278969-5453-4ae3-a51f-a8d2274a7b56';
const WATCH_BODY = { userId: BOT_ID, organizationId: WATCH_ORG_ID };
const WATCH_MARKER = { 'x-kilo-caller': 'bouncer-watch' };
const BENCHMARK_MARKER = { 'x-kilo-caller': 'auto-routing-benchmark' };
const BENCHMARK_BODY = {
  userId: DEFAULT_BENCHMARK_USER_ID,
  organizationId: DEFAULT_BENCHMARK_ORG_ID,
};
const CUSTOM_BODY = {
  userId: 'bot-internal-fixture-benchmark',
  organizationId: '9d278969-0000-4000-8000-0000000000ab',
};
const SERVICE_KID = 'bot-mint-fixture';

async function serviceToken(
  key: CryptoKey,
  workload: string,
  scope: string,
  audience: string,
  {
    issuer = LOCAL_STS_ISSUER,
    environment = 'staging',
  }: { issuer?: string; environment?: string } = {}
) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ client_id: workload, req: workload, env: environment, scope })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: SERVICE_KID })
    .setIssuer(issuer)
    .setSubject(`service:${workload}`)
    .setAudience(audience)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(key);
}

async function watchBearer(
  key: CryptoKey,
  workload = 'bouncer-watch',
  scope: string = STS_WEB_WATCH_BOT_TOKEN_MINT.scope,
  audience: string = STS_WEB_WATCH_BOT_TOKEN_MINT.audience
) {
  const token = await serviceToken(key, workload, scope, audience);
  return { ...WATCH_MARKER, authorization: `Bearer ${token}` };
}

async function benchmarkBearer(
  key: CryptoKey,
  workload = 'auto-routing-benchmark',
  scope: string = STS_WEB_BENCHMARK_BOT_TOKEN_MINT.scope,
  audience: string = STS_WEB_BENCHMARK_BOT_TOKEN_MINT.audience
) {
  const token = await serviceToken(key, workload, scope, audience);
  return { ...BENCHMARK_MARKER, authorization: `Bearer ${token}` };
}

describe('POST /api/internal/bot-token', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      BOT_TOKEN_MINT_SECRET: 'mint-secret',
      NEXTAUTH_SECRET: 'bot-token-signing-secret',
    };
    mockConfig.modern = true;
    mockUserRows.length = 0;
    mockMembershipRows.length = 0;
    delete process.env.BENCHMARK_BOT_MINT_RECEIVER_AUTH;
    delete process.env.BENCHMARK_BOT_MINT_ADDITIONAL_IDENTITIES;
    mockSelectCallCount = 0;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  let signingKey: CryptoKey;
  let restoreFetch: () => void;

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    signingKey = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: SERVICE_KID, alg: 'EdDSA' };
    const stub = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = input instanceof Request ? input.url : String(input);
      if (
        url !== `${LOCAL_STS_ISSUER}${JWKS_PATH}` &&
        url !== `${STS_ISSUERS.production}${JWKS_PATH}`
      )
        throw new Error(`Unexpected test fetch: ${url}`);
      return Response.json({ keys: [jwk] });
    });
    restoreFetch = () => stub.mockRestore();
  });

  afterAll(() => restoreFetch());

  describe('Watch-only STS exchange', () => {
    beforeEach(() => {
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_TARGET_ENV;
    });

    it('returns the original one-hour CLI token for the Watch account without reading the mint key', async () => {
      mockConfig.modern = false;
      mockUserRows.push(eligibleBot());
      mockMembershipRows.push(membership('member', { organization_id: WATCH_ORG_ID }));
      const previous = globalThis.__kilocodeServerSecretRead;
      const read = jest.fn(async (_name: string, fallback: string) => fallback);
      installServerSecretRead(read);
      try {
        const response = await POST(createRequest(WATCH_BODY, await watchBearer(signingKey)));
        expect(response.status).toBe(200);
        const { token }: { token: string } = await response.json();
        const claims = jwt.decode(token);
        expect(claims).toMatchObject({
          kiloUserId: BOT_ID,
          organizationId: WATCH_ORG_ID,
          organizationRole: 'member',
          tokenSource: 'internal-bot',
        });
        expect(claims).not.toHaveProperty('aud');
        expect(
          claims && typeof claims === 'object' && Number(claims.exp) - Number(claims.iat)
        ).toBe(3600);
        expect(read.mock.calls.map(([name]) => name)).not.toContain('BOT_TOKEN_MINT_SECRET');
      } finally {
        globalThis.__kilocodeServerSecretRead = previous;
      }
    });

    it.each([
      { ...WATCH_BODY, userId: 'bot-internal-other' },
      { ...WATCH_BODY, organizationId: OTHER_ORG_ID },
      { ...WATCH_BODY, audience: KILO_GATEWAY_AUDIENCE },
    ])(
      'refuses substituted identity, organization or audience before any account read',
      async body => {
        const response = await POST(createRequest(body, await watchBearer(signingKey)));
        expect(response.status).toBe(403);
        expect(mockSelectCallCount).toBe(0);
      }
    );

    it('refuses wrong workload, wrong scope, wrong audience or a legacy key', async () => {
      const responses = await Promise.all([
        watchBearer(signingKey, 'auto-routing-benchmark'),
        watchBearer(signingKey, 'bouncer-watch', 'web:mcp-catalog-token.mint'),
        watchBearer(signingKey, 'bouncer-watch', STS_WEB_WATCH_BOT_TOKEN_MINT.scope, 'uts'),
        Promise.resolve({ ...WATCH_MARKER, ...AUTH }),
      ]).then(headers => Promise.all(headers.map(value => POST(createRequest(WATCH_BODY, value)))));
      expect(responses.map(response => response.status)).toEqual([403, 403, 403, 401]);
      expect(mockSelectCallCount).toBe(0);
    });
  });

  describe('Benchmark STS exchange', () => {
    beforeEach(() => {
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_TARGET_ENV;
      process.env.BENCHMARK_BOT_MINT_RECEIVER_AUTH = 'sts';
    });

    it('refuses disabled, wrong scope/workload/audience, unmarked, mixed and legacy credentials before DB I/O', async () => {
      const valid = await benchmarkBearer(signingKey);
      const responses = await Promise.all(
        [
          benchmarkBearer(signingKey, 'bouncer-watch'),
          benchmarkBearer(signingKey, 'auto-routing-benchmark', STS_WEB_WATCH_BOT_TOKEN_MINT.scope),
          benchmarkBearer(
            signingKey,
            'auto-routing-benchmark',
            STS_WEB_BENCHMARK_BOT_TOKEN_MINT.scope,
            'uts'
          ),
          { authorization: valid.authorization },
          { ...valid, 'x-internal-api-key': 'fixture' },
          { ...BENCHMARK_MARKER, ...AUTH },
          { ...valid, ...WATCH_MARKER },
        ].map(async headers => POST(createRequest(BENCHMARK_BODY, await headers)))
      );
      expect(responses.map(response => response.status)).toEqual([
        403, 403, 403, 401, 400, 401, 403,
      ]);
      delete process.env.BENCHMARK_BOT_MINT_RECEIVER_AUTH;
      expect((await POST(createRequest(BENCHMARK_BODY, valid))).status).toBe(401);
      expect(mockSelectCallCount).toBe(0);
    });

    it('admits the scoped token on the production target with the switch on legacy', async () => {
      process.env.VERCEL_ENV = 'production';
      process.env.VERCEL_TARGET_ENV = 'production';
      process.env.BENCHMARK_BOT_MINT_RECEIVER_AUTH = 'legacy';
      const { userId, organizationId } = BENCHMARK_BODY;
      mockUserRows.push(eligibleBot({ id: userId }));
      mockMembershipRows.push(
        membership('member', { kilo_user_id: userId, organization_id: organizationId })
      );
      const token = await serviceToken(
        signingKey,
        'auto-routing-benchmark',
        STS_WEB_BENCHMARK_BOT_TOKEN_MINT.scope,
        STS_WEB_BENCHMARK_BOT_TOKEN_MINT.audience,
        { issuer: STS_ISSUERS.production, environment: 'production' }
      );

      const response = await POST(
        createRequest(BENCHMARK_BODY, { ...BENCHMARK_MARKER, authorization: `Bearer ${token}` })
      );

      expect(response.status).toBe(200);
      const { token: minted }: { token: string } = await response.json();
      expect(jwt.decode(minted)).toMatchObject({ kiloUserId: userId, organizationId });
    });

    it('admits an independently enrolled exact pair, but not recombinations or unenrolled bots', async () => {
      const headers = await benchmarkBearer(signingKey);
      const { userId, organizationId } = CUSTOM_BODY;
      mockUserRows.push(eligibleBot({ id: userId }));
      mockMembershipRows.push(
        membership('member', { kilo_user_id: userId, organization_id: organizationId })
      );
      expect((await POST(createRequest(CUSTOM_BODY, headers))).status).toBe(403);

      process.env.BENCHMARK_BOT_MINT_ADDITIONAL_IDENTITIES = JSON.stringify([
        { ...CUSTOM_BODY, organizationId: organizationId.toUpperCase() },
      ]);
      for (const body of [
        { ...CUSTOM_BODY, organizationId: BENCHMARK_BODY.organizationId },
        { ...BENCHMARK_BODY, organizationId },
        { ...CUSTOM_BODY, userId: userId.toUpperCase() },
        WATCH_BODY,
      ]) {
        expect((await POST(createRequest(body, headers))).status).toBe(403);
      }
      expect(mockSelectCallCount).toBe(0);
      const admitted = await POST(
        createRequest({ ...CUSTOM_BODY, audience: KILO_API_AUDIENCE }, headers)
      );
      expect(admitted.status).toBe(200);
      const { token }: { token: string } = await admitted.json();
      const claims = jwt.verify(token, process.env.NEXTAUTH_SECRET ?? '', {
        algorithms: ['HS256'],
      });
      expect(claims).toMatchObject({ kiloUserId: userId, organizationId, aud: KILO_API_AUDIENCE });
      process.env.BENCHMARK_BOT_MINT_ADDITIONAL_IDENTITIES = JSON.stringify([CUSTOM_BODY]);
      const upperOrg = organizationId.toUpperCase();
      const upper = await POST(
        createRequest({ ...CUSTOM_BODY, organizationId: upperOrg }, headers)
      );
      expect(upper.status).toBe(200);
      const { token: upperToken }: { token: string } = await upper.json();
      expect(jwt.decode(upperToken)).toMatchObject({
        kiloUserId: userId,
        organizationId: upperOrg,
      });

      mockMembershipRows[0].role = 'billing_manager';
      expect((await POST(createRequest(CUSTOM_BODY, headers))).status).toBe(403);
      mockMembershipRows.length = 0;
      expect((await POST(createRequest(CUSTOM_BODY, headers))).status).toBe(404);
    });

    it('admits an uppercase spelling of the default org without changing the signed claim', async () => {
      const { userId, organizationId } = BENCHMARK_BODY;
      const upperOrg = organizationId.toUpperCase();
      mockUserRows.push(eligibleBot({ id: userId }));
      mockMembershipRows.push(
        membership('member', { kilo_user_id: userId, organization_id: organizationId })
      );
      const response = await POST(
        createRequest({ userId, organizationId: upperOrg }, await benchmarkBearer(signingKey))
      );
      expect(response.status).toBe(200);
      const { token }: { token: string } = await response.json();
      expect(jwt.decode(token)).toMatchObject({ kiloUserId: userId, organizationId: upperOrg });
    });

    it.each(['{', '[{"userId":"human","organizationId":"invalid"}]'])(
      'fails closed on malformed enrollment',
      async additional => {
        process.env.BENCHMARK_BOT_MINT_ADDITIONAL_IDENTITIES = additional;
        const headers = await benchmarkBearer(signingKey);
        expect((await POST(createRequest(CUSTOM_BODY, headers))).status).toBe(503);
        expect(mockSelectCallCount).toBe(0);
      }
    );
  });

  describe('UTS cutover', () => {
    it('answers 410 on both credential arms without a database or credential read', async () => {
      process.env.INTERNAL_BOT_TOKEN_MINT_ISSUER = 'uts';
      mockUserRows.push(eligibleBot());
      mockMembershipRows.push(membership('member'));
      const previous = globalThis.__kilocodeServerSecretRead;
      const read = jest.fn(async (_name: string, fallback: string) => fallback);
      installServerSecretRead(read);
      try {
        const headers = [AUTH, await watchBearer(signingKey), await benchmarkBearer(signingKey)];
        const responses = await Promise.all(
          headers.map(value => POST(createRequest(validBody, value)))
        );
        for (const response of responses) {
          expect(response.status).toBe(410);
          await expect(response.json()).resolves.toEqual({
            error: 'use_uts_bot_token',
            path: '/internal/bot-tokens',
          });
        }
        expect(mockSelectCallCount).toBe(0);
        expect(read).not.toHaveBeenCalled();
      } finally {
        globalThis.__kilocodeServerSecretRead = previous;
      }
    });
  });

  describe('auth', () => {
    it.each([
      ['missing', {}],
      ['wrong', { authorization: 'Bearer wrong' }],
      ['non-bearer', { authorization: 'mint-secret' }],
    ])('returns 401 for a %s secret without touching the database', async (_label, headers) => {
      mockUserRows.push(eligibleBot());
      mockMembershipRows.push(membership('member'));
      const res = await POST(createRequest(validBody, headers));
      expect(res.status).toBe(401);
      expect(mockSelectCallCount).toBe(0);
    });

    it.each([undefined, ''])('fails closed when the mint secret is %p', async secret => {
      if (secret === undefined) delete process.env.BOT_TOKEN_MINT_SECRET;
      else process.env.BOT_TOKEN_MINT_SECRET = secret;
      mockUserRows.push(eligibleBot());
      mockMembershipRows.push(membership('member'));
      const res = await POST(createRequest(validBody, { authorization: 'Bearer ' }));
      expect(res.status).toBe(401);
      const resWithAnyToken = await POST(createRequest(validBody, { authorization: 'Bearer x' }));
      expect(resWithAnyToken.status).toBe(401);
    });

    it.each(['blank', 'denied'])(
      'refuses the environment bearer when the selected read is %s',
      async failure => {
        const previous = globalThis.__kilocodeServerSecretRead;
        const read = jest.fn(async () => {
          if (failure === 'denied') throw new Error('Selected mint credential denied');
          return '  ';
        });
        installServerSecretRead(
          Object.assign(read, { fromSts: (name: string) => name === 'BOT_TOKEN_MINT_SECRET' })
        );
        try {
          const response = await POST(createRequest(validBody));
          expect(response.status).toBe(401);
          expect(await response.json()).toEqual({ error: 'Unauthorized' });
          expect(read).toHaveBeenCalledWith('BOT_TOKEN_MINT_SECRET', '');
          expect(mockSelectCallCount).toBe(0);
        } finally {
          globalThis.__kilocodeServerSecretRead = previous;
        }
      }
    );
  });

  it.each([
    {},
    { userId: BOT_ID },
    { organizationId: ORG_ID },
    { userId: '', organizationId: ORG_ID },
    { userId: BOT_ID, organizationId: 'org-1' },
    { ...validBody, audience: SESSION_INGEST_AUDIENCE },
    { ...validBody, audience: 'unrelated-audience' },
    { ...validBody, audience: `${KILO_API_AUDIENCE} ${KILO_GATEWAY_AUDIENCE}` },
    { ...validBody, audience: [KILO_API_AUDIENCE] },
    { ...validBody, audience: [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE] },
    { ...validBody, audience: '' },
    { ...validBody, audience: null },
  ])('returns 400 when the body is %p', async body => {
    const res = await POST(createRequest(body));
    expect(res.status).toBe(400);
    expect(mockSelectCallCount).toBe(0);
  });

  it('returns 404 when the user does not exist', async () => {
    mockUserRows.push(eligibleBot({ id: 'bot-internal-other' }));
    const res = await POST(createRequest(validBody));
    expect(res.status).toBe(404);
  });

  it.each([
    ['a human user id', { id: 'user-1' }],
    ['a per-org product bot', { id: 'bot-code-review-org-1' }],
    ['is_bot=false', { is_bot: false }],
    ['blocked_at set', { blocked_at: '2026-10-01T00:00:00.000Z' }],
    ['blocked_reason set', { blocked_reason: 'manual block' }],
    ['a null pepper', { api_token_pepper: null }],
    ['an empty pepper', { api_token_pepper: '  ' }],
  ])('returns 403 for %s, in both token modes', async (_label, overrides) => {
    const user = eligibleBot(overrides);
    for (const modern of [true, false]) {
      mockConfig.modern = modern;
      mockUserRows.length = 0;
      mockUserRows.push(user);
      mockMembershipRows.length = 0;
      mockMembershipRows.push(membership('member', { kilo_user_id: user.id }));
      const res = await POST(createRequest({ userId: user.id, organizationId: ORG_ID }));
      expect(res.status).toBe(403);
    }
  });

  it('returns 404 when the bot is not a member of the organization', async () => {
    mockUserRows.push(eligibleBot());
    const res = await POST(createRequest(validBody));
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'Organization membership not found' });
  });

  it('returns 404 when the bot is only a member of a different organization', async () => {
    mockUserRows.push(eligibleBot());
    mockMembershipRows.push(membership('owner', { organization_id: OTHER_ORG_ID }));
    const res = await POST(createRequest(validBody));
    expect(res.status).toBe(404);
  });

  it.each(['billing_manager'])('returns 403 for the %s role in both token modes', async role => {
    for (const modern of [true, false]) {
      mockConfig.modern = modern;
      mockUserRows.length = 0;
      mockUserRows.push(eligibleBot());
      mockMembershipRows.length = 0;
      mockMembershipRows.push(membership(role));
      const res = await POST(createRequest(validBody));
      expect(res.status).toBe(403);
    }
  });

  it('applies the same admission to a single-audience request', async () => {
    mockUserRows.push(eligibleBot({ id: 'user-1' }));
    mockMembershipRows.push(membership('member', { kilo_user_id: 'user-1' }));
    const human = await POST(
      createRequest({ userId: 'user-1', organizationId: ORG_ID, audience: KILO_API_AUDIENCE })
    );
    expect(human.status).toBe(403);

    mockUserRows.length = 0;
    mockUserRows.push(eligibleBot());
    mockMembershipRows.length = 0;
    mockMembershipRows.push(membership('billing_manager'));
    const role = await POST(createRequest({ ...validBody, audience: KILO_GATEWAY_AUDIENCE }));
    expect(role.status).toBe(403);

    mockMembershipRows.length = 0;
    mockMembershipRows.push(membership('owner', { organization_id: OTHER_ORG_ID }));
    const otherOrg = await POST(createRequest({ ...validBody, audience: KILO_GATEWAY_AUDIENCE }));
    expect(otherOrg.status).toBe(404);
  });

  it.each(['owner', 'member'] as const)(
    'keeps the API and gateway token for a %s bot that names no audience',
    async role => {
      mockUserRows.push(eligibleBot());
      mockMembershipRows.push(membership(role));
      const before = Date.now();

      const res = await POST(createRequest(validBody));

      expect(res.status).toBe(200);
      const { token, expiresAt } = (await res.json()) as { token: string; expiresAt: string };
      const claims = jwt.verify(token, 'bot-token-signing-secret') as jwt.JwtPayload;
      expect(claims).toMatchObject({
        kiloUserId: BOT_ID,
        aud: [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE],
        apiTokenPepper: 'pepper',
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        tokenSource: 'internal-bot',
        organizationId: ORG_ID,
        organizationRole: role,
      });
      expect(claims.exp! - claims.iat!).toBe(60 * 60);
      expect(new Date(expiresAt).getTime()).toBe(claims.exp! * 1000);
      expect(new Date(expiresAt).getTime() - before).toBeLessThanOrEqual(60 * 60 * 1000 + 1000);
      expect(isResourceTokenIssuanceEnabled).toHaveBeenCalledWith('internal-bot');

      const headers = new Headers({ authorization: `Bearer ${token}` });
      const api = await validateAuthorizationHeader(headers, {
        expectedAudience: KILO_API_AUDIENCE,
      });
      const gateway = await validateAuthorizationHeader(headers, {
        expectedAudience: KILO_GATEWAY_AUDIENCE,
      });
      expect(api.error).toBeUndefined();
      expect(gateway.error).toBeUndefined();
      expect(
        (await validateAuthorizationHeader(headers, { expectedAudience: 'unrelated-audience' }))
          .error
      ).toMatch(/^Invalid token/);
    }
  );

  it.each([
    [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE],
    [KILO_GATEWAY_AUDIENCE, KILO_API_AUDIENCE],
  ] as const)(
    'signs exactly the %s audience, which the %s and session-ingest verifiers refuse',
    async (audience, otherAudience) => {
      mockUserRows.push(eligibleBot());
      mockMembershipRows.push(membership('member'));

      const res = await POST(createRequest({ ...validBody, audience }));

      expect(res.status).toBe(200);
      const { token, expiresAt } = (await res.json()) as { token: string; expiresAt: string };
      const claims = jwt.verify(token, 'bot-token-signing-secret', {
        algorithms: ['HS256'],
      }) as jwt.JwtPayload;
      // One audience as a plain string: never an array, so no verifier can read a second one.
      expect(claims.aud).toBe(audience);
      expect(claims).toMatchObject({
        kiloUserId: BOT_ID,
        apiTokenPepper: 'pepper',
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        tokenSource: 'internal-bot',
        organizationId: ORG_ID,
        organizationRole: 'member',
      });
      expect(claims.exp! - claims.iat!).toBe(60 * 60);
      expect(new Date(expiresAt).getTime()).toBe(claims.exp! * 1000);

      const headers = new Headers({ authorization: `Bearer ${token}` });
      const accepted = await validateAuthorizationHeader(headers, { expectedAudience: audience });
      const refused = await validateAuthorizationHeader(headers, {
        expectedAudience: otherAudience,
      });
      expect(accepted.error).toBeUndefined();
      expect(refused.error).toMatch(/^Invalid token/);

      const secret = 'bot-token-signing-secret';
      await expect(
        verifyKiloTokenForResource(token, secret, { audience, mode: 'allow-legacy' })
      ).resolves.toMatchObject({ kiloUserId: BOT_ID });
      for (const refused of [otherAudience, SESSION_INGEST_AUDIENCE]) {
        await expect(
          verifyKiloTokenForResource(token, secret, { audience: refused, mode: 'allow-legacy' })
        ).rejects.toThrow('Unexpected token audience');
      }
    }
  );

  it.each([KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE])(
    'keeps the legacy token with no audience when %s is requested while the family flag is off',
    async audience => {
      mockConfig.modern = false;
      mockUserRows.push(eligibleBot());
      mockMembershipRows.push(membership('member'));

      const res = await POST(createRequest({ ...validBody, audience }));

      expect(res.status).toBe(200);
      const { token } = (await res.json()) as { token: string };
      const claims = jwt.verify(token, 'bot-token-signing-secret') as jwt.JwtPayload;
      expect(claims).toMatchObject({ kiloUserId: BOT_ID, tokenSource: 'internal-bot' });
      expect(claims).not.toHaveProperty('aud');
      expect(claims).not.toHaveProperty('tokenPurpose');
      expect(claims.exp! - claims.iat!).toBe(60 * 60);
    }
  );

  it('issues a one-hour legacy token while the family flag is off', async () => {
    mockConfig.modern = false;
    mockUserRows.push(eligibleBot());
    mockMembershipRows.push(membership('member'));

    const res = await POST(createRequest(validBody));

    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    const claims = jwt.verify(token, 'bot-token-signing-secret') as jwt.JwtPayload;
    expect(claims).toMatchObject({
      kiloUserId: BOT_ID,
      tokenSource: 'internal-bot',
      organizationId: ORG_ID,
      organizationRole: 'member',
    });
    expect(claims).not.toHaveProperty('aud');
    expect(claims.exp! - claims.iat!).toBe(60 * 60);
  });
});
