import { NextRequest } from 'next/server';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { captureException } from '@sentry/nextjs';
import {
  buildModernKiloTokenPayload,
  verifyKiloTokenForPolicy,
} from '@kilocode/worker-utils/kilo-token-policy';
import type * as KiloTokenPolicy from '@kilocode/worker-utils/kilo-token-policy';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { StsSecretReadConfigError } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import {
  profileOrganizationsFromRows,
  readProfileOrganizationRows,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { resolveEffectiveOrganizationSsoPolicies } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import {
  utsEnvironmentTransport,
  type UtsEnvironmentTransportConfig,
} from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  createUtsFixture,
  emptyRevocationList,
  type UtsFixture,
  type UtsFixtureFeed,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { createDeviceAuthViewerToken } from '@/lib/device-auth/device-auth-viewer-token';
import {
  verifyServiceToken,
  webStsDeployment,
  type WebStsDeployment,
} from '@/lib/internal-api-auth';
import { createPagesAuthCode } from '@/lib/pages-auth/pages-auth-code';
import {
  isPagesMemberSearchProofFor,
  verifyPagesMemberSearchProof,
} from '@/lib/pages-auth/pages-member-search-proof';
import {
  loadHasActiveKiloPass,
  PAGES_KILO_PASS_PAGE_LIMIT,
  PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT,
} from '@/lib/pages-auth/pages-auth-quota';
import { getUserAuthProviders, readAccountMailboxProofQuarantine } from '@/lib/user';
import { POST } from './route';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  readNextAuthSecret: jest.fn(),
}));

jest.mock('@kilocode/worker-utils/kilo-token-policy', () => {
  const actual = jest.requireActual<typeof KiloTokenPolicy>(
    '@kilocode/worker-utils/kilo-token-policy'
  );
  return {
    ...actual,
    verifyKiloTokenForPolicy: jest.fn(actual.verifyKiloTokenForPolicy),
  };
});

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/domain-gates'),
  isUserBlacklistedByDomain: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  profileOrganizationsFromRows: jest.fn(),
  readProfileOrganizationRows: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicies: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/uts-environment-transport', () => ({
  utsEnvironmentTransport: jest.fn(),
}));

jest.mock('@/lib/user', () => ({
  getUserAuthProviders: jest.fn(),
  readAccountMailboxProofQuarantine: jest.fn(),
}));

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: jest.fn(),
  verifyServiceToken: jest.fn(),
  internalMetadataUrl: (origin: string) =>
    `${origin}/.well-known/oauth-protected-resource/api/internal`,
}));

jest.mock('@/lib/pages-auth/pages-auth-quota', () => ({
  ...jest.requireActual('@/lib/pages-auth/pages-auth-quota'),
  loadHasActiveKiloPass: jest.fn(),
}));

const mockedFindUserById = jest.mocked(findUserById);
const mockedGetUserAuthProviders = jest.mocked(getUserAuthProviders);
const mockedReadAccountMailboxProofQuarantine = jest.mocked(readAccountMailboxProofQuarantine);
const mockedIsUserBlacklistedByDomain = jest.mocked(isUserBlacklistedByDomain);
const mockedReadProfileOrganizationRows = jest.mocked(readProfileOrganizationRows);
const mockedProfileOrganizationsFromRows = jest.mocked(profileOrganizationsFromRows);
const mockedResolveEffectiveOrganizationSsoPolicies = jest.mocked(
  resolveEffectiveOrganizationSsoPolicies
);
const mockedLoadHasActiveKiloPass = jest.mocked(loadHasActiveKiloPass);
const mockedReadNextAuthSecret = jest.mocked(readNextAuthSecret);
const mockedVerifyKiloTokenForPolicy = jest.mocked(verifyKiloTokenForPolicy);
const mockedCaptureException = jest.mocked(captureException);

const NEXTAUTH_TEST_SECRET = 'synthetic-pages-auth-exchange-secret';
const NOW = new Date('2026-03-01T12:00:00.000Z');
/** The production Pages deployment. */
const PAGES_PROD = 'pages';
const PAGES_PROD_ORIGIN = 'https://pages.kiloapps.io';
const PAGES_DEV = 'pages-dev';
const PAGES_DEV_SCOPE = 'pages-dev:tools.use';
const SESSION_ID = '22e88d44-944f-40ff-ad96-1effbeeecd25';
const mockUtsTransport = jest.mocked(utsEnvironmentTransport);
/** The retired production secret, kept configured to prove it buys nothing. */
const RETIRED_SECRET = 'p'.repeat(40);
/** A bearer credential STS does not verify. */
const WRONG_BEARER = 'q'.repeat(40);
/** The scoped STS token the Pages workload mints for itself. */
const STS_BEARER = 'synthetic-sts-bearer';
const STATE = 'S'.repeat(43);
const organizations = [{ id: 'org-1', name: 'Kilo', role: 'member' }];
const ssoOrganizations = [
  { id: 'org-1', name: 'Kilo', role: 'member' },
  { id: 'org-2', name: 'Acme', role: 'member' },
];

function profileRow(
  organizationId: string,
  {
    freeTrialEndAt = '2026-03-15T00:00:00.000Z',
    requireSeats = true,
    latestSeatPurchaseStatus = null,
  }: {
    freeTrialEndAt?: string | null;
    requireSeats?: boolean;
    latestSeatPurchaseStatus?: string | null;
  } = {}
) {
  return {
    organization: { id: organizationId, name: 'Kilo', parent_organization_id: null, plan: 'teams' },
    membership: { role: 'member' },
    billingEntitlement: {
      created_at: '2026-03-01T00:00:00.000Z',
      free_trial_end_at: freeTrialEndAt,
      require_seats: requireSeats,
      settings: {},
    },
    latestSeatPurchaseStatus,
  };
}

const profileRows = [profileRow('org-1')];
const ssoProfileRows = [profileRow('org-1'), profileRow('org-2')];

function requiredSsoPolicy(
  organizationId: string,
  overrides: Partial<Extract<EffectiveOrganizationSsoPolicy, { status: 'required' }>> = {}
): EffectiveOrganizationSsoPolicy {
  return {
    status: 'required',
    organizationId,
    source: 'self',
    sourceOrganizationId: organizationId,
    domains: ['example.com'],
    ...overrides,
  };
}

function mockProfileOrganizationsWithSso() {
  mockedReadProfileOrganizationRows.mockResolvedValue(ssoProfileRows as never);
  mockedProfileOrganizationsFromRows.mockReturnValue(ssoOrganizations as never);
  mockedResolveEffectiveOrganizationSsoPolicies.mockResolvedValue(
    new Map<string, EffectiveOrganizationSsoPolicy>([
      ['org-1', requiredSsoPolicy('org-1', { workosOrganizationId: 'workos-1' })],
      ['org-2', { status: 'not_required', organizationId: 'org-2' }],
    ])
  );
}

/** Where Pages sends the browser back, and the verifier for the challenge it minted. */
const ORIGIN = 'https://pages-dev.kiloapps.io';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const STS_DEPLOYMENT: WebStsDeployment = {
  environment: 'production',
  issuer: 'https://sts.test',
  origin: 'http://localhost:3000',
};
const STS_GRANT = {
  scope: 'web:pages-auth.exchange',
  workload: 'pages-dev',
  caller: 'pages',
} as const;

