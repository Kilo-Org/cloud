import { NextRequest } from 'next/server';
import { captureMessage } from '@sentry/nextjs';
import { checkRateLimit } from '@vercel/firewall';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import {
  organization_sso_domains,
  organizations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as OrganizationSsoPolicy from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { readBoundedJson } from '@/lib/auth/bounded-json';
import type * as BoundedJson from '@/lib/auth/bounded-json';
import { __test__ as rateLimitTest } from '@/lib/auth/firewall-rate-limit';
import { createSignedToken } from '@/lib/signed-token';
import { createPagesAuthCode } from '@/lib/pages-auth/pages-auth-code';
import { createPagesMemberSearchProof } from '@/lib/pages-auth/pages-member-search-proof';
import type * as OrganizationMemberSearch from '@/lib/organizations/organization-member-search';
import {
  findOrganizationMembers,
  isDirectOrganizationMember,
} from '@/lib/organizations/organization-member-search';
import {
  verifyServiceToken,
  webStsDeployment,
  type WebStsDeployment,
} from '@/lib/internal-api-auth';
import { POST } from './route';

jest.mock('@vercel/firewall');
jest.mock('@sentry/nextjs');
jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: jest.fn(),
  verifyServiceToken: jest.fn(),
  internalMetadataUrl: (origin: string) =>
    `${origin}/.well-known/oauth-protected-resource/api/internal`,
}));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/user/domain-gates'),
  isUserBlacklistedByDomain: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<typeof OrganizationSsoPolicy>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return { ...actual, assertOrganizationSso: jest.fn(actual.assertOrganizationSso) };
});
jest.mock('@/lib/organizations/organization-member-search', () => {
  const actual = jest.requireActual<typeof OrganizationMemberSearch>(
    '@/lib/organizations/organization-member-search'
  );
  return {
    ...actual,
    findOrganizationMembers: jest.fn(actual.findOrganizationMembers),
    isDirectOrganizationMember: jest.fn(actual.isDirectOrganizationMember),
  };
});
jest.mock('@/lib/auth/bounded-json', () => {
  const actual = jest.requireActual<typeof BoundedJson>('@/lib/auth/bounded-json');
  return { ...actual, readBoundedJson: jest.fn(actual.readBoundedJson) };
});

const mockCheckRateLimit = jest.mocked(checkRateLimit);
const mockCaptureMessage = jest.mocked(captureMessage);
const mockIsUserBlacklistedByDomain = jest.mocked(isUserBlacklistedByDomain);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockFindOrganizationMembers = jest.mocked(findOrganizationMembers);
const mockIsDirectOrganizationMember = jest.mocked(isDirectOrganizationMember);
const mockReadBoundedJson = jest.mocked(readBoundedJson);

