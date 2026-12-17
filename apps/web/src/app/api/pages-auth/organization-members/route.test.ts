import { NextRequest } from 'next/server';
import { captureMessage } from '@sentry/nextjs';
import { checkRateLimit } from '@vercel/firewall';
import type { Organization, User } from '@kilocode/db/schema';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  browserSsoProof,
  interactiveSsoProof,
  resolveEffectiveOrganizationSsoPolicy,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { __test__ as rateLimitTest } from '@/lib/auth/firewall-rate-limit';
import { createPagesAuthCode } from '@/lib/pages-auth/pages-auth-code';
import { createPagesMemberSearchProof } from '@/lib/pages-auth/pages-member-search-proof';
import {
  verifyServiceToken,
  webStsDeployment,
  type WebStsDeployment,
} from '@/lib/internal-api-auth';
import { POST } from './route';

jest.mock('@vercel/firewall');
jest.mock('@sentry/nextjs');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...(jest.requireActual(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  ) as object),
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
}));
jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: jest.fn(),
  verifyServiceToken: jest.fn(),
  internalMetadataUrl: (origin: string) =>
    `${origin}/.well-known/oauth-protected-resource/api/internal`,
}));

const mockCheckRateLimit = jest.mocked(checkRateLimit);
const mockCaptureMessage = jest.mocked(captureMessage);
const mockResolveEffectiveOrganizationSsoPolicy = jest.mocked(
  resolveEffectiveOrganizationSsoPolicy
);

/** The retired production deployment; no longer a client. */
const PAGES_RETIRED = 'pages';
const PAGES_DEV = 'pages-dev';
/** A bearer credential STS does not verify. */
const WRONG_BEARER = 'p'.repeat(40);
/** The scoped STS token the Pages workload mints for itself. */
const STS_BEARER = 'synthetic-sts-bearer';
const STS_DEPLOYMENT: WebStsDeployment = {
  environment: 'production',
  issuer: 'https://sts.test',
  origin: 'http://localhost:3000',
};
const STS_GRANT = {
  scope: 'web:pages-auth.organization-members.read',
  workload: 'pages-dev',
  caller: 'pages',
} as const;

/** Accepts only the scoped token, so a wrong bearer is the verifier's refusal. */
function acceptSts() {
  jest.mocked(webStsDeployment).mockResolvedValue(STS_DEPLOYMENT);
  jest.mocked(verifyServiceToken).mockImplementation(async request =>
    request.headers.get('authorization') === `Bearer ${STS_BEARER}`
      ? { ok: true, grant: STS_GRANT }
      : {
          ok: false,
          response: Response.json({ error: 'invalid_credential' }, { status: 401 }),
          status: 401,
          error: 'invalid_credential',
          reason: 'invalid',
        }
  );
}

function call(
  body: unknown,
  credential: string | null = STS_BEARER,
  extraHeaders: Record<string, string> = {}
) {
  return POST(
    new NextRequest('http://localhost:3000/api/pages-auth/organization-members', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        ...(credential === null ? {} : { Authorization: `Bearer ${credential}` }),
        ...extraHeaders,
      },
    })
  );
}

let organization: Organization;
let searcher: User;
let colleague: User;

async function searchBody(overrides: Record<string, unknown> = {}) {
  return {
    audience: PAGES_DEV,
    searcher_id: searcher.id,
    organization_id: organization.id,
    proof: await createPagesMemberSearchProof({ userId: searcher.id, audience: PAGES_DEV }),
    query: 'jes',
    ...overrides,
  };
}

function setMemberSearch(value: string | undefined) {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    PAGES_MEMBER_SEARCH_ENABLED: value,
  });
}

