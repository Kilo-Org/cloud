import { NextRequest } from 'next/server';
import { checkRateLimit } from '@vercel/firewall';
import type { Organization, User } from '@kilocode/db/schema';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { __test__ as rateLimitTest } from '@/lib/auth/firewall-rate-limit';
import { createPagesAuthCode } from '@/lib/pages-auth/pages-auth-code';
import { createPagesMemberSearchProof } from '@/lib/pages-auth/pages-member-search-proof';
import { POST } from './route';

jest.mock('@vercel/firewall');

const mockCheckRateLimit = jest.mocked(checkRateLimit);

/** The retired production deployment; no longer a client. */
const PAGES_RETIRED = 'pages';
const PAGES_DEV = 'pages-dev';
/** The retired production secret, kept configured to prove it buys nothing. */
const SECRET = 'p'.repeat(40);
/** The configured pages-dev deployment secret. */
const DEV_SECRET = 'd'.repeat(40);

function call(body: unknown, secret: string | null = DEV_SECRET) {
  return POST(
    new NextRequest('http://localhost:3000/api/pages-auth/organization-members', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        ...(secret === null ? {} : { Authorization: `Bearer ${secret}` }),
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
    PAGES_DEV_AUTH_SECRET: DEV_SECRET,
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
    rateLimitTest.resetReportThrottle();
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
    setMemberSearch('true');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each([undefined, '', 'false', 'TRUE', '1'])(
    'answers 404 to every call while the setting is %j',
    async value => {
      setMemberSearch(value);

      for (const [body, secret] of [
        [await searchBody(), DEV_SECRET],
        [await searchBody(), null],
        ['not json', DEV_SECRET],
      ] as const) {
        const response = await call(body, secret);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'not_found' });
      }
      expect(mockCheckRateLimit).not.toHaveBeenCalled();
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
    ['no secret', null, PAGES_DEV],
    ['a wrong secret', 'w'.repeat(40), PAGES_DEV],
    ['the retired production secret', SECRET, PAGES_DEV],
    ['the retired production deployment', DEV_SECRET, PAGES_RETIRED],
    ['an unknown audience', DEV_SECRET, 'pages-other'],
  ])(
    'refuses %s with 401 invalid_client before any rate limit',
    async (_label, secret, audience) => {
      const response = await call(await searchBody({ audience }), secret);

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_client' });
      expect(mockCheckRateLimit).not.toHaveBeenCalled();
    }
  );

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

  test('spends no rate limit on an invalid proof', async () => {
    const response = await call(await searchBody({ proof: 'forged.proof' }));

    expect(response.status).toBe(401);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });
});
