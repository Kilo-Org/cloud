import jwt from 'jsonwebtoken';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { buildModernKiloTokenPayload } from '@kilocode/worker-utils/kilo-token-policy';
import { GET } from './route';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import type { User } from '@kilocode/db/schema';
import type * as OrganizationSsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { invalidateAllOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import { GET as getGenericBalance } from '@/app/api/profile/balance/route';

// Keep getUserFromAuth and validateAuthorizationHeader real; substitute only
// persistence, request context, and unrelated sign-in integrations.
const mockHeaders = jest.fn();
const mockFindUser = jest.fn();
const mockMembership = jest.fn();
const mockBalance = jest.fn();
const mockProfileBalance = jest.fn();
const mockDeviceSession = jest.fn();
const mockSsoPolicy = jest.fn();
jest.mock('next/headers', () => ({ headers: () => mockHeaders(), cookies: jest.fn() }));
jest.mock('@/lib/user', () => ({}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (...args: unknown[]) => mockFindUser(...args),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const query = {
    kilocode_users: { findFirst: (...args: unknown[]) => mockFindUser(...args) },
    device_sessions: { findFirst: (...args: unknown[]) => mockDeviceSession(...args) },
  };
  return { db: { query }, readDb: { query } };
});
jest.mock('@kilocode/worker-utils/organization-membership', () => ({
  ...jest.requireActual<object>('@kilocode/worker-utils/organization-membership'),
  hasEffectiveOrganizationAccess: (...args: unknown[]) => mockMembership(...args),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getBalanceAndOrgSettings: (...args: unknown[]) => mockBalance(...args),
  getProfileBalance: (...args: unknown[]) => mockProfileBalance(...args),
}));
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ORGANIZATION_ID_HEADER: 'X-KiloCode-OrganizationId',
}));
jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  isEmailBlacklisted: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: jest.fn(),
  sentryLogger: () => jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/posthog', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/auth/magic-link-tokens', () => ({}));
jest.mock('@/lib/impact/debug', () => ({}));
jest.mock('@/lib/impact/referral', () => ({}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-utils', () => ({}));
jest.mock('@/lib/organizations/organization-seats', () => ({}));
jest.mock('@/lib/organizations/sales-demo', () => ({}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...jest.requireActual<typeof OrganizationSsoPolicyModule>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  ),
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) => mockSsoPolicy(...args),
}));
jest.mock('@/lib/account-linking-session', () => ({}));
jest.mock('@kilocode/web-shared/lib/admin/admin-access-log', () => ({
  // `getUserFromAuth`'s resolver calls this predicate to pick the bearer path,
  // so the stub has to answer the same way the real header check does.
  authViaTokenFromHeaders: (headers: Headers) => Boolean(headers.get('Authorization')),
  clientIpFromHeaders: () => null,
  routeFromHeaders: () => null,
  emitAdminAccessEvent: jest.fn(),
}));
jest.mock('@/lib/user/sso', () => ({}));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({}));

const organizationId = '11111111-1111-4111-8111-111111111111';
const deviceSessionId = '22222222-2222-4222-8222-222222222222';
const user = {
  id: 'user_123',
  api_token_pepper: 'current-pepper',
  google_user_email: 'test@example.com',
};

function controlToken(overrides: Record<string, unknown> = {}, secret = 'balance-test-secret') {
  const now = Math.floor(Date.now() / 1000);
  // The same builder and claims used by createModernControlToken.
  const payload = buildModernKiloTokenPayload({
    userId: user.id,
    pepper: user.api_token_pepper,
    env: process.env.NODE_ENV,
    audience: 'cloud-agent-next',
    issuedAt: now,
    expiresAt: now + 60,
    tokenPurpose: 'human-api',
    credentialExchange: false,
    extra: {
      organizationId,
      tokenSource: 'cloud-agent',
      runtimeAdmission: {
        source: 'user',
        authorizationUserId: user.id,
        authorizationPepper: user.api_token_pepper,
      },
    },
  });
  return jwt.sign({ ...payload, ...overrides }, secret, { algorithm: 'HS256' });
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, NEXTAUTH_SECRET: 'balance-test-secret' });
  jest.clearAllMocks();
  invalidateAllOrganizationSsoPolicyCache();
  mockFindUser.mockResolvedValue(user);
  mockMembership.mockResolvedValue(true);
  mockBalance.mockResolvedValue({ balance: 12 });
  mockProfileBalance.mockResolvedValue(12);
  mockDeviceSession.mockResolvedValue({ id: deviceSessionId });
  mockSsoPolicy.mockResolvedValue({ status: 'not_required', organizationId });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