/** The production Pages deployment. */
const PAGES_PROD = 'pages';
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
  jest.mocked(verifyServiceToken).mockImplementation(async (request, _deployment, grants) =>
    request.headers.get('authorization') === `Bearer ${STS_BEARER}`
      ? { ok: true, grant: grants[0] ?? STS_GRANT }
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
  const audience = typeof overrides.audience === 'string' ? overrides.audience : PAGES_DEV;
  return {
    audience: PAGES_DEV,
    searcher_id: searcher.id,
    organization_id: organization.id,
    proof: await createPagesMemberSearchProof({ userId: searcher.id, audience }),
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

async function createSsoOrganization(
  ownerId: string,
  externalOrgId = `org_${crypto.randomUUID()}`
): Promise<{ organization: Organization; externalOrgId: string }> {
  const ssoOrganization = await createOrganization(`SSO ${crypto.randomUUID()}`, ownerId);
  await db.insert(organization_sso_domains).values({
    organization_id: ssoOrganization.id,
    domain: `sso-${crypto.randomUUID()}.example.test`,
  });
  await db
    .update(organizations)
    .set({ external_org_id: externalOrgId })
    .where(eq(organizations.id, ssoOrganization.id));
  return { organization: ssoOrganization, externalOrgId };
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
    mockIsUserBlacklistedByDomain.mockResolvedValue(false);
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
      [JSON.stringify({ oversized: 'x'.repeat(64 * 1024) }), STS_BEARER],
    ] as const) {
      const response = await call(body, credential);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    expect(verifyServiceToken).not.toHaveBeenCalled();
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

  test('looks up one member by exact email without echoing the address', async () => {
    const { query: _query, ...rest } = await searchBody();

    const found = await call({ ...rest, email: ` ${colleague.google_user_email.toUpperCase()} ` });
    expect(found.status).toBe(200);
    expect(found.headers.get('cache-control')).toBe('no-store');
    const text = await found.text();
    expect(text).not.toContain('@');
    expect(text).not.toContain(colleague.google_user_email);
    expect(JSON.parse(text)).toEqual({
      members: [
        { id: colleague.id, name: 'Jessica Alvarez', image_url: 'https://example.com/jessica.png' },
      ],
    });

    const outsider = await insertTestUser({ google_user_name: 'External Person' });
    const missing = await call({ ...rest, email: outsider.google_user_email });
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
    ['a query and an email', { email: 'x@example.com' }],
    ['a one-character query', { query: ' j ' }],
    ['a 101-character query', { query: 'x'.repeat(101) }],
    ['an organization id that is not a uuid', { organization_id: 'org-1' }],
    ['an extra field', { extra: 'x' }],
  ])('refuses %s with 400', async (_label, overrides) => {
    const response = await call(
      typeof overrides === 'string' ? overrides : await searchBody(overrides)
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
  });

  test('refuses an oversized JSON body with 413 before authenticating the caller', async () => {
    const response = await call(
      JSON.stringify({ ...(await searchBody()), ignored: 'x'.repeat(64 * 1024) })
    );

    expect(response.status).toBe(413);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(verifyServiceToken).not.toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  test('refuses a declared Content-Length above 64 KiB with 413', async () => {
    const response = await POST(
      new NextRequest('https://example.test/api/pages-auth/organization-members', {
        method: 'POST',
        body: JSON.stringify(await searchBody()),
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(64 * 1024 + 1),
          Authorization: `Bearer ${STS_BEARER}`,
        },
      })
    );

    expect(response.status).toBe(413);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(verifyServiceToken).not.toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  test('refuses a chunked oversized stream with 413 and cancels it early', async () => {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(32 * 1024).fill(0x78));
      },
      cancel() {
        cancelled = true;
      },
    });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body,
      duplex: 'half',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${STS_BEARER}`,
      },
    };

    const response = await POST(
      new Request('https://example.test/api/pages-auth/organization-members', init)
    );

    expect(response.status).toBe(413);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(4);
    expect(verifyServiceToken).not.toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  test('refuses an unreadable stream with 400', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('stream failed'));
      },
    });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body,
      duplex: 'half',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${STS_BEARER}`,
      },
    };

    const response = await POST(
      new Request('https://example.test/api/pages-auth/organization-members', init)
    );

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(verifyServiceToken).not.toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  test('rethrows unexpected body read failures', async () => {
    mockReadBoundedJson.mockRejectedValueOnce(new Error('body read failed'));

    await expect(call(await searchBody())).rejects.toThrow('body read failed');
    expect(verifyServiceToken).not.toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  test.each(['not-an-email', 'user@localhost', 'a b@example.com'])(
    'refuses malformed email %j with 400',
    async email => {
      const { query: _query, ...rest } = await searchBody();
      const response = await call({ ...rest, email });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
  );

  test.each([
    ['no credential', null, PAGES_DEV],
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
        expect.stringContaining('/.well-known/oauth-protected-resource/api/pages-auth')
      );
    });

    test('accepts a scoped STS token for the production Pages deployment workload', async () => {
      const response = await call(await searchBody({ audience: PAGES_PROD }), STS_BEARER);

      expect(response.status).toBe(200);
      expect(verifyServiceToken).toHaveBeenCalledWith(
        expect.anything(),
        STS_DEPLOYMENT,
        [
          expect.objectContaining({
            scope: 'web:pages-auth.organization-members.read',
            workload: 'pages',
          }),
        ],
        expect.stringContaining('/.well-known/oauth-protected-resource/api/pages-auth')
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
      await createPagesMemberSearchProof({ userId: searcher.id, audience: PAGES_PROD }),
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

  test('refuses a missing or blocked searcher with 403 account_unavailable', async () => {
    const missingId = `missing-${crypto.randomUUID()}`;
    const missing = await call(
      await searchBody({
        searcher_id: missingId,
        proof: await createPagesMemberSearchProof({ userId: missingId, audience: PAGES_DEV }),
      })
    );

    const blocked = await insertTestUser({
      blocked_reason: 'abuse',
      google_user_name: 'Blake Blocked',
    });
    const blockedOrganization = await createOrganization(
      `Blocked ${crypto.randomUUID()}`,
      blocked.id
    );
    const blockedResponse = await call(
      await searchBody({
        searcher_id: blocked.id,
        organization_id: blockedOrganization.id,
        proof: await createPagesMemberSearchProof({ userId: blocked.id, audience: PAGES_DEV }),
      })
    );

    for (const response of [missing, blockedResponse]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'account_unavailable' });
    }
  });

  test('refuses a domain-blacklisted searcher with 403 account_unavailable', async () => {
    mockIsUserBlacklistedByDomain.mockResolvedValueOnce(true);

    const response = await call(await searchBody());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'account_unavailable' });
    expect(mockIsUserBlacklistedByDomain).toHaveBeenCalledWith(
      expect.objectContaining({ id: searcher.id })
    );
  });

  test('rethrows a rejected searcher domain lookup instead of allowing the search', async () => {
    mockIsUserBlacklistedByDomain.mockRejectedValueOnce(new Error('domain lookup exploded'));

    await expect(call(await searchBody())).rejects.toThrow('domain lookup exploded');
  });

  test('returns account_unavailable ahead of a concurrently rejecting member lookup', async () => {
    mockIsUserBlacklistedByDomain.mockResolvedValueOnce(true);
    mockFindOrganizationMembers.mockRejectedValueOnce(new Error('member lookup exploded'));

    const response = await call(await searchBody());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'account_unavailable' });
  });

  describe('organization SSO policy', () => {
    test('admits a UTS proof whose amr records SSO without an sso_org claim', async () => {
      const { organization: ssoOrganization } = await createSsoOrganization(searcher.id);

      const response = await call(
        await searchBody({
          organization_id: ssoOrganization.id,
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            browserSso: { amr: ['sso'] },
          }),
        })
      );

      expect(response.status).toBe(200);
      expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
        {
          userBearerFamily: 'uts',
          utsInteractiveSso: { amr: ['sso'] },
        },
        ssoOrganization.id
      );
    });

    test('refuses a UTS proof whose amr does not record SSO', async () => {
      const { organization: ssoOrganization } = await createSsoOrganization(searcher.id);

      const response = await call(
        await searchBody({
          organization_id: ssoOrganization.id,
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            browserSso: { amr: ['oauth'] },
          }),
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'sso_required' });
    });

    test('refuses a non-SSO proof for an SSO-required organization with 403 sso_required', async () => {
      const { organization: ssoOrganization } = await createSsoOrganization(searcher.id);

      const response = await call(await searchBody({ organization_id: ssoOrganization.id }));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'sso_required' });
    });

    test('admits a proof signed through the organization WorkOS authority', async () => {
      const { organization: ssoOrganization, externalOrgId } = await createSsoOrganization(
        searcher.id
      );

      const response = await call(
        await searchBody({
          organization_id: ssoOrganization.id,
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            browserSso: { workosOrganizationId: externalOrgId },
          }),
        })
      );

      expect(response.status).toBe(200);
      expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
        { browserSso: { workosOrganizationId: externalOrgId } },
        ssoOrganization.id
      );
    });

    test('admits a proof signed through the organization Kilo authority', async () => {
      const { organization: ssoOrganization } = await createSsoOrganization(searcher.id);

      const response = await call(
        await searchBody({
          organization_id: ssoOrganization.id,
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            browserSso: { ssoOrganizationId: ssoOrganization.id },
          }),
        })
      );

      expect(response.status).toBe(200);
    });

    test('refuses a proof signed through another SSO organization with 403 sso_required', async () => {
      const { organization: ssoOrganization } = await createSsoOrganization(searcher.id);

      const response = await call(
        await searchBody({
          organization_id: ssoOrganization.id,
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            browserSso: { workosOrganizationId: `org_other_${crypto.randomUUID()}` },
          }),
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'sso_required' });
    });

    test('applies the SSO policy inherited from a direct parent organization', async () => {
      const parentOwner = await insertTestUser({ google_user_name: 'Pat Parent' });
      const { organization: parent, externalOrgId } = await createSsoOrganization(parentOwner.id);
      const child = await createOrganization(`Child ${crypto.randomUUID()}`, searcher.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      const refused = await call(await searchBody({ organization_id: child.id }));
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: 'sso_required' });

      const admitted = await call(
        await searchBody({
          organization_id: child.id,
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            browserSso: { workosOrganizationId: externalOrgId },
          }),
        })
      );
      expect(admitted.status).toBe(200);
    });

    test('refuses a non-member with not_a_member even when concurrently reading its SSO policy refuses', async () => {
      const { organization: ssoOrganization } = await createSsoOrganization(searcher.id);
      const outsider = await insertTestUser({ google_user_name: 'Olivia Outsider' });

      const response = await call(
        await searchBody({
          searcher_id: outsider.id,
          organization_id: ssoOrganization.id,
          proof: await createPagesMemberSearchProof({
            userId: outsider.id,
            audience: PAGES_DEV,
          }),
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'not_a_member' });
      expect(mockAssertOrganizationSso).toHaveBeenCalled();
    });

    test('refuses a non-member with not_a_member ahead of temporarily_unavailable SSO policy', async () => {
      const outsider = await insertTestUser({ google_user_name: 'Tina Outsider' });
      mockAssertOrganizationSso.mockRejectedValueOnce(
        new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Organization SSO policy is unavailable',
        })
      );

      const response = await call(
        await searchBody({
          searcher_id: outsider.id,
          proof: await createPagesMemberSearchProof({
            userId: outsider.id,
            audience: PAGES_DEV,
          }),
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'not_a_member' });
    });

    test('returns account_unavailable ahead of membership and SSO refusals', async () => {
      const outsider = await insertTestUser({ google_user_name: 'Uma Outsider' });
      mockIsUserBlacklistedByDomain.mockResolvedValueOnce(true);
      mockAssertOrganizationSso.mockRejectedValueOnce(
        new TRPCError({ code: 'FORBIDDEN', message: 'SSO required' })
      );

      const response = await call(
        await searchBody({
          searcher_id: outsider.id,
          proof: await createPagesMemberSearchProof({
            userId: outsider.id,
            audience: PAGES_DEV,
          }),
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'account_unavailable' });
    });

    test('rethrows an unexpected SSO policy error after higher-precedence checks pass', async () => {
      mockAssertOrganizationSso.mockRejectedValueOnce(new Error('sso lookup exploded'));

      await expect(call(await searchBody())).rejects.toThrow('sso lookup exploded');
    });

    test('admits a legacy proof in a non-SSO organization', async () => {
      const legacyProof = await createSignedToken({
        purpose: 'pages-member-search',
        userId: searcher.id,
        audience: PAGES_DEV,
      });

      const response = await call(await searchBody({ proof: legacyProof }));

      expect(response.status).toBe(200);
    });

    test('canonicalizes the organization id before enforcing SSO policy', async () => {
      const { organization: ssoOrganization, externalOrgId } = await createSsoOrganization(
        searcher.id
      );

      const response = await call(
        await searchBody({
          organization_id: ssoOrganization.id.toUpperCase(),
          proof: await createPagesMemberSearchProof({
            userId: searcher.id,
            audience: PAGES_DEV,
            browserSso: { workosOrganizationId: externalOrgId },
          }),
        })
      );

      expect(response.status).toBe(200);
      expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
        { browserSso: { workosOrganizationId: externalOrgId } },
        ssoOrganization.id
      );
    });

    test('fails closed with 503 temporarily_unavailable when the SSO policy cannot be read', async () => {
      mockAssertOrganizationSso.mockRejectedValueOnce(
        new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Organization SSO policy is unavailable',
        })
      );

      const response = await call(await searchBody());

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    });
  });

  test('starts searcher, SSO, and member lookups concurrently and checks membership once', async () => {
    const calls: string[] = [];
    let ssoStarted = false;
    let membersStarted = false;
    mockAssertOrganizationSso.mockImplementationOnce(async () => {
      ssoStarted = true;
      calls.push('sso');
    });
    mockFindOrganizationMembers.mockImplementationOnce(async () => {
      membersStarted = true;
      calls.push('members');
      return [];
    });
    mockIsUserBlacklistedByDomain.mockImplementationOnce(async () => {
      expect(ssoStarted).toBe(true);
      expect(membersStarted).toBe(true);
      calls.push('blacklist');
      return false;
    });

    const response = await call(await searchBody());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ members: [] });
    expect(calls.slice(0, 2).sort()).toEqual(['members', 'sso']);
    expect(calls).toContain('blacklist');
    expect(mockFindOrganizationMembers).toHaveBeenCalledTimes(1);
    expect(mockIsDirectOrganizationMember).not.toHaveBeenCalled();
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
