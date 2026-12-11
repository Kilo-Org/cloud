import { NextRequest } from 'next/server';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import {
  JWKS_PATH,
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  STS_WEB_MCP_CATALOG_TOKEN_MINT,
} from '@kilocode/sts-contracts';
import type * as StsContracts from '@kilocode/sts-contracts';
import type * as WebConstants from '@kilocode/web-shared/lib/constants';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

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

beforeEach(() => {
  process.env = { ...originalEnv };
  delete process.env.MCP_CATALOG_TOKEN_RECEIVER_AUTH;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  process.env.MCP_CATALOG_TOKEN_SECRET = 'catalog-secret';
});

afterEach(() => {
  process.env = originalEnv;
});

const mockRows: unknown[] = [];
const mockMembershipRows: unknown[] = [];
let mockSelectCallCount = 0;
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => {
      const callIndex = mockSelectCallCount++;
      return {
        from: () => ({
          where: () => ({
            limit: () => Promise.resolve(callIndex === 0 ? mockRows : mockMembershipRows),
          }),
        }),
      };
    },
  },
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: jest.fn(async () => 'minted-token'),
}));

const mockGetBenchmarkConfig = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client', () => ({
  getBenchmarkConfig: () => mockGetBenchmarkConfig(),
}));

import { POST } from './route';

const mockGenerateApiToken = jest.mocked(generateApiToken);

function createRequest(headers: Record<string, string> = {}) {
  return new NextRequest('http://localhost:3000/api/internal/mcp-catalog/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
  });
}

// A saved config with no user/org override, which is what the benchmark runner
// falls back to the contracts defaults from.
function noIdentityOverride() {
  mockGetBenchmarkConfig.mockResolvedValue({ status: 200, body: { config: null } });
}

function eligibleAccount(overrides: Record<string, unknown> = {}) {
  return {
    id: DEFAULT_BENCHMARK_USER_ID,
    is_bot: true,
    api_token_pepper: 'pepper',
    blocked_at: null,
    blocked_reason: null,
    ...overrides,
  };
}