function requestWith(token: string, extraHeaders: Record<string, string> = {}) {
  mockHeaders.mockResolvedValue(new Headers({ Authorization: `Bearer ${token}`, ...extraHeaders }));
}

it.each(['human-api', 'device-access'])(
  'accepts issuer-shaped %s control only at the dedicated endpoint',
  async tokenPurpose => {
    requestWith(
      controlToken({
        tokenPurpose,
        ...(tokenPurpose === 'device-access' ? { deviceSessionId } : {}),
      })
    );
    expect((await GET()).status).toBe(200);
    expect(mockMembership).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: user.id,
      organizationId,
    });
    expect(mockProfileBalance).toHaveBeenCalledWith(organizationId, user);
    expect(mockBalance).not.toHaveBeenCalled();
    mockBalance.mockClear();
    mockProfileBalance.mockClear();
    expect((await getGenericBalance()).status).toBe(401);
    expect(mockBalance).not.toHaveBeenCalled();
    expect(mockProfileBalance).not.toHaveBeenCalled();
  }
);

it.each([
  { name: 'wrong audience', overrides: { aud: 'kilo-api' }, secret: 'balance-test-secret' },
  { name: 'wrong signature', overrides: {}, secret: 'wrong-secret' },
  {
    name: 'wrong pepper',
    overrides: { apiTokenPepper: 'stale-pepper' },
    secret: 'balance-test-secret',
  },
  { name: 'expired', overrides: { exp: 1 }, secret: 'balance-test-secret' },
])('rejects $name before balance access', async ({ overrides, secret }) => {
  requestWith(controlToken(overrides, secret));
  expect((await GET()).status).toBe(401);
  expect(mockBalance).not.toHaveBeenCalled();
  expect(mockProfileBalance).not.toHaveBeenCalled();
});

it('rejects an organization the user cannot access', async () => {
  mockMembership.mockResolvedValue(false);
  requestWith(controlToken());
  expect((await GET()).status).toBe(403);
  expect(mockBalance).not.toHaveBeenCalled();
  expect(mockProfileBalance).not.toHaveBeenCalled();
});

it('rejects malformed bearer input', async () => {
  requestWith('not-a-jwt');
  expect((await GET()).status).toBe(401);
  expect(mockBalance).not.toHaveBeenCalled();
  expect(mockProfileBalance).not.toHaveBeenCalled();
});

it('admits an organization-bound control token', async () => {
  mockSsoPolicy.mockResolvedValue({
    status: 'required',
    organizationId,
    source: 'self',
    sourceOrganizationId: organizationId,
    domains: ['example.com'],
  });
  requestWith(controlToken());
  expect((await GET()).status).toBe(200);
  expect(mockSsoPolicy).not.toHaveBeenCalled();
  expect(mockProfileBalance).toHaveBeenCalledWith(organizationId, user);
  expect(mockBalance).not.toHaveBeenCalled();
});

it('rejects a header-selected SSO organization for a personal control token', async () => {
  mockSsoPolicy.mockResolvedValue({
    status: 'required',
    organizationId,
    source: 'self',
    sourceOrganizationId: organizationId,
    domains: ['example.com'],
  });
  requestWith(controlToken({ organizationId: undefined }), {
    'X-KiloCode-OrganizationId': organizationId,
  });
  const response = await GET();
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mockSsoPolicy).toHaveBeenCalledWith(organizationId);
  expect(mockBalance).not.toHaveBeenCalled();
  expect(mockProfileBalance).not.toHaveBeenCalled();
});

it('admits a header-selected SSO organization when an unbound control token carries matching verified WorkOS provenance', async () => {
  mockSsoPolicy.mockResolvedValue({
    status: 'required',
    organizationId,
    source: 'self',
    sourceOrganizationId: organizationId,
    domains: ['example.com'],
    workosOrganizationId: 'org_workos_match',
  });
  requestWith(controlToken({ organizationId: undefined, ssoOrganizationId: 'org_workos_match' }), {
    'X-KiloCode-OrganizationId': organizationId,
  });
  const response = await GET();
  expect(response.status).toBe(200);
  expect(mockSsoPolicy).toHaveBeenCalledWith(organizationId);
  expect(mockProfileBalance).toHaveBeenCalledWith(organizationId, user);
  expect(mockBalance).not.toHaveBeenCalled();
});

