import { NextRequest } from 'next/server';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { buildModernKiloTokenPayload } from '@kilocode/worker-utils/kilo-token-policy';
import { getProfileOrganizations } from '@kilocode/web-shared/lib/organizations/organizations';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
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
import { isPagesMemberSearchProofFor } from '@/lib/pages-auth/pages-member-search-proof';
import { getUserAuthProviders } from '@/lib/user';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/domain-gates'),
  isUserBlacklistedByDomain: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getProfileOrganizations: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/uts-environment-transport', () => ({
  utsEnvironmentTransport: jest.fn(),
}));

jest.mock('@/lib/user', () => ({
  getUserAuthProviders: jest.fn(),
}));

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: jest.fn(),
  verifyServiceToken: jest.fn(),
  internalMetadataUrl: (origin: string) =>
    `${origin}/.well-known/oauth-protected-resource/api/internal`,
}));

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(
    jest.requireActual('@kilocode/web-shared/lib/server-secret').readServerSecret
  ),
}));

const mockedFindUserById = jest.mocked(findUserById);
const mockedGetUserAuthProviders = jest.mocked(getUserAuthProviders);
const mockedIsUserBlacklistedByDomain = jest.mocked(isUserBlacklistedByDomain);
const mockedGetProfileOrganizations = jest.mocked(getProfileOrganizations);

const NEXTAUTH_TEST_SECRET = 'synthetic-pages-auth-exchange-secret';
const NOW = new Date('2026-03-01T12:00:00.000Z');
/** The retired production deployment; no longer a client. */
const PAGES_RETIRED = 'pages';
const PAGES_DEV = 'pages-dev';
const PAGES_DEV_SCOPE = 'pages-dev:tools.use';
const SESSION_ID = '22e88d44-944f-40ff-ad96-1effbeeecd25';
const mockUtsTransport = jest.mocked(utsEnvironmentTransport);
/** The retired production secret, kept configured to prove it buys nothing. */
const SECRET = 'p'.repeat(40);
/** The configured pages-dev deployment secret. */
const DEV_SECRET = 'd'.repeat(40);
const STATE = 'S'.repeat(43);
const organizations = [{ id: 'org-1', name: 'Kilo', role: 'member' }];

/** Provider rows as the route reads them; `provider`, `email`, and `hosted_domain` matter. */
const providerRows = (...rows: [provider: string, email: string, hostedDomain?: string | null][]) =>
  rows.map(([provider, email, hosted_domain = null]) => ({
    provider,
    email,
    hosted_domain,
  })) as never;