describe('POST /api/internal/mcp-catalog/token', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRows.length = 0;
    mockMembershipRows.length = 0;
    mockSelectCallCount = 0;
    noIdentityOverride();
  });

  it('returns 401 without the bearer secret', async () => {
    mockRows.push({ id: DEFAULT_BENCHMARK_USER_ID, api_token_pepper: 'pepper' });
    const res = await POST(createRequest());
    expect(res.status).toBe(401);
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('returns 401 with the wrong bearer secret', async () => {
    const res = await POST(createRequest({ authorization: 'Bearer wrong' }));
    expect(res.status).toBe(401);
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  describe('catalog service-token admission', () => {
    const work: { audience: string; scope: string } = STS_WEB_MCP_CATALOG_TOKEN_MINT;
    const callers = [
      'ci-cloud-catalog-merge',
      'ci-kilo-app-release-notes',
      'ci-kilo-app-changelog-history',
    ];
    const kid = 'catalog-mint-fixture';
    let signingKey: CryptoKey;
    let restoreFetch: () => void;

    beforeAll(async () => {
      const keys = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
      signingKey = keys.privateKey;
      const jwk = { ...(await exportJWK(keys.publicKey)), kid, alg: 'EdDSA' };
      const fetchStub = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
        const url = input instanceof Request ? input.url : String(input);
        if (
          url !== `${LOCAL_STS_ISSUER}${JWKS_PATH}` &&
          url !== `${STS_ISSUERS.production}${JWKS_PATH}`
        )
          throw new Error('Unexpected test fetch');
        return Response.json({ keys: [jwk] });
      });
      restoreFetch = () => fetchStub.mockRestore();
    });

    afterAll(() => restoreFetch());

    async function bearer({
      workload = callers[0],
      scope = work.scope,
      audience = work.audience,
      issuer = LOCAL_STS_ISSUER as string,
      environment = 'development',
      expiresIn = 60,
      key = signingKey,
    } = {}) {
      const now = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({
        client_id: workload,
        req: workload,
        env: environment,
        scope,
      })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
        .setIssuer(issuer)
        .setSubject(`service:${workload}`)
        .setAudience(audience)
        .setJti(crypto.randomUUID())
        .setIssuedAt(now - 180)
        .setExpirationTime(now + expiresIn)
        .sign(key);
      return { authorization: `Bearer ${token}` };
    }

    it('leaves STS off by default and does not reach account lookup', async () => {
      const res = await POST(createRequest(await bearer()));
      expect(res.status).toBe(401);
      expect(mockGetBenchmarkConfig).not.toHaveBeenCalled();
    });

    it.each([...callers, 'legacy'])(
      'preserves the mint contract in dual mode for %s',
      async caller => {
        process.env.MCP_CATALOG_TOKEN_RECEIVER_AUTH = 'dual';
        const user = eligibleAccount();
        mockRows.push(user);
        mockMembershipRows.push({ role: 'member' });
        const headers =
          caller === 'legacy'
            ? { authorization: 'Bearer catalog-secret' }
            : await bearer({ workload: caller });
        const response = await POST(createRequest(headers));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          token: 'minted-token',
          userId: DEFAULT_BENCHMARK_USER_ID,
          organizationId: DEFAULT_BENCHMARK_ORG_ID,
        });
        expect(mockGenerateApiToken).toHaveBeenCalledWith(
          user,
          {
            tokenSource: 'mcp-catalog',
            organizationId: DEFAULT_BENCHMARK_ORG_ID,
            organizationRole: 'member',
          },
          { expiresIn: 3600 }
        );
      }
    );

    it.each([
      ['wrong workload', { workload: 'ci-deploy-cloud-mcp-catalog' }, 403],
      ['wrong scope', { scope: 'web:sts.canary' }, 403],
      ['wrong audience', { audience: 'bouncer' }, 403],
      ['wrong issuer', { issuer: STS_ISSUERS.production }, 401],
      ['wrong environment', { environment: 'production' }, 401],
      ['expired', { expiresIn: -120 }, 401],
    ] as const)('refuses %s before account lookup', async (_test, claims, status) => {
      process.env.MCP_CATALOG_TOKEN_RECEIVER_AUTH = 'dual';
      const res = await POST(
        createRequest({
          ...(await bearer(claims)),
          'x-kilo-caller': callers[0],
        })
      );
      expect(res.status).toBe(status);
      expect(mockGetBenchmarkConfig).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });

    it('refuses a forged signature and mixed credentials before account lookup', async () => {
      process.env.MCP_CATALOG_TOKEN_RECEIVER_AUTH = 'dual';
      const forged = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
      const res = await POST(createRequest(await bearer({ key: forged.privateKey })));
      expect(res.status).toBe(401);
      const mixed = await POST(
        createRequest({
          ...(await bearer()),
          'x-internal-api-key': 'catalog-secret',
        })
      );
      expect(mixed.status).toBe(400);
      expect(mockGetBenchmarkConfig).not.toHaveBeenCalled();
    });

    it('under sts never reads the shared secret, including when presented with it', async () => {
      process.env.MCP_CATALOG_TOKEN_RECEIVER_AUTH = 'sts';
      const previousRead = globalThis.__kilocodeServerSecretRead;
      const read = jest.fn(async () => 'catalog-secret');
      installServerSecretRead(read);
      try {
        const legacy = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));
        expect(legacy.status).toBe(401);
        expect(mockGetBenchmarkConfig).not.toHaveBeenCalled();
        mockRows.push(eligibleAccount());
        mockMembershipRows.push({ role: 'member' });
        const sts = await POST(createRequest(await bearer()));
        expect(sts.status).toBe(200);
        expect(read).not.toHaveBeenCalled();
      } finally {
        globalThis.__kilocodeServerSecretRead = previousRead;
      }
    });

    it('refuses the shared secret on the production target whatever the switch says', async () => {
      process.env.VERCEL_ENV = 'production';
      process.env.VERCEL_TARGET_ENV = 'production';
      process.env.MCP_CATALOG_TOKEN_RECEIVER_AUTH = 'dual';
      const previousRead = globalThis.__kilocodeServerSecretRead;
      const read = jest.fn(async () => 'catalog-secret');
      installServerSecretRead(read);
      try {
        const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));
        expect(res.status).toBe(401);
        expect(read).not.toHaveBeenCalled();
        expect(mockGetBenchmarkConfig).not.toHaveBeenCalled();
        expect(mockGenerateApiToken).not.toHaveBeenCalled();
      } finally {
        globalThis.__kilocodeServerSecretRead = previousRead;
      }
    });

    it.each(callers)('admits %s on the production target with the switch on dual', async caller => {
      process.env.VERCEL_ENV = 'production';
      process.env.VERCEL_TARGET_ENV = 'production';
      process.env.MCP_CATALOG_TOKEN_RECEIVER_AUTH = 'dual';
      mockRows.push(eligibleAccount());
      mockMembershipRows.push({ role: 'member' });

      const response = await POST(
        createRequest(
          await bearer({
            workload: caller,
            issuer: STS_ISSUERS.production,
            environment: 'production',
          })
        )
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        token: 'minted-token',
        userId: DEFAULT_BENCHMARK_USER_ID,
        organizationId: DEFAULT_BENCHMARK_ORG_ID,
      });
    });
  });

  it('returns 404 when the benchmark service account does not exist', async () => {
    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));
    expect(res.status).toBe(404);
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('returns 404 when the benchmark organization membership is missing', async () => {
    mockRows.push(eligibleAccount());
    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));
    expect(res.status).toBe(404);
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  // The default account does not exist in production, so falling back on a
  // worker error would report the missing-user symptom instead of the real
  // cause, which is exactly the bug this route fixes.
  it('returns 502, not a default-user 404, when the benchmark worker errors', async () => {
    mockGetBenchmarkConfig.mockResolvedValue({
      status: 500,
      body: { error: 'Auto routing benchmark worker is not configured' },
    });

    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));

    expect(res.status).toBe(502);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain('Auto routing benchmark worker is not configured');
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('returns 502 when the benchmark worker is unreachable', async () => {
    mockGetBenchmarkConfig.mockRejectedValue(new Error('fetch failed'));

    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));

    expect(res.status).toBe(502);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain('unreachable');
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  // The token carries the account's pepper and organization claims, so the mint
  // holds the identity to the internal-bot rules instead of minting for whatever
  // the worker config names.
  it.each([
    ['is_bot is false', { is_bot: false }, 'not a bot user'],
    ['blocked_at is set', { blocked_at: '2026-10-01T00:00:00.000Z' }, 'blocked'],
    ['blocked_reason is set', { blocked_reason: 'manual block' }, 'blocked'],
    ['the pepper is empty', { api_token_pepper: '  ' }, 'no API token pepper'],
    ['the pepper is null', { api_token_pepper: null }, 'no API token pepper'],
  ])('returns 403 when %s', async (_label, overrides, message) => {
    mockRows.push(eligibleAccount(overrides));
    mockMembershipRows.push({ role: 'owner' });

    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));

    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain(message);
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it.each(['billing_manager', 'admin'])('returns 403 for the %s organization role', async role => {
    mockRows.push(eligibleAccount());
    mockMembershipRows.push({ role });

    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));

    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain('organization role is not supported');
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('mints a 1h benchmarking token scoped to the benchmark organization', async () => {
    const user = eligibleAccount();
    mockRows.push(user);
    mockMembershipRows.push({ role: 'owner' });

    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      token: string;
      userId: string;
      organizationId: string;
      expiresAt: string;
    };
    expect(json.token).toBe('minted-token');
    expect(json.userId).toBe(DEFAULT_BENCHMARK_USER_ID);
    expect(json.organizationId).toBe(DEFAULT_BENCHMARK_ORG_ID);
    expect(typeof json.expiresAt).toBe('string');
    expect(mockGenerateApiToken).toHaveBeenCalledWith(
      user,
      {
        tokenSource: 'mcp-catalog',
        organizationId: DEFAULT_BENCHMARK_ORG_ID,
        organizationRole: 'owner',
      },
      { expiresIn: 60 * 60 }
    );
  });

  // The mint must follow the benchmark worker's configured identity instead
  // of a hardcoded one.
  it('mints for the configured benchmark identity, not the contracts default', async () => {
    const userId = 'bot-internal-catalog';
    const organizationId = '9d278969-0000-0000-0000-000000000000';
    mockGetBenchmarkConfig.mockResolvedValue({
      status: 200,
      body: {
        config: {
          benchmarkUserId: userId,
          benchmarkOrgId: organizationId,
        },
      },
    });
    mockRows.push(eligibleAccount({ id: userId }));
    mockMembershipRows.push({ role: 'member' });

    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));

    expect(res.status).toBe(200);
    const json = (await res.json()) as { userId: string; organizationId: string };
    expect(json.userId).toBe(userId);
    expect(json.organizationId).toBe(organizationId);
    expect(mockGenerateApiToken).toHaveBeenCalledWith(
      eligibleAccount({ id: userId }),
      {
        tokenSource: 'mcp-catalog',
        organizationId,
        organizationRole: 'member',
      },
      { expiresIn: 60 * 60 }
    );
  });

  it('refuses a configured identity that is not an internal bot', async () => {
    mockGetBenchmarkConfig.mockResolvedValue({
      status: 200,
      body: { config: { benchmarkUserId: 'human-user', benchmarkOrgId: null } },
    });
    mockRows.push({ id: 'human-user', api_token_pepper: 'pepper' });
    mockMembershipRows.push({ role: 'owner' });

    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toEqual({
      error: expect.stringContaining('is not an internal bot user'),
    });
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('falls back to the contracts defaults when the benchmark config is null', async () => {
    mockGetBenchmarkConfig.mockResolvedValue({ status: 200, body: { config: null } });
    mockRows.push(eligibleAccount());
    mockMembershipRows.push({ role: 'owner' });

    const res = await POST(createRequest({ authorization: 'Bearer catalog-secret' }));

    expect(res.status).toBe(200);
    const json = (await res.json()) as { organizationId: string };
    expect(json.organizationId).toBe(DEFAULT_BENCHMARK_ORG_ID);
  });
});