/** Accepts only the scoped token, so a wrong bearer is the verifier's refusal. */
function acceptSts() {
  jest.mocked(webStsDeployment).mockResolvedValue(STS_DEPLOYMENT);
  jest.mocked(verifyServiceToken).mockImplementation(async (request, _deployment, grants) =>
    extractBearerToken(request.headers.get('authorization')) === STS_BEARER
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

/** Provider rows as the route reads them, including the legacy mailbox-proof fields. */
const providerRows = (...rows: [provider: string, email: string, hostedDomain?: string | null][]) =>
  rows.map(([provider, email, hosted_domain = null]) => ({
    provider,
    email,
    hosted_domain,
    provider_account_id: `${provider}-${email}`,
    uts_import_proof: null,
  })) as never;

/**
 * POSTs an exchange. A code body gets the `origin` and `verifier` Pages sends for its scoped
 * exchange; `withoutScoped` withholds them. `authorization` replaces the whole header.
 */
function exchange(
  body: unknown,
  credential: string | null = STS_BEARER,
  authorization?: string,
  withoutScoped = false
) {
  const payload =
    typeof body === 'object' && body !== null && 'code' in body && !withoutScoped
      ? { origin: ORIGIN, verifier: VERIFIER, ...body }
      : body;
  const wire = authorization ?? (credential === null ? null : `Bearer ${credential}`);
  return POST(
    new NextRequest('http://localhost:3000/api/pages-auth/exchange', {
      method: 'POST',
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
      headers: {
        'Content-Type': 'application/json',
        ...(wire === null ? {} : { Authorization: wire }),
      },
    })
  );
}

/** A code for the challenge Pages minted; `challenge: undefined` mints one without a binding. */
const codeFor = async (
  audience = PAGES_DEV,
  state = STATE,
  challenge: string | undefined = CHALLENGE
) =>
  await createPagesAuthCode({
    userId: 'user-1',
    audience,
    state,
    ...(challenge === undefined ? {} : { challenge }),
  });

function tokenFor(
  options: {
    audience?: string;
    secret?: string;
    purpose?: 'delegated-workload' | 'device-access';
    pepper?: string;
    extra?: Record<string, unknown>;
    issuedAt?: number;
    lifetime?: number;
    env?: string;
  } = {}
) {
  const issuedAt = options.issuedAt ?? Math.floor(NOW.getTime() / 1000);
  const payload = buildModernKiloTokenPayload({
    userId: 'user-1',
    pepper: options.pepper,
    env: options.env ?? process.env.NODE_ENV,
    audience: options.audience ?? PAGES_DEV,
    issuedAt,
    expiresAt: issuedAt + (options.lifetime ?? 300),
    tokenPurpose: options.purpose ?? 'delegated-workload',
    credentialExchange: false,
    extra: options.extra,
  });
  return jwt.sign(payload, options.secret ?? NEXTAUTH_TEST_SECRET, {
    algorithm: 'HS256',
  });
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    NEXTAUTH_SECRET: NEXTAUTH_TEST_SECRET,
    PAGES_DEV_UTS_AUTH: '',
  });
  jest.clearAllMocks();
  mockedReadNextAuthSecret.mockResolvedValue(NEXTAUTH_TEST_SECRET);
  acceptSts();
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  mockedFindUserById.mockResolvedValue({
    id: 'user-1',
    google_user_name: 'Ada Lovelace',
    google_user_email: 'ada@kilo.test',
    blocked_reason: null,
  } as never);
  mockedIsUserBlacklistedByDomain.mockResolvedValue(false);
  mockedReadProfileOrganizationRows.mockResolvedValue(profileRows as never);
  mockedProfileOrganizationsFromRows.mockReturnValue(organizations as never);
  mockedResolveEffectiveOrganizationSsoPolicies.mockResolvedValue(
    new Map<string, EffectiveOrganizationSsoPolicy>([
      ['org-1', { status: 'not_required', organizationId: 'org-1' }],
    ])
  );
  mockedGetUserAuthProviders.mockResolvedValue(
    providerRows(['google', 'ada@kilo.test', 'kilo.test'])
  );
  mockedReadAccountMailboxProofQuarantine.mockResolvedValue({
    quarantined: false,
    handoffReceipts: [],
  });
  mockedLoadHasActiveKiloPass.mockResolvedValue(false);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('POST /api/pages-auth/exchange', () => {
  test('refuses an oversized body before authenticating the caller', async () => {
    const response = await exchange({ token: 'x'.repeat(64 * 1024), audience: PAGES_DEV });

    expect(response.status).toBe(413);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(verifyServiceToken).not.toHaveBeenCalled();
  });

  test('answers with who signed in and their verified address, and nothing else', async () => {
    const response = await exchange({
      code: await codeFor(),
      audience: PAGES_DEV,
      state: STATE,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      user: {
        id: 'user-1',
        name: 'Ada Lovelace',
        verified_email: 'ada@kilo.test',
        image_url: null,
      },
      organizations,
      directory: { capabilities: ['member_search'] },
      member_search_proof: expect.any(String),
    });
    expect(mockedFindUserById).toHaveBeenCalledWith('user-1');
    expect(mockedReadProfileOrganizationRows).toHaveBeenCalledTimes(1);
    expect(mockedReadProfileOrganizationRows).toHaveBeenCalledWith('user-1', {
      excludeAccessBlocked: true,
    });
    expect(mockedGetUserAuthProviders).toHaveBeenCalledWith('user-1');
  });

  test('emits Server-Timing only on authenticated 200 responses', async () => {
    const ok = await exchange({ code: await codeFor(), audience: PAGES_DEV, state: STATE });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('server-timing')).toMatch(
      /^caller;dur=\d+, grant;dur=\d+, user;dur=\d+, profile;dur=\d+, sso;dur=\d+, total;dur=\d+$/
    );

    const refused = await exchange({ code: 'forged.code', audience: PAGES_DEV, state: STATE });
    expect(refused.status).toBe(400);
    expect(refused.headers.get('server-timing')).toBeNull();
  });

  describe('member search', () => {
    test('advertises nothing and mints no proof while the setting is "false"', async () => {
      process.env.PAGES_MEMBER_SEARCH_ENABLED = 'false';

      const response = await exchange({
        code: await codeFor(),
        audience: PAGES_DEV,
        state: STATE,
      });
      const body = await response.json();

      expect(body.directory).toEqual({ capabilities: [] });
      expect(body).not.toHaveProperty('member_search_proof');
    });

    test.each([undefined, '', 'true', 'FALSE', '0'])(
      'advertises member_search with a proof bound to the person and deployment while the setting is %j',
      async value => {
        process.env.PAGES_MEMBER_SEARCH_ENABLED = value;
        if (value === undefined) delete process.env.PAGES_MEMBER_SEARCH_ENABLED;

        const response = await exchange({
          code: await codeFor(),
          audience: PAGES_DEV,
          state: STATE,
        });
        const { directory, member_search_proof: proof } = await response.json();

        expect(directory).toEqual({ capabilities: ['member_search'] });
        expect(
          await isPagesMemberSearchProofFor(proof, { userId: 'user-1', audience: PAGES_DEV })
        ).toBe(true);
        expect(
          await isPagesMemberSearchProofFor(proof, { userId: 'user-1', audience: PAGES_PROD })
        ).toBe(false);
        expect(
          await isPagesMemberSearchProofFor(proof, { userId: 'user-2', audience: PAGES_DEV })
        ).toBe(false);
      }
    );

    test('mints the proof on the token flow too', async () => {
      delete process.env.PAGES_MEMBER_SEARCH_ENABLED;

      const response = await exchange({ token: tokenFor(), audience: PAGES_DEV });
      const { directory, member_search_proof: proof } = await response.json();

      expect(directory).toEqual({ capabilities: ['member_search'] });
      expect(
        await isPagesMemberSearchProofFor(proof, { userId: 'user-1', audience: PAGES_DEV })
      ).toBe(true);
      expect(
        await verifyPagesMemberSearchProof(proof, { userId: 'user-1', audience: PAGES_DEV })
      ).toEqual({
        userId: 'user-1',
        audience: PAGES_DEV,
        browserSso: {},
      });
    });

    test('embeds the browser session SSO provenance carried by the code into the proof', async () => {
      delete process.env.PAGES_MEMBER_SEARCH_ENABLED;
      const code = await createPagesAuthCode({
        userId: 'user-1',
        audience: PAGES_DEV,
        state: STATE,
        challenge: CHALLENGE,
        ssoSourceOrganizationId: 'org-source',
        browserSessionSsoOrganization: 'workos-org',
      });

      const response = await exchange({ code, audience: PAGES_DEV, state: STATE });
      const { member_search_proof: proof } = await response.json();

      expect(
        await verifyPagesMemberSearchProof(proof, { userId: 'user-1', audience: PAGES_DEV })
      ).toEqual({
        userId: 'user-1',
        audience: PAGES_DEV,
        browserSso: {
          ssoOrganizationId: 'org-source',
          workosOrganizationId: 'workos-org',
        },
      });
    });
  });

  describe('organization SSO policy', () => {
    beforeEach(() => {
      mockProfileOrganizationsWithSso();
    });

    test('excludes mandatory-SSO organizations from a non-SSO code exchange', async () => {
      const response = await exchange({
        code: await codeFor(),
        audience: PAGES_DEV,
        state: STATE,
      });

      expect(response.status).toBe(200);
      expect((await response.json()).organizations).toEqual([ssoOrganizations[1]]);
      expect(mockedResolveEffectiveOrganizationSsoPolicies).toHaveBeenCalledWith([
        'org-1',
        'org-2',
      ]);
    });

    test('excludes mandatory-SSO organizations from a legacy Pages token exchange', async () => {
      const response = await exchange({ token: tokenFor(), audience: PAGES_DEV });

      expect(response.status).toBe(200);
      expect((await response.json()).organizations).toEqual([ssoOrganizations[1]]);
    });

    test.each([
      ['matching Kilo source organization', { ssoSourceOrganizationId: 'org-1' }, true],
      ['another Kilo source organization', { ssoSourceOrganizationId: 'org-other' }, false],
      ['matching WorkOS organization', { browserSessionSsoOrganization: 'workos-1' }, true],
      ['another WorkOS organization', { browserSessionSsoOrganization: 'workos-other' }, false],
    ] as const)('filters organizations for a code with %s', async (_name, provenance, admitted) => {
      const code = await createPagesAuthCode({
        userId: 'user-1',
        audience: PAGES_DEV,
        state: STATE,
        challenge: CHALLENGE,
        ...provenance,
      });

      const response = await exchange({ code, audience: PAGES_DEV, state: STATE });

      expect(response.status).toBe(200);
      expect((await response.json()).organizations).toEqual(
        admitted ? ssoOrganizations : [ssoOrganizations[1]]
      );
    });

    test('admits a required organization when the code signed through its parent source', async () => {
      mockedResolveEffectiveOrganizationSsoPolicies.mockResolvedValueOnce(
        new Map<string, EffectiveOrganizationSsoPolicy>([
          [
            'org-1',
            requiredSsoPolicy('org-1', {
              source: 'direct_parent',
              sourceOrganizationId: 'org-parent',
            }),
          ],
          ['org-2', { status: 'not_required', organizationId: 'org-2' }],
        ])
      );
      const code = await createPagesAuthCode({
        userId: 'user-1',
        audience: PAGES_DEV,
        state: STATE,
        challenge: CHALLENGE,
        ssoSourceOrganizationId: 'org-parent',
      });

      const response = await exchange({ code, audience: PAGES_DEV, state: STATE });

      expect(response.status).toBe(200);
      expect((await response.json()).organizations).toEqual(ssoOrganizations);
    });

    test('excludes misconfigured organizations and organizations missing from the policy map', async () => {
      for (const policies of [
        new Map<string, EffectiveOrganizationSsoPolicy>([
          [
            'org-1',
            { status: 'misconfigured', organizationId: 'org-1', reason: 'domain_unclaimed' },
          ],
          ['org-2', { status: 'not_required', organizationId: 'org-2' }],
        ]),
        new Map<string, EffectiveOrganizationSsoPolicy>([
          ['org-2', { status: 'not_required', organizationId: 'org-2' }],
        ]),
      ]) {
        mockedResolveEffectiveOrganizationSsoPolicies.mockResolvedValueOnce(policies);
        const response = await exchange({
          code: await codeFor(),
          audience: PAGES_DEV,
          state: STATE,
        });

        expect(response.status).toBe(200);
        expect((await response.json()).organizations).toEqual([ssoOrganizations[1]]);
      }
    });

    test('fails closed with 503 when organization SSO policies cannot be read', async () => {
      mockedResolveEffectiveOrganizationSsoPolicies.mockRejectedValueOnce(
        new Error('policy lookup failed')
      );

      const response = await exchange({
        code: await codeFor(),
        audience: PAGES_DEV,
        state: STATE,
      });

      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    });

    test('does not resolve policies when the account has no organizations', async () => {
      mockedReadProfileOrganizationRows.mockResolvedValueOnce([] as never);
      mockedProfileOrganizationsFromRows.mockReturnValueOnce([] as never);
      mockedResolveEffectiveOrganizationSsoPolicies.mockClear();

      const response = await exchange({
        code: await codeFor(),
        audience: PAGES_DEV,
        state: STATE,
      });

      expect(response.status).toBe(200);
      expect((await response.json()).organizations).toEqual([]);
      expect(mockedResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
    });
  });

  describe('page_limit', () => {
    const exchanges = [
      [
        'a code',
        async () => exchange({ code: await codeFor(), audience: PAGES_DEV, state: STATE }),
      ],
      ['a token', () => exchange({ token: tokenFor(), audience: PAGES_DEV })],
    ] as const;

    describe.each(exchanges)('for %s', (_kind, send) => {
      test('omits page_limit for a free user with no organizations', async () => {
        mockedReadProfileOrganizationRows.mockResolvedValueOnce([] as never);
        mockedProfileOrganizationsFromRows.mockReturnValueOnce([] as never);

        const response = await send();

        expect(response.status).toBe(200);
        const body = await response.json();
        expect('page_limit' in body).toBe(false);
      });

      test('omits page_limit for a user in only a free, non-SSO organization', async () => {
        const response = await send();

        expect(response.status).toBe(200);
        const body = await response.json();
        expect('page_limit' in body).toBe(false);
      });

      test('returns 500 for an active Kilo Pass user in a free organization', async () => {
        mockedLoadHasActiveKiloPass.mockResolvedValueOnce(true);

        const response = await send();

        expect(response.status).toBe(200);
        expect((await response.json()).page_limit).toBe(PAGES_KILO_PASS_PAGE_LIMIT);
      });

      test('returns 1000 for a member of an admitted paid organization', async () => {
        mockedReadProfileOrganizationRows.mockResolvedValueOnce([
          profileRow('org-1', { latestSeatPurchaseStatus: 'active' }),
        ] as never);

        const response = await send();

        expect(response.status).toBe(200);
        expect((await response.json()).page_limit).toBe(PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT);
      });

      test('returns 1000 when a user has both Kilo Pass and an admitted paid organization', async () => {
        mockedReadProfileOrganizationRows.mockResolvedValueOnce([
          profileRow('org-1', { latestSeatPurchaseStatus: 'active' }),
        ] as never);
        mockedLoadHasActiveKiloPass.mockResolvedValueOnce(true);

        const response = await send();

        expect(response.status).toBe(200);
        expect((await response.json()).page_limit).toBe(PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT);
      });

      test('omits page_limit when the Kilo Pass lookup rejects for a free user', async () => {
        mockedLoadHasActiveKiloPass.mockRejectedValueOnce(new Error('transient db error'));

        const response = await send();

        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.user.id).toBe('user-1');
        expect('page_limit' in body).toBe(false);
      });

      test('preserves the paid organization page_limit when the Kilo Pass lookup rejects', async () => {
        mockedReadProfileOrganizationRows.mockResolvedValueOnce([
          profileRow('org-1', { latestSeatPurchaseStatus: 'active' }),
        ] as never);
        mockedLoadHasActiveKiloPass.mockRejectedValueOnce(new Error('transient db error'));

        const response = await send();

        expect(response.status).toBe(200);
        expect((await response.json()).page_limit).toBe(PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT);
      });
    });

    test('returns 1000 for an admitted SSO organization and omits it when the SSO org is excluded', async () => {
      mockProfileOrganizationsWithSso();
      const ssoCode = await createPagesAuthCode({
        userId: 'user-1',
        audience: PAGES_DEV,
        state: STATE,
        challenge: CHALLENGE,
        ssoSourceOrganizationId: 'org-1',
      });

      const admittedResponse = await exchange({ code: ssoCode, audience: PAGES_DEV, state: STATE });
      expect(admittedResponse.status).toBe(200);
      expect((await admittedResponse.json()).page_limit).toBe(PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT);

      const nonSsoResponse = await exchange({
        code: await codeFor(),
        audience: PAGES_DEV,
        state: STATE,
      });
      expect(nonSsoResponse.status).toBe(200);
      const nonSsoBody = await nonSsoResponse.json();
      expect(nonSsoBody.organizations).toEqual([ssoOrganizations[1]]);
      expect('page_limit' in nonSsoBody).toBe(false);
    });
  });

  describe('verified_email', () => {
    const exchanges = [
      [
        'a code',
        async () => exchange({ code: await codeFor(), audience: PAGES_DEV, state: STATE }),
      ],
      ['a token', () => exchange({ token: tokenFor(), audience: PAGES_DEV })],
    ] as const;

    describe.each(exchanges)('for %s', (_kind, send) => {
      test.each([
        ['a domain-verified Google row', providerRows(['google', 'ada@kilo.test', 'kilo.test'])],
        ['an Anaconda row', providerRows(['anaconda', 'ada@kilo.test'])],
        ['an email row', providerRows(['email', 'ada@kilo.test'])],
        ['a row that differs only in case', providerRows(['google', 'Ada@Kilo.TEST', 'kilo.test'])],
        [
          'a verified row beside unverified ones',
          providerRows(['github', 'ada@kilo.test'], ['email', 'ada@kilo.test']),
        ],
        [
          'a domain-verified WorkOS SSO row',
          providerRows(['workos', 'ada@kilo.test', 'kilo.test']),
        ],
        [
          'a domain-verified WorkOS SSO row that differs only in case',
          providerRows(['workos', 'Ada@Kilo.TEST', 'kilo.test']),
        ],
      ])('carries the primary address that %s verified', async (_name, rows) => {
        mockedGetUserAuthProviders.mockResolvedValueOnce(rows);

        const response = await send();

        expect(response.status).toBe(200);
        expect((await response.json()).user).toEqual({
          id: 'user-1',
          name: 'Ada Lovelace',
          verified_email: 'ada@kilo.test',
          image_url: null,
        });
      });

      test.each([
        [
          'only providers that do not verify addresses',
          providerRows(['github', 'ada@kilo.test'], ['apple', 'ada@kilo.test']),
        ],
        [
          'a consumer Google row on a custom domain (null hosted_domain)',
          providerRows(['google', 'ada@kilo.test', null]),
        ],
        [
          'a SCIM-only WorkOS row with null hosted_domain',
          providerRows(['workos', 'ada@kilo.test', null]),
        ],
        [
          'a WorkOS row with @@sso_unknown@@ hosted_domain',
          providerRows(['workos', 'ada@kilo.test', '@@sso_unknown@@']),
        ],
        [
          'a WorkOS row with a mismatched hosted_domain',
          providerRows(['workos', 'ada@kilo.test', 'other.test']),
        ],
        [
          'a domain-verified WorkOS row for a + alias',
          providerRows(['workos', 'ada+pages@kilo.test', 'kilo.test']),
        ],
        [
          'a domain-verified WorkOS row for a different address',
          providerRows(['workos', 'grace@kilo.test', 'kilo.test']),
        ],
        ['a verified row for a different address', providerRows(['google', 'grace@kilo.test'])],
        ['a verified row for a + alias', providerRows(['email', 'ada+pages@kilo.test'])],
        ['no provider rows', providerRows()],
      ])('leaves the key out for an account with %s', async (_name, rows) => {
        mockedGetUserAuthProviders.mockResolvedValueOnce(rows);

        const response = await send();

        expect(response.status).toBe(200);
        const { user } = await response.json();
        expect(user).toEqual({ id: 'user-1', name: 'Ada Lovelace', image_url: null });
        expect('verified_email' in user).toBe(false);
      });
    });

    test.each(exchanges)(
      'omits verified_email while the account is quarantined for %s',
      async (_kind, send) => {
        mockedReadAccountMailboxProofQuarantine.mockResolvedValueOnce({
          quarantined: true,
          handoffReceipts: [],
        });

        const response = await send();

        expect(response.status).toBe(200);
        const { user } = await response.json();
        expect(user).toEqual({ id: 'user-1', name: 'Ada Lovelace', image_url: null });
        expect('verified_email' in user).toBe(false);
      }
    );

    test.each(exchanges)(
      'omits verified_email for an untrusted proof observation for %s',
      async (_kind, send) => {
        mockedGetUserAuthProviders.mockResolvedValueOnce([
          {
            provider: 'google',
            email: 'ada@kilo.test',
            hosted_domain: 'kilo.test',
            provider_account_id: 'google-1',
            uts_import_proof: { observedAt: '2026-01-01T00:00:00.000Z' },
          },
        ] as never);

        const response = await send();

        expect(response.status).toBe(200);
        const { user } = await response.json();
        expect('verified_email' in user).toBe(false);
      }
    );

    test.each(exchanges)(
      'omits verified_email while a handoff receipt withdraws proof for %s',
      async (_kind, send) => {
        mockedReadAccountMailboxProofQuarantine.mockResolvedValueOnce({
          quarantined: false,
          handoffReceipts: [
            {
              provider: 'google',
              providerAccountId: 'google-ada@kilo.test',
              receiptAt: '2026-01-01T00:05:00.000Z',
            },
          ],
        });

        const response = await send();

        expect(response.status).toBe(200);
        const { user } = await response.json();
        expect('verified_email' in user).toBe(false);
      }
    );
  });

  describe('image_url', () => {
    const exchanges = [
      [
        'a code',
        async () => exchange({ code: await codeFor(), audience: PAGES_DEV, state: STATE }),
      ],
      ['a token', () => exchange({ token: tokenFor(), audience: PAGES_DEV })],
    ] as const;

    describe.each(exchanges)('for %s', (_kind, send) => {
      test('emits image_url for a valid https URL and trims surrounding whitespace', async () => {
        mockedFindUserById.mockResolvedValueOnce({
          id: 'user-1',
          google_user_name: 'Ada Lovelace',
          google_user_email: 'ada@kilo.test',
          google_user_image_url: '  https://lh3.googleusercontent.com/a/ada=s96-c  ',
          blocked_reason: null,
        } as never);

        const response = await send();

        expect(response.status).toBe(200);
        expect((await response.json()).user).toEqual({
          id: 'user-1',
          name: 'Ada Lovelace',
          verified_email: 'ada@kilo.test',
          image_url: 'https://lh3.googleusercontent.com/a/ada=s96-c',
        });
      });

      test.each([
        ['an empty string', ''],
        ['only whitespace', '   '],
        ['an http URL', 'http://example.com/avatar.png'],
        ['a javascript URL', 'javascript:alert(1)'],
        ['a data URL', 'data:image/png;base64,iVBORw0KGgo='],
        ['a credentialed URL with user and password', 'https://u:p@example.com/avatar.png'],
        ['a credentialed URL with user only', 'https://u@example.com/avatar.png'],
        ['a credentialed URL with password only', 'https://:p@example.com/avatar.png'],
        ['a localhost URL', 'https://localhost/avatar.png'],
        ['a loopback IP URL', 'https://127.0.0.1/avatar.png'],
        ['an unparseable string', 'not a url'],
        ['a URL longer than 2048 characters', `https://example.com/${'a'.repeat(2029)}`],
      ])('emits image_url: null for %s', async (_name, rawImageUrl) => {
        mockedFindUserById.mockResolvedValueOnce({
          id: 'user-1',
          google_user_name: 'Ada Lovelace',
          google_user_email: 'ada@kilo.test',
          google_user_image_url: rawImageUrl,
          blocked_reason: null,
        } as never);

        const response = await send();

        expect(response.status).toBe(200);
        const { user } = await response.json();
        expect(user).toEqual({
          id: 'user-1',
          name: 'Ada Lovelace',
          verified_email: 'ada@kilo.test',
          image_url: null,
        });
      });
    });
  });

  test('refuses no credential with 401 invalid_client', async () => {
    const response = await exchange(
      { code: await codeFor(), audience: PAGES_DEV, state: STATE },
      null
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_client' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test.each([
    ['a bearer STS does not verify', WRONG_BEARER],
    ['the retired production secret', RETIRED_SECRET],
  ])('refuses a caller with %s before looking anyone up', async (_name, credential) => {
    const response = await exchange(
      { code: await codeFor(), audience: PAGES_DEV, state: STATE },
      credential
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_credential' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test.each([
    ['a lowercase scheme', `bearer ${STS_BEARER}`],
    ['an uppercase scheme', `BEARER ${STS_BEARER}`],
    ['space around the credential', `  Bearer   ${STS_BEARER}  `],
  ])('reads a bearer credential sent with %s', async (_name, authorization) => {
    const body = { code: await codeFor(), audience: PAGES_DEV, state: STATE };
    const response = await exchange(body, null, authorization);

    expect(response.status).toBe(200);
  });

  test.each([
    ['another scheme', `Basic ${STS_BEARER}`],
    ['no scheme', STS_BEARER],
    ['a scheme and nothing else', 'Bearer '],
  ])('refuses a credential sent with %s', async (_name, authorization) => {
    const body = { code: await codeFor(), audience: PAGES_DEV, state: STATE };
    const response = await exchange(body, null, authorization);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_client' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('accepts the production Pages deployment with its own origin and STS workload', async () => {
    const response = await exchange(
      {
        code: await codeFor(PAGES_PROD),
        audience: PAGES_PROD,
        state: STATE,
        origin: PAGES_PROD_ORIGIN,
        verifier: VERIFIER,
      },
      STS_BEARER
    );

    expect(response.status).toBe(200);
    expect(verifyServiceToken).toHaveBeenCalledWith(
      expect.anything(),
      STS_DEPLOYMENT,
      [expect.objectContaining({ scope: 'web:pages-auth.exchange', workload: 'pages' })],
      expect.stringContaining('/.well-known/oauth-protected-resource/api/pages-auth')
    );
  });

  test('refuses an audience that is not a deployment, whatever it presents', async () => {
    const audience = 'kilo-api';
    const response = await exchange({
      code: await codeFor(audience),
      audience,
      state: STATE,
    });

    expect(response.status).toBe(401);
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('refuses a code minted for another deployment', async () => {
    const response = await exchange({
      code: await codeFor(PAGES_PROD),
      audience: PAGES_DEV,
      state: STATE,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('refuses a code presented with another state', async () => {
    const response = await exchange({
      code: await codeFor(),
      audience: PAGES_DEV,
      state: 'T'.repeat(43),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('refuses a stale code', async () => {
    const code = await codeFor();
    jest.setSystemTime(new Date(NOW.getTime() + 61_000));

    const response = await exchange({ code, audience: PAGES_DEV, state: STATE });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
  });

  test('refuses a tampered code and a token minted for another purpose', async () => {
    const code = await codeFor();
    const tampered = code.slice(0, -1) + (code.at(-1) === 'a' ? 'b' : 'a');

    for (const candidate of [tampered, await createDeviceAuthViewerToken('ABCD-EFGH', 'user-1')]) {
      const response = await exchange({
        code: candidate,
        audience: PAGES_DEV,
        state: STATE,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_code' });
    }
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('refuses an account that is gone, blocked, or on a blacklisted domain', async () => {
    mockedFindUserById.mockResolvedValueOnce(undefined);
    const gone = await exchange({
      code: await codeFor(),
      audience: PAGES_DEV,
      state: STATE,
    });

    mockedFindUserById.mockResolvedValueOnce({
      id: 'user-1',
      google_user_name: 'Ada Lovelace',
      blocked_reason: 'abuse',
    } as never);
    const blocked = await exchange({
      code: await codeFor(),
      audience: PAGES_DEV,
      state: STATE,
    });

    mockedIsUserBlacklistedByDomain.mockResolvedValueOnce(true);
    const blacklisted = await exchange({
      code: await codeFor(),
      audience: PAGES_DEV,
      state: STATE,
    });
    expect(mockedIsUserBlacklistedByDomain).toHaveBeenCalledWith(
      expect.objectContaining({ google_user_email: 'ada@kilo.test' })
    );

    for (const response of [gone, blocked, blacklisted]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'account_unavailable' });
    }
    expect(mockedReadProfileOrganizationRows).not.toHaveBeenCalled();
    expect(mockedGetUserAuthProviders).not.toHaveBeenCalled();
  });

  test('refuses an account whose block timestamp is set', async () => {
    mockedFindUserById.mockResolvedValueOnce({
      id: 'user-1',
      google_user_name: 'Ada Lovelace',
      google_user_email: 'ada@kilo.test',
      blocked_at: '2026-01-15T12:00:00.000Z',
      blocked_reason: null,
    } as never);

    const response = await exchange({ code: await codeFor(), audience: PAGES_DEV, state: STATE });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'account_unavailable' });
    expect(mockedReadProfileOrganizationRows).not.toHaveBeenCalled();
    expect(mockedGetUserAuthProviders).not.toHaveBeenCalled();
  });

  test.each([
    ['a body that is not JSON', 'not json'],
    ['no code', { audience: PAGES_DEV, state: STATE }],
    ['no audience', { code: 'a.b', state: STATE }],
    ['no state', { code: 'a.b', audience: PAGES_DEV }],
    ['a state of the wrong shape', { code: 'a.b', audience: PAGES_DEV, state: 'short' }],
  ])('refuses %s', async (_name, body) => {
    const response = await exchange(body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
  });

  describe('token flow', () => {
    test('answers with the person a token for the deployment names', async () => {
      const response = await exchange({ token: tokenFor(), audience: PAGES_DEV });

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        user: {
          id: 'user-1',
          name: 'Ada Lovelace',
          verified_email: 'ada@kilo.test',
          image_url: null,
        },
        organizations,
        directory: { capabilities: ['member_search'] },
        member_search_proof: expect.any(String),
      });
      expect(mockedFindUserById).toHaveBeenCalledWith('user-1');
      expect(mockedReadProfileOrganizationRows).toHaveBeenCalledTimes(1);
      expect(mockedReadProfileOrganizationRows).toHaveBeenCalledWith('user-1', {
        excludeAccessBlocked: true,
      });
    });

    test.each([
      ['a token for the production deployment', tokenFor({ audience: PAGES_PROD })],
      ['a token for another audience', tokenFor({ audience: 'kilo-api' })],
    ])('refuses %s', async (_name, token) => {
      const response = await exchange({ token, audience: PAGES_DEV });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_token' });
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test('refuses no credential with 401 invalid_client', async () => {
      // A malformed token would be a 400 if it were looked at.
      const response = await exchange({ token: 'not-a-jwt', audience: PAGES_DEV }, null);

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_client' });
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test.each([
      ['a bearer STS does not verify', WRONG_BEARER],
      ['the retired production secret', RETIRED_SECRET],
    ])('refuses a caller with %s before verifying the token', async (_name, credential) => {
      // A malformed token would be a 400 if it were looked at.
      const response = await exchange({ token: 'not-a-jwt', audience: PAGES_DEV }, credential);

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_credential' });
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test('refuses an audience that is not a deployment', async () => {
      const audience = 'kilo-api';
      const response = await exchange({ token: tokenFor(), audience });

      expect(response.status).toBe(401);
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test('refuses an expired token', async () => {
      const token = tokenFor();
      jest.setSystemTime(new Date(NOW.getTime() + 301_000));

      const response = await exchange({ token, audience: PAGES_DEV });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_token' });
    });

    test('refuses a token issued in the future', async () => {
      const token = tokenFor({
        issuedAt: Math.floor(NOW.getTime() / 1000) + 3600,
      });
      const response = await exchange({ token, audience: PAGES_DEV });
      expect(response.status).toBe(400);
    });

    test('refuses a tampered token and one signed with another secret', async () => {
      const token = tokenFor();
      const tampered = token.slice(0, -1) + (token.at(-1) === 'a' ? 'b' : 'a');

      for (const candidate of [tampered, tokenFor({ secret: 'z'.repeat(40) }), 'not-a-jwt']) {
        const response = await exchange({ token: candidate, audience: PAGES_DEV });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'invalid_token' });
      }
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test('attributes a secret-read failure while preserving the invalid_token response', async () => {
      const token = tokenFor();
      const error = new StsSecretReadConfigError(`synthetic secret read failed for ${token}`);
      mockedReadNextAuthSecret.mockRejectedValueOnce(error);
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});

      const response = await exchange({ token, audience: PAGES_DEV });

      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'invalid_token' });
      expect(mockedFindUserById).not.toHaveBeenCalled();
      expect(errorLog).toHaveBeenCalledTimes(1);
      const line = String(errorLog.mock.calls[0]?.[0]);
      expect(JSON.parse(line)).toEqual({
        event: 'pages_auth.exchange.token_verification_error',
        route: '/api/pages-auth/exchange',
        operation: 'read_nextauth_secret',
        errorName: 'StsSecretReadConfigError',
        reason: 'config',
      });
      expect(line).not.toContain(token);
      expect(line).not.toContain('synthetic secret read failed');
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
      const [captured, context] = mockedCaptureException.mock.calls[0]!;
      const capturedError = captured as Error;
      expect(capturedError).toBeInstanceOf(Error);
      expect(capturedError.message).not.toContain(token);
      expect(context).toEqual({
        tags: {
          route: '/api/pages-auth/exchange',
          operation: 'read_nextauth_secret',
          reason: 'config',
        },
      });
    });

    test.each([
      ['a non-Error throw', 'non_error', 'NonError'],
      ['a malformed error name', 'malformed_name', 'Error'],
    ])(
      'attributes an unexpected verifier failure from %s and redacts token and secret',
      async (_name, kind, errorName) => {
        const token = tokenFor();
        const failure =
          kind === 'non_error'
            ? `synthetic verifier failure ${token} ${NEXTAUTH_TEST_SECRET}`
            : Object.assign(
                new Error(`synthetic verifier failure ${token} ${NEXTAUTH_TEST_SECRET}`),
                { name: 'bad error name!' }
              );
        mockedVerifyKiloTokenForPolicy.mockRejectedValueOnce(failure);
        const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});

        const response = await exchange({ token, audience: PAGES_DEV });

        expect(response.status).toBe(400);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({ error: 'invalid_token' });
        expect(mockedFindUserById).not.toHaveBeenCalled();
        expect(errorLog).toHaveBeenCalledTimes(1);
        const line = String(errorLog.mock.calls[0]?.[0]);
        expect(JSON.parse(line)).toEqual({
          event: 'pages_auth.exchange.token_verification_error',
          route: '/api/pages-auth/exchange',
          operation: 'verify_pages_token',
          errorName,
        });
        expect(line).not.toContain(token);
        expect(line).not.toContain(NEXTAUTH_TEST_SECRET);
        expect(line).not.toContain('synthetic verifier failure');
        expect(mockedCaptureException).toHaveBeenCalledTimes(1);
        const [captured, context] = mockedCaptureException.mock.calls[0]!;
        const capturedError = captured as Error;
        expect(capturedError).toBeInstanceOf(Error);
        expect(capturedError.message).not.toContain(token);
        expect(capturedError.message).not.toContain(NEXTAUTH_TEST_SECRET);
        expect(context).toEqual({
          tags: {
            route: '/api/pages-auth/exchange',
            operation: 'verify_pages_token',
          },
        });
      }
    );

    test('keeps expected invalid-token rejections quiet', async () => {
      const token = tokenFor();
      const tampered = token.slice(0, -1) + (token.at(-1) === 'a' ? 'b' : 'a');
      const issuedAt = Math.floor(NOW.getTime() / 1000);
      const candidates = [
        tampered,
        tokenFor({ secret: 'z'.repeat(40) }),
        'not-a-jwt',
        tokenFor({ issuedAt: issuedAt - 600, lifetime: 300 }),
        tokenFor({ issuedAt: issuedAt + 3600 }),
        tokenFor({ audience: 'kilo-api' }),
        tokenFor({ purpose: 'device-access' }),
        jwt.sign({ foo: 'bar' }, NEXTAUTH_TEST_SECRET, { algorithm: 'HS256' }),
      ];
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});

      for (const candidate of candidates) {
        const response = await exchange({ token: candidate, audience: PAGES_DEV });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'invalid_token' });
      }

      expect(errorLog).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test.each(['kilo-gateway', 'kilo-api', 'ai-attribution'])(
      'refuses a token for the %s audience',
      async audience => {
        const response = await exchange({
          token: tokenFor({ audience }),
          audience: PAGES_DEV,
        });

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'invalid_token' });
        expect(mockedFindUserById).not.toHaveBeenCalled();
      }
    );

    test('refuses a device-auth viewer token and a sign-in code', async () => {
      for (const candidate of [
        await createDeviceAuthViewerToken('ABCD-EFGH', 'user-1'),
        await codeFor(),
      ]) {
        const response = await exchange({ token: candidate, audience: PAGES_DEV });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'invalid_token' });
      }
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test.each([
      ['another purpose', { purpose: 'device-access' as const }],
      ['a pepper', { pepper: 'pepper' }],
      ['organization claims', { extra: { organizationId: 'org-1', organizationRole: 'owner' } }],
      ['organization memberships', { extra: { orgMemberships: [{ orgId: 'o', role: 'member' }] } }],
      ['a token source', { extra: { tokenSource: 'harness' } }],
      ['another environment', { env: 'elsewhere' }],
    ] as const)('refuses a token with %s', async (_name, options) => {
      const response = await exchange({
        token: tokenFor(options),
        audience: PAGES_DEV,
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_token' });
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test('refuses an account that is gone, blocked, or on a blacklisted domain', async () => {
      mockedFindUserById.mockResolvedValueOnce(undefined);
      const gone = await exchange({ token: tokenFor(), audience: PAGES_DEV });

      mockedFindUserById.mockResolvedValueOnce({
        id: 'user-1',
        google_user_name: 'Ada Lovelace',
        blocked_reason: 'abuse',
      } as never);
      const blocked = await exchange({ token: tokenFor(), audience: PAGES_DEV });

      mockedIsUserBlacklistedByDomain.mockResolvedValueOnce(true);
      const blacklisted = await exchange({
        token: tokenFor(),
        audience: PAGES_DEV,
      });

      for (const response of [gone, blocked, blacklisted]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'account_unavailable' });
      }
      expect(mockedReadProfileOrganizationRows).not.toHaveBeenCalled();
      expect(mockedGetUserAuthProviders).not.toHaveBeenCalled();
    });

    test.each([
      [
        'both a code and a token',
        async () => ({
          code: await codeFor(),
          token: tokenFor(),
          audience: PAGES_DEV,
          state: STATE,
        }),
      ],
      [
        'a token and a state without a code',
        () => ({ token: tokenFor(), audience: PAGES_DEV, state: STATE }),
      ],
      ['neither a code nor a token', () => ({ audience: PAGES_DEV })],
      ['an empty token', () => ({ token: '', audience: PAGES_DEV })],
      ['a token that is not a string', () => ({ token: 1, audience: PAGES_DEV })],
    ])('refuses a body with %s', async (_name, body) => {
      const response = await exchange(await body());

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    });
  });

  describe('Pages-dev UTS token flow', () => {
    let issuer: UtsFixture;
    let feed: UtsFixtureFeed;

    beforeAll(async () => {
      issuer = await createUtsFixture([]);
    });

    beforeEach(() => {
      feed = { list: emptyRevocationList(), available: true };
      const configured: UtsEnvironmentTransportConfig = {
        status: 'configured',
        transport: {
          ...issuer.transport(feed),
          scopeRegistry: (audience, scope) =>
            (audience === PAGES_DEV && scope === PAGES_DEV_SCOPE) ||
            (audience === PAGES_PROD && scope === 'pages:tools.use')
              ? { requiresSession: true, patEligible: false }
              : null,
        },
      };
      mockUtsTransport.mockReturnValue(configured);
    });

    function claims(overrides: Record<string, unknown> = {}) {
      return {
        aud: PAGES_DEV,
        scope: PAGES_DEV_SCOPE,
        client_id: 'kilo-web',
        sub: 'user-1',
        sid: SESSION_ID,
        exp: Math.floor(Date.now() / 1000) + 300,
        ...overrides,
      };
    }

    function exchangeUts(token: string, credential = STS_BEARER) {
      return exchange({ token, audience: PAGES_DEV }, credential);
    }

    // 401 on this route means the caller credential was refused, so a refused token is a 400.
    async function expectInvalidToken(response: Response) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_token' });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(mockedFindUserById).not.toHaveBeenCalled();
    }

    test('requires an accepted caller credential before reaching the verifier', async () => {
      const token = await issuer.token(claims());
      const response = await exchangeUts(token, RETIRED_SECRET);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_credential' });
      expect(mockUtsTransport).not.toHaveBeenCalled();
    });

    test('exchanges only identity and trades a scoped code beside it', async () => {
      const token = await issuer.token(claims());
      const response = await exchangeUts(token);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        user: {
          id: 'user-1',
          name: 'Ada Lovelace',
          verified_email: 'ada@kilo.test',
          image_url: null,
        },
        organizations,
        directory: { capabilities: ['member_search'] },
        member_search_proof: expect.any(String),
      });
      expect(mockedFindUserById).toHaveBeenCalledWith('user-1');
      expect((await exchangeUts(tokenFor({ audience: PAGES_DEV }))).status).toBe(200);
      const code = await codeFor(PAGES_DEV);
      const codeResponse = await exchange({ code, audience: PAGES_DEV, state: STATE });
      expect(codeResponse.status).toBe(200);
    });

    test('accepts a pages:tools.use UTS token for the production Pages deployment', async () => {
      const token = await issuer.token(claims({ aud: PAGES_PROD, scope: 'pages:tools.use' }));
      const response = await exchange({ token, audience: PAGES_PROD });
      expect(response.status).toBe(200);
      expect(mockedFindUserById).toHaveBeenCalledWith('user-1');
    });

    test('refuses a UTS token minted for the other Pages deployment', async () => {
      const prodToken = await issuer.token(claims({ aud: PAGES_PROD, scope: 'pages:tools.use' }));
      await expectInvalidToken(await exchange({ token: prodToken, audience: PAGES_DEV }));

      const devToken = await issuer.token(claims({ aud: PAGES_DEV, scope: PAGES_DEV_SCOPE }));
      await expectInvalidToken(await exchange({ token: devToken, audience: PAGES_PROD }));
    });

    test.each([
      ['multiple audiences', { aud: [PAGES_DEV, PAGES_PROD] }],
      ['other issuer', { iss: 'https://untrusted.test' }],
      ['other environment', { env: 'production' }],
      ['no session', { sid: undefined }],
      ['overlong lifetime', { iat: NOW.getTime() / 1000 - 1 }],
      [
        'expired within verifier clock allowance',
        { iat: NOW.getTime() / 1000 - 300, exp: NOW.getTime() / 1000 - 1 },
      ],
    ])('refuses a validly signed token with %s', async (_name, overrides) => {
      await expectInvalidToken(await exchangeUts(await issuer.token(claims(overrides))));
    });

    test.each([
      ['other audience', { aud: 'kilo-api' }],
      ['other scope', { scope: 'pages-dev:profile.read' }],
      ['other client', { client_id: 'kilo-cli' }],
      ['organization', { org: SESSION_ID }],
      ['delegated actor', { act: { sub: 'actor-1' } }],
      ['delegated request', { req: 'delegate-1' }],
      ['bot', { bot_user: true }],
    ])('refuses a token with %s as an invalid token', async (_name, overrides) => {
      await expectInvalidToken(await exchangeUts(await issuer.token(claims(overrides))));
    });

    test('refuses a foreign signature and a revoked session', async () => {
      feed.list.revoked_sids.push(SESSION_ID);
      await expectInvalidToken(await exchangeUts(await issuer.foreignToken(claims())));
      await expectInvalidToken(await exchangeUts(await issuer.token(claims())));
    });

    test('treats an unavailable feed as retryable, not a token refusal', async () => {
      feed.available = false;
      const response = await exchangeUts(await issuer.token(claims()));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toMatch(/^[1-9]\d*$/);
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test('treats an unconfigured environment as retryable without running the Pages verifier', async () => {
      mockUtsTransport.mockReturnValue({ status: 'unconfigured', reason: 'test' });
      const response = await exchangeUts(await issuer.token(claims()));
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test('embeds the UTS SSO provenance into the member search proof', async () => {
      const token = await issuer.token(claims({ amr: ['sso'], sso_org: 'workos-org' }));
      const response = await exchangeUts(token);
      expect(response.status).toBe(200);
      const { member_search_proof: proof } = await response.json();

      expect(
        await verifyPagesMemberSearchProof(proof, { userId: 'user-1', audience: PAGES_DEV })
      ).toEqual({
        userId: 'user-1',
        audience: PAGES_DEV,
        browserSso: { workosOrganizationId: 'workos-org' },
      });
    });

    test('leaves the member search proof without SSO provenance for a non-SSO UTS token', async () => {
      const token = await issuer.token(claims({ amr: ['oauth'] }));
      const response = await exchangeUts(token);
      expect(response.status).toBe(200);
      const { member_search_proof: proof } = await response.json();

      expect(
        await verifyPagesMemberSearchProof(proof, { userId: 'user-1', audience: PAGES_DEV })
      ).toEqual({
        userId: 'user-1',
        audience: PAGES_DEV,
        browserSso: {},
      });
    });

    test('ignores sso_org on a non-SSO UTS token', async () => {
      const token = await issuer.token(claims({ amr: ['oauth'], sso_org: 'workos-org' }));
      const response = await exchangeUts(token);
      expect(response.status).toBe(200);
      const { member_search_proof: proof } = await response.json();

      expect(
        await verifyPagesMemberSearchProof(proof, { userId: 'user-1', audience: PAGES_DEV })
      ).toEqual({
        userId: 'user-1',
        audience: PAGES_DEV,
        browserSso: {},
      });
    });

    test('carries the amr SSO fallback when a UTS token omits sso_org', async () => {
      const token = await issuer.token(claims({ amr: ['sso'] }));
      const response = await exchangeUts(token);
      expect(response.status).toBe(200);
      const { member_search_proof: proof } = await response.json();

      expect(
        await verifyPagesMemberSearchProof(proof, { userId: 'user-1', audience: PAGES_DEV })
      ).toEqual({
        userId: 'user-1',
        audience: PAGES_DEV,
        browserSso: { amr: ['sso'] },
      });
    });

    test('excludes mandatory-SSO organizations for a non-SSO UTS token', async () => {
      mockProfileOrganizationsWithSso();
      const token = await issuer.token(claims({ amr: ['oauth'], sso_org: 'workos-1' }));

      const response = await exchangeUts(token);

      expect(response.status).toBe(200);
      expect((await response.json()).organizations).toEqual([ssoOrganizations[1]]);
    });

    test.each([
      ['matching WorkOS organization', 'workos-1', true],
      ['another WorkOS organization', 'workos-other', false],
    ] as const)(
      'filters organizations for a UTS SSO token with %s',
      async (_name, ssoOrg, admitted) => {
        mockProfileOrganizationsWithSso();
        const token = await issuer.token(claims({ amr: ['sso'], sso_org: ssoOrg }));

        const response = await exchangeUts(token);

        expect(response.status).toBe(200);
        expect((await response.json()).organizations).toEqual(
          admitted ? ssoOrganizations : [ssoOrganizations[1]]
        );
      }
    );

    test('admits mandatory-SSO organizations for a legacy amr-only UTS token', async () => {
      mockProfileOrganizationsWithSso();
      const token = await issuer.token(claims({ amr: ['sso'] }));

      const response = await exchangeUts(token);

      expect(response.status).toBe(200);
      expect((await response.json()).organizations).toEqual(ssoOrganizations);
    });
  });
});

describe('POST /api/pages-auth/exchange pages-auth acceptance', () => {
  function refuseSts() {
    jest.mocked(webStsDeployment).mockResolvedValue(STS_DEPLOYMENT);
    jest.mocked(verifyServiceToken).mockResolvedValue({
      ok: false,
      response: Response.json({ error: 'invalid_credential' }, { status: 401 }),
      status: 401,
      error: 'invalid_credential',
      reason: 'invalid',
    });
  }

  async function scopedCode(challenge: string | null = CHALLENGE) {
    return await createPagesAuthCode({
      userId: 'user-1',
      audience: PAGES_DEV,
      state: STATE,
      ...(challenge === null ? {} : { challenge }),
    });
  }

  beforeEach(() => {
    jest.mocked(webStsDeployment).mockReset();
    jest.mocked(verifyServiceToken).mockReset();
    acceptSts();
  });

  test('refuses a bearer STS does not verify', async () => {
    refuseSts();

    const response = await exchange(
      { code: await codeFor(), audience: PAGES_DEV, state: STATE },
      WRONG_BEARER
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_credential' });
    expect(webStsDeployment).toHaveBeenCalled();
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('fails closed with 503 when the STS deployment is not configured', async () => {
    jest.mocked(webStsDeployment).mockResolvedValue(undefined as never);

    const response = await exchange(
      {
        code: await scopedCode(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
        verifier: VERIFIER,
      },
      STS_BEARER
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
  });

  test('accepts a scoped exchange carrying its origin, verifier and matching challenge', async () => {
    const response = await exchange(
      {
        code: await scopedCode(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
        verifier: VERIFIER,
      },
      STS_BEARER
    );

    expect(response.status).toBe(200);
    expect(verifyServiceToken).toHaveBeenCalledWith(
      expect.anything(),
      STS_DEPLOYMENT,
      [expect.objectContaining({ scope: 'web:pages-auth.exchange', workload: 'pages-dev' })],
      expect.stringContaining('/.well-known/oauth-protected-resource/api/pages-auth')
    );
  });

  test('refuses a code exchange without its origin or verifier', async () => {
    for (const body of [
      { code: await scopedCode(), audience: PAGES_DEV, state: STATE, verifier: VERIFIER },
      {
        code: await scopedCode(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
      },
    ]) {
      const response = await exchange(body, STS_BEARER, undefined, true);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('refuses a code exchange whose grant carries no challenge', async () => {
    const response = await exchange(
      {
        code: await scopedCode(null),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
        verifier: 'x'.repeat(43),
      },
      STS_BEARER
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('accepts a Pages agent token without an origin or verifier', async () => {
    const response = await exchange({ token: tokenFor(), audience: PAGES_DEV }, STS_BEARER);

    expect(response.status).toBe(200);
    expect((await response.json()).user.id).toBe('user-1');
    expect(verifyServiceToken).toHaveBeenCalled();
  });

  test('refuses an invalid Pages agent token', async () => {
    const response = await exchange({ token: 'not-a-jwt', audience: PAGES_DEV }, STS_BEARER);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_token' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('refuses a code exchange for another origin', async () => {
    const response = await exchange(
      {
        code: await scopedCode(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.example.com',
        verifier: VERIFIER,
      },
      STS_BEARER
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
  });

  test('refuses a code exchange whose verifier does not match the challenge', async () => {
    const response = await exchange(
      {
        code: await scopedCode(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
        verifier: 'w'.repeat(43),
      },
      STS_BEARER
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
  });
});