/** `secret` is sent as a bearer credential; `authorization` replaces the whole header. */
function exchange(body: unknown, secret: string | null = DEV_SECRET, authorization?: string) {
  const credential = authorization ?? (secret === null ? null : `Bearer ${secret}`);
  return POST(
    new NextRequest('http://localhost:3000/api/pages-auth/exchange', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        ...(credential === null ? {} : { Authorization: credential }),
      },
    })
  );
}
const codeFor = async (audience = PAGES_DEV, state = STATE) =>
  await createPagesAuthCode({ userId: 'user-1', audience, state });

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
    PAGES_DEV_AUTH_SECRET: DEV_SECRET,
    PAGES_DEV_UTS_AUTH: '',
    PAGES_AUTH_ACCEPT: 'legacy-only',
  });
  jest.clearAllMocks();
  jest
    .mocked(readServerSecret)
    .mockImplementation(
      jest.requireActual('@kilocode/web-shared/lib/server-secret').readServerSecret
    );
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  mockedFindUserById.mockResolvedValue({
    id: 'user-1',
    google_user_name: 'Ada Lovelace',
    google_user_email: 'ada@kilo.test',
    blocked_reason: null,
  } as never);
  mockedIsUserBlacklistedByDomain.mockResolvedValue(false);
  mockedGetProfileOrganizations.mockResolvedValue(organizations as never);
  mockedGetUserAuthProviders.mockResolvedValue(providerRows(['google', 'ada@kilo.test']));
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('POST /api/pages-auth/exchange', () => {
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
    expect(mockedGetProfileOrganizations).toHaveBeenCalledWith('user-1', {
      excludeAccessBlocked: true,
    });
    expect(mockedGetUserAuthProviders).toHaveBeenCalledWith('user-1');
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
          await isPagesMemberSearchProofFor(proof, { userId: 'user-1', audience: PAGES_RETIRED })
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
        ['a Google row', providerRows(['google', 'ada@kilo.test'])],
        ['an Anaconda row', providerRows(['anaconda', 'ada@kilo.test'])],
        ['an email row', providerRows(['email', 'ada@kilo.test'])],
        ['a row that differs only in case', providerRows(['google', 'Ada@Kilo.TEST'])],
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

  test.each([
    ['no credential', null],
    ['a wrong secret', 'q'.repeat(40)],
    ['the retired production secret', SECRET],
  ])('refuses a caller with %s before looking anyone up', async (_name, secret) => {
    const response = await exchange(
      { code: await codeFor(), audience: PAGES_DEV, state: STATE },
      secret
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_client' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test.each([
    ['a lowercase scheme', `bearer ${DEV_SECRET}`],
    ['an uppercase scheme', `BEARER ${DEV_SECRET}`],
    ['space around the credential', `  Bearer   ${DEV_SECRET}  `],
  ])('reads a bearer credential sent with %s', async (_name, authorization) => {
    const body = { code: await codeFor(), audience: PAGES_DEV, state: STATE };
    const response = await exchange(body, null, authorization);

    expect(response.status).toBe(200);
  });

  test.each([
    ['another scheme', `Basic ${DEV_SECRET}`],
    ['no scheme', DEV_SECRET],
    ['a scheme and nothing else', 'Bearer '],
  ])('refuses a credential sent with %s', async (_name, authorization) => {
    const body = { code: await codeFor(), audience: PAGES_DEV, state: STATE };
    const response = await exchange(body, null, authorization);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_client' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('refuses the retired production deployment as an audience, whatever it presents', async () => {
    const response = await exchange({
      code: await codeFor(PAGES_RETIRED),
      audience: PAGES_RETIRED,
      state: STATE,
    });

    expect(response.status).toBe(401);
    expect(mockedFindUserById).not.toHaveBeenCalled();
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
      code: await codeFor(PAGES_RETIRED),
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
    expect(mockedGetProfileOrganizations).not.toHaveBeenCalled();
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
    expect(mockedGetProfileOrganizations).not.toHaveBeenCalled();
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
      expect(mockedGetProfileOrganizations).toHaveBeenCalledWith('user-1', {
        excludeAccessBlocked: true,
      });
    });

    test.each([
      ['a token for the retired production deployment', tokenFor({ audience: PAGES_RETIRED })],
      ['a token for another audience', tokenFor({ audience: 'kilo-api' })],
    ])('refuses %s', async (_name, token) => {
      const response = await exchange({ token, audience: PAGES_DEV });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_token' });
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });

    test.each([
      ['no credential', null],
      ['a wrong secret', 'q'.repeat(40)],
      ['the retired production secret', SECRET],
    ])('refuses a caller with %s before verifying the token', async (_name, secret) => {
      // A malformed token would be a 400 if it were looked at.
      const response = await exchange({ token: 'not-a-jwt', audience: PAGES_DEV }, secret);

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_client' });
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
      expect(mockedGetProfileOrganizations).not.toHaveBeenCalled();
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
            audience === PAGES_DEV && scope === PAGES_DEV_SCOPE
              ? { requiresSession: true, patEligible: false }
              : null,
        },
      };
      mockUtsTransport.mockReturnValue(configured);
      process.env.PAGES_DEV_UTS_AUTH = 'true';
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

    function exchangeUts(token: string, secret = DEV_SECRET) {
      return exchange({ token, audience: PAGES_DEV }, secret);
    }

    // 401 on this route means the Pages client secret was wrong, so a refused token is a 400.
    async function expectInvalidToken(response: Response) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_token' });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(mockedFindUserById).not.toHaveBeenCalled();
    }

    test('is off when unset and requires the deployment secret before reaching the verifier', async () => {
      const token = await issuer.token(claims());
      delete process.env.PAGES_DEV_UTS_AUTH;
      await expectInvalidToken(await exchangeUts(token));
      process.env.PAGES_DEV_UTS_AUTH = 'true';
      const response = await exchangeUts(token, SECRET);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_client' });
      expect(mockUtsTransport).not.toHaveBeenCalled();
    });

    test('exchanges only identity and keeps legacy bearer and code paths working during overlap', async () => {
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
      const codeResponse = await exchange({ code, audience: PAGES_DEV, state: STATE }, DEV_SECRET);
      expect(codeResponse.status).toBe(200);
    });

    test('does not treat the retired production deployment as a client', async () => {
      const token = await issuer.token(claims({ aud: PAGES_RETIRED, scope: 'pages:tools.use' }));
      const response = await exchange({ token, audience: PAGES_RETIRED });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_client' });
      expect(mockUtsTransport).not.toHaveBeenCalled();
    });

    test.each([
      ['multiple audiences', { aud: [PAGES_DEV, PAGES_RETIRED] }],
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

    test('treats an unconfigured environment as retryable without running the legacy verifier', async () => {
      mockUtsTransport.mockReturnValue({ status: 'unconfigured', reason: 'test' });
      const response = await exchangeUts(await issuer.token(claims()));
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(mockedFindUserById).not.toHaveBeenCalled();
    });
  });
});