describe('POST /api/pages-auth/organization-members', () => {
  beforeAll(async () => {
    searcher = await insertTestUser({ google_user_name: 'Sam Searcher' });
    organization = await createOrganization(`Org ${crypto.randomUUID()}`, searcher.id);
    colleague = await insertTestUser({
      google_user_name: 'Jessica Alvarez',
      google_user_image_url: 'https://example.com/jessica.png',
    });
    await addUserToOrganization(organization.id, colleague.id, 'member');
  });

  beforeEach(() => {
    jest.clearAllMocks();
    acceptSts();
    rateLimitTest.resetReportThrottle();
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
    mockResolveEffectiveOrganizationSsoPolicy.mockImplementation(async organizationId => ({
      status: 'not_required',
      organizationId,
    }));
    setMemberSearch(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('answers 404 to every call while the setting is "false"', async () => {
    setMemberSearch('false');

    for (const [body, credential] of [
      [await searchBody(), STS_BEARER],
      [await searchBody(), null],
      ['not json', STS_BEARER],
    ] as const) {
      const response = await call(body, credential);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  test.each([undefined, '', 'true', 'FALSE', '0'])(
    'stays enabled when the setting is %j',
    async value => {
      setMemberSearch(value);

      const response = await call(await searchBody());
      expect(response.status).toBe(200);
    }
  );

  test('searches the organization for the person the proof names', async () => {
    const response = await call(await searchBody());

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      members: [
        { id: colleague.id, name: 'Jessica Alvarez', image_url: 'https://example.com/jessica.png' },
      ],
    });
  });

  test('resolves one member by id, or nobody', async () => {
    const { query: _query, ...rest } = await searchBody();

    const found = await call({ ...rest, member_id: colleague.id });
    expect(await found.json()).toEqual({
      members: [
        { id: colleague.id, name: 'Jessica Alvarez', image_url: 'https://example.com/jessica.png' },
      ],
    });

    const outsider = await insertTestUser({ google_user_name: 'Jessie Outside' });
    const missing = await call({ ...rest, member_id: outsider.id });
    expect(missing.status).toBe(200);
    expect(await missing.json()).toEqual({ members: [] });
  });

  test('never answers with an email address', async () => {
    const response = await call(await searchBody());
    const text = await response.text();

    expect(text).not.toContain('@');
    expect(text).not.toContain(colleague.google_user_email);
  });

  test.each([
    ['no body', 'not json'],
    ['a query and a member id', { member_id: 'someone' }],
    ['a one-character query', { query: ' j ' }],
    ['a 101-character query', { query: 'x'.repeat(101) }],
    ['an organization id that is not a uuid', { organization_id: 'org-1' }],
    ['an extra field', { email: 'x@example.com' }],
  ])('refuses %s with 400', async (_label, overrides) => {
    const response = await call(
      typeof overrides === 'string' ? overrides : await searchBody(overrides)
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
  });

  test.each([
    ['no credential', null, PAGES_DEV],
    ['the retired production deployment', STS_BEARER, PAGES_RETIRED],
    ['an unknown audience', STS_BEARER, 'pages-other'],
  ])(
    'refuses %s with 401 invalid_client before any rate limit',
    async (_label, credential, audience) => {
      const response = await call(await searchBody({ audience }), credential);

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_client' });
      expect(mockCheckRateLimit).not.toHaveBeenCalled();
    }
  );

  test('refuses a bearer STS does not verify before any rate limit', async () => {
    const response = await call(await searchBody(), WRONG_BEARER);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_credential' });
    expect(verifyServiceToken).toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  describe('pages-auth acceptance', () => {
    beforeEach(() => {
      jest.mocked(webStsDeployment).mockReset();
      jest.mocked(verifyServiceToken).mockReset();
      acceptSts();
    });

    test('accepts a scoped STS token for the members scope', async () => {
      const response = await call(await searchBody(), STS_BEARER);

      expect(response.status).toBe(200);
      expect(verifyServiceToken).toHaveBeenCalledWith(
        expect.anything(),
        STS_DEPLOYMENT,
        [
          expect.objectContaining({
            scope: 'web:pages-auth.organization-members.read',
            workload: 'pages-dev',
          }),
        ],
        expect.stringContaining('/.well-known/oauth-protected-resource/api/internal')
      );
    });

    test('fails closed with 503 when the STS deployment is not configured', async () => {
      jest.mocked(webStsDeployment).mockResolvedValue(undefined as never);

      const response = await call(await searchBody(), STS_BEARER);

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(mockCheckRateLimit).not.toHaveBeenCalled();
    });
  });

  test('refuses a proof for another person, another deployment, or another purpose', async () => {
    const proofs = [
      await createPagesMemberSearchProof({ userId: colleague.id, audience: PAGES_DEV }),
      await createPagesMemberSearchProof({ userId: searcher.id, audience: PAGES_RETIRED }),
      await createPagesAuthCode({
        userId: searcher.id,
        audience: PAGES_DEV,
        state: 'A'.repeat(43),
      }),
    ];

    for (const proof of proofs) {
      const response = await call(await searchBody({ proof }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_proof' });
    }
  });

  describe('organization SSO enforcement', () => {
    const requiredPolicy = (
      overrides: Partial<Extract<EffectiveOrganizationSsoPolicy, { status: 'required' }>> = {}
    ): EffectiveOrganizationSsoPolicy => ({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: ['example.test'],
      ...overrides,
    });

    test('refuses an SSO-required organization when the proof has no SSO provenance', async () => {
      mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce(requiredPolicy());

      const response = await call(await searchBody());

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'sso_required' });
      expect(response.headers.get('cache-control')).toBe('no-store');
    });

    test('refuses an SSO-required organization when the proof names another organization', async () => {
      mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce(
        requiredPolicy({ workosOrganizationId: 'org_workos_target' })
      );

      const response = await call(
        await searchBody({
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            ssoProof: interactiveSsoProof({
              amr: ['sso'],
              workosOrganizationId: 'org_workos_other',
            }),
          }),
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'sso_required' });
    });

    test('admits an SSO-required organization when the proof carries its provenance', async () => {
      mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce(
        requiredPolicy({ workosOrganizationId: 'org_workos_target' })
      );

      const response = await call(
        await searchBody({
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            ssoProof: browserSsoProof({ workosOrganizationId: 'org_workos_target' }),
          }),
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        members: [
          {
            id: colleague.id,
            name: 'Jessica Alvarez',
            image_url: 'https://example.com/jessica.png',
          },
        ],
      });
    });

    test('admits an organization inheriting an SSO parent policy through that parent provenance', async () => {
      mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce(
        requiredPolicy({
          source: 'direct_parent',
          sourceOrganizationId: 'parent-org-1',
        })
      );

      const response = await call(
        await searchBody({
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            ssoProof: browserSsoProof({ kiloSourceOrganizationId: 'parent-org-1' }),
          }),
        })
      );

      expect(response.status).toBe(200);
    });

    test('refuses a misconfigured organization policy', async () => {
      mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce({
        status: 'misconfigured',
        organizationId: organization.id,
        reason: 'ambiguous_domain',
      });

      const response = await call(await searchBody());

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'sso_required' });
    });

    test('fails closed with 503 and Retry-After when the policy lookup fails', async () => {
      mockResolveEffectiveOrganizationSsoPolicy.mockRejectedValueOnce(new Error('database down'));

      const response = await call(await searchBody());

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    });
  });

  test('refuses a searcher with no membership of their own', async () => {
    const kiloAdmin = await insertTestUser({ is_admin: true });

    const response = await call(
      await searchBody({
        searcher_id: kiloAdmin.id,
        proof: await createPagesMemberSearchProof({ userId: kiloAdmin.id, audience: PAGES_DEV }),
      })
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'not_a_member' });
  });

  test('counts per searcher on the deployment, then per deployment', async () => {
    await call(await searchBody());

    expect(mockCheckRateLimit.mock.calls).toEqual([
      [
        'pages-member-search-searcher',
        expect.objectContaining({ rateLimitKey: `${PAGES_DEV}:${searcher.id}` }),
      ],
      ['pages-member-search-deployment', expect.objectContaining({ rateLimitKey: PAGES_DEV })],
    ]);
  });

  test('a request the searcher limit refuses never spends the deployment budget', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({ rateLimited: true });

    const response = await call(await searchBody());

    expect(response.status).toBe(429);
    expect(mockCheckRateLimit.mock.calls.map(([id]) => id)).toEqual([
      'pages-member-search-searcher',
    ]);
  });

  test('answers 429 with Retry-After in whole seconds when either limit is exceeded', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({ rateLimited: true });
    const searcherLimited = await call(await searchBody());
    expect(searcherLimited.status).toBe(429);
    expect(searcherLimited.headers.get('retry-after')).toBe('60');
    expect(await searcherLimited.json()).toEqual({ error: 'RATE_LIMITED' });

    mockCheckRateLimit
      .mockResolvedValueOnce({ rateLimited: false })
      .mockResolvedValueOnce({ rateLimited: true });
    const deploymentLimited = await call(await searchBody());
    expect(deploymentLimited.status).toBe(429);
    expect(deploymentLimited.headers.get('retry-after')).toBe('60');
  });

  test('fails closed with 503 when a firewall rule is missing', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'not-found' });

    const response = await call(await searchBody());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
  });

  test('passes only routing headers to checkRateLimit without authorization, cookie, or request', async () => {
    const response = await call(await searchBody(), STS_BEARER, {
      host: 'app.kilo.ai',
      'x-real-ip': '203.0.113.15',
      'x-forwarded-for': '203.0.113.15, 10.0.0.2',
      cookie: 'session=secret-cookie',
    });

    expect(response.status).toBe(200);
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(2);
    for (const [, options] of mockCheckRateLimit.mock.calls) {
      expect(options).not.toHaveProperty('request');
      expect(options?.headers).toEqual({
        host: 'app.kilo.ai',
        'x-real-ip': '203.0.113.15',
        'x-forwarded-for': '203.0.113.15, 10.0.0.2',
      });
      expect(options?.headers).not.toHaveProperty('authorization');
      expect(options?.headers).not.toHaveProperty('cookie');
    }
  });

  test('fails closed with 503 and reports to Sentry when checkRateLimit throws', async () => {
    mockCheckRateLimit.mockRejectedValueOnce(
      new Error("Unexpected rate-limit API response status 'pages-member-search-searcher': 500")
    );

    const response = await call(await searchBody());

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'pages-member-search-searcher' request failed",
      { level: 'error', tags: { source: 'pages_member_search_searcher' } }
    );

    mockCheckRateLimit
      .mockResolvedValueOnce({ rateLimited: false })
      .mockRejectedValueOnce(new Error('network error'));

    const deploymentFailed = await call(await searchBody());

    expect(deploymentFailed.status).toBe(503);
    expect(deploymentFailed.headers.get('retry-after')).toBeNull();
    expect(await deploymentFailed.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'pages-member-search-deployment' request failed",
      { level: 'error', tags: { source: 'pages_member_search_deployment' } }
    );
  });

  test('fails closed with 503 without Retry-After when the firewall responds blocked', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({ rateLimited: true, error: 'blocked' });

    const response = await call(await searchBody());

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'pages-member-search-searcher' could not be evaluated",
      { level: 'error', tags: { source: 'pages_member_search_searcher' } }
    );
  });

  test('spends no rate limit on an invalid proof', async () => {
    const response = await call(await searchBody({ proof: 'forged.proof' }));

    expect(response.status).toBe(401);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });
});