it('rejects a header-selected SSO organization when an unbound control token carries foreign WorkOS provenance', async () => {
  mockSsoPolicy.mockResolvedValue({
    status: 'required',
    organizationId,
    source: 'self',
    sourceOrganizationId: organizationId,
    domains: ['example.com'],
    workosOrganizationId: 'org_workos_match',
  });
  requestWith(controlToken({ organizationId: undefined, ssoOrganizationId: 'org_workos_other' }), {
    'X-KiloCode-OrganizationId': organizationId,
  });
  const response = await GET();
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mockBalance).not.toHaveBeenCalled();
  expect(mockProfileBalance).not.toHaveBeenCalled();
});

it('rejects a header-selected organization with uppercase UUID when SSO policy is misconfigured', async () => {
  const mixedCaseOrganizationId = '11111111-1111-4111-8111-11111111111a';
  mockSsoPolicy.mockResolvedValue({
    status: 'misconfigured',
    organizationId: mixedCaseOrganizationId,
    reason: 'ambiguous_domain',
  });
  requestWith(controlToken({ organizationId: undefined }), {
    'X-KiloCode-OrganizationId': mixedCaseOrganizationId.toUpperCase(),
  });
  const response = await GET();
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mockSsoPolicy).toHaveBeenCalledWith(mixedCaseOrganizationId);
  expect(mockBalance).not.toHaveBeenCalled();
  expect(mockProfileBalance).not.toHaveBeenCalled();
});

it('rejects a header-selected SSO organization for a legacy personal token', async () => {
  mockSsoPolicy.mockResolvedValue({
    status: 'required',
    organizationId,
    source: 'self',
    sourceOrganizationId: organizationId,
    domains: ['example.com'],
  });
  const legacyToken = jwt.sign(
    {
      env: process.env.NODE_ENV,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      version: KILO_TOKEN_VERSION,
    },
    'balance-test-secret',
    { algorithm: 'HS256', expiresIn: 60 }
  );
  requestWith(legacyToken, { 'X-KiloCode-OrganizationId': organizationId });
  const response = await GET();
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mockSsoPolicy).toHaveBeenCalledWith(organizationId);
  expect(mockBalance).not.toHaveBeenCalled();
  expect(mockProfileBalance).not.toHaveBeenCalled();
});

it('fails closed when a header-selected organization SSO policy cannot be read', async () => {
  mockSsoPolicy.mockRejectedValue(new Error('policy lookup failed'));
  requestWith(controlToken({ organizationId: undefined }), {
    'X-KiloCode-OrganizationId': organizationId,
  });
  const response = await GET();
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mockBalance).not.toHaveBeenCalled();
  expect(mockProfileBalance).not.toHaveBeenCalled();
});

it('allows a header-selected non-SSO organization for a personal control token', async () => {
  mockSsoPolicy.mockResolvedValue({ status: 'not_required', organizationId });
  requestWith(controlToken({ organizationId: undefined }), {
    'X-KiloCode-OrganizationId': organizationId,
  });
  const response = await GET();
  expect(response.status).toBe(200);
  expect(mockSsoPolicy).toHaveBeenCalledWith(organizationId);
  expect(mockProfileBalance).toHaveBeenCalledWith(organizationId, user);
  expect(mockBalance).not.toHaveBeenCalled();
});

it('accepts the actual control issuer output with its environment and pepper claims', async () => {
  const now = Math.floor(Date.now() / 1000);
  const principal = jwt.sign(
    buildModernKiloTokenPayload({
      userId: user.id,
      pepper: user.api_token_pepper,
      env: process.env.NODE_ENV,
      audience: 'kilo-api',
      issuedAt: now,
      expiresAt: now + 60,
      tokenPurpose: 'human-api',
      credentialExchange: true,
    }),
    'balance-test-secret',
    { algorithm: 'HS256' }
  );
  const issued = await createControlTokenForRequest(user as User, 'cloud-agent-next', {
    headers: new Headers({ Authorization: `Bearer ${principal}` }),
    tokenSource: 'cloud-agent',
  });
  expect(jwt.verify(issued.token, 'balance-test-secret')).toMatchObject({
    aud: 'cloud-agent-next',
    env: process.env.NODE_ENV,
    apiTokenPepper: user.api_token_pepper,
    credentialExchange: false,
  });
  requestWith(issued.token);
  expect((await GET()).status).toBe(200);
  expect((await getGenericBalance()).status).toBe(401);
});