describe('POST /api/pages-auth/exchange pages-auth acceptance', () => {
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
  const VERIFIER = 'v'.repeat(43);
  const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');

  function acceptSts() {
    jest.mocked(webStsDeployment).mockResolvedValue(STS_DEPLOYMENT);
    jest.mocked(verifyServiceToken).mockResolvedValue({ ok: true, grant: STS_GRANT });
  }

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

  async function scopedCode() {
    return await createPagesAuthCode({
      userId: 'user-1',
      audience: PAGES_DEV,
      state: STATE,
      challenge: CHALLENGE,
    });
  }

  beforeEach(() => {
    jest.mocked(webStsDeployment).mockReset();
    jest.mocked(verifyServiceToken).mockReset();
    process.env.PAGES_AUTH_ACCEPT = 'legacy-and-sts';
  });

  test('legacy-and-sts still accepts the shared secret without an STS check', async () => {
    const response = await exchange({
      code: await codeFor(),
      audience: PAGES_DEV,
      state: STATE,
    });

    expect(response.status).toBe(200);
    expect(verifyServiceToken).not.toHaveBeenCalled();
  });

  test('legacy-and-sts falls through to STS when the legacy secret cannot be served', async () => {
    // Mint the code first: its signing key is read through the same reader.
    const code = await scopedCode();
    jest
      .mocked(readServerSecret)
      .mockRejectedValueOnce(
        Object.assign(new Error('missing'), { name: 'SecretUnavailableError' })
      );
    acceptSts();

    const response = await exchange(
      {
        code,
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
        verifier: VERIFIER,
      },
      DEV_SECRET
    );

    expect(response.status).toBe(200);
    expect(verifyServiceToken).toHaveBeenCalled();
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
      'sts-bearer'
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
  });

  test('sts-only refuses the shared secret and checks STS instead', async () => {
    process.env.PAGES_AUTH_ACCEPT = 'sts-only';
    refuseSts();

    const response = await exchange({ code: await codeFor(), audience: PAGES_DEV, state: STATE });

    expect(response.status).toBe(401);
    expect(webStsDeployment).toHaveBeenCalled();
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('accepts a scoped exchange carrying its origin, verifier and matching challenge', async () => {
    acceptSts();

    const response = await exchange(
      {
        code: await scopedCode(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
        verifier: VERIFIER,
      },
      'sts-bearer'
    );

    expect(response.status).toBe(200);
    expect(verifyServiceToken).toHaveBeenCalledWith(
      expect.anything(),
      STS_DEPLOYMENT,
      [expect.objectContaining({ scope: 'web:pages-auth.exchange', workload: 'pages-dev' })],
      expect.stringContaining('/.well-known/oauth-protected-resource/api/internal')
    );
  });

  test('refuses a scoped code exchange without its origin or verifier', async () => {
    acceptSts();

    for (const body of [
      { code: await scopedCode(), audience: PAGES_DEV, state: STATE, verifier: VERIFIER },
      {
        code: await scopedCode(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
      },
    ]) {
      const response = await exchange(body, 'sts-bearer');
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('refuses an STS code exchange whose grant carries no challenge', async () => {
    acceptSts();

    const response = await exchange(
      {
        code: await codeFor(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
        verifier: 'x'.repeat(43),
      },
      'sts-bearer'
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('accepts a Pages agent token over STS without an origin or verifier', async () => {
    process.env.PAGES_AUTH_ACCEPT = 'sts-only';
    acceptSts();

    const response = await exchange({ token: tokenFor(), audience: PAGES_DEV }, 'sts-bearer');

    expect(response.status).toBe(200);
    expect((await response.json()).user.id).toBe('user-1');
    expect(verifyServiceToken).toHaveBeenCalled();
  });

  test('refuses an invalid Pages agent token over STS', async () => {
    acceptSts();

    const response = await exchange({ token: 'not-a-jwt', audience: PAGES_DEV }, 'sts-bearer');

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_token' });
    expect(mockedFindUserById).not.toHaveBeenCalled();
  });

  test('refuses a scoped exchange for another origin', async () => {
    acceptSts();

    const response = await exchange(
      {
        code: await scopedCode(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.example.com',
        verifier: VERIFIER,
      },
      'sts-bearer'
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
  });

  test('refuses a scoped exchange whose verifier does not match the challenge', async () => {
    acceptSts();

    const response = await exchange(
      {
        code: await scopedCode(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
        verifier: 'w'.repeat(43),
      },
      'sts-bearer'
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
  });

  test('the legacy contract accepts no origin or verifier', async () => {
    const response = await exchange(
      {
        code: await codeFor(),
        audience: PAGES_DEV,
        state: STATE,
        origin: 'https://pages-dev.kiloapps.io',
        verifier: VERIFIER,
      },
      DEV_SECRET
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(verifyServiceToken).not.toHaveBeenCalled();
  });

  test('an unknown acceptance mode refuses every request with 503 before reading the body', async () => {
    process.env.PAGES_AUTH_ACCEPT = 'dual';

    for (const body of ['not json', { code: await codeFor(), audience: PAGES_DEV, state: STATE }]) {
      const response = await exchange(body, DEV_SECRET);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    }
    expect(webStsDeployment).not.toHaveBeenCalled();
    expect(verifyServiceToken).not.toHaveBeenCalled();
  });
});
