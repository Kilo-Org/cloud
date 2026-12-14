import type { User, DeviceSession, DeviceRefreshToken } from '@kilocode/db/schema';
import jwt from 'jsonwebtoken';
import { getResourceDelegationAuthority } from './resource-delegation';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { validateAuthorizationHeader } from '@kilocode/web-shared/lib/tokens';
import {
  authenticateHomeWidget,
  issueHomeWidgetCredential,
  HOME_WIDGET_AUDIENCE,
  HOME_WIDGET_CREDENTIAL_SECONDS,
} from './home-widget-credential';

const mockSsoPolicy = jest.fn();
const mockEligibility = jest.fn();

jest.mock('./resource-delegation', () => ({ getResourceDelegationAuthority: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => ({
  loadEffectiveMembershipRows: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) => mockSsoPolicy(...args),
  resolveSsoAuthorityForDomain: jest.fn(async () => ({ status: 'not_required' })),
}));
jest.mock('./email-signin-eligibility', () => ({
  checkDomainSignInEligibility: (...args: unknown[]) => mockEligibility(...args),
}));
const originalEnv = process.env;
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: {
      kilocode_users: { findFirst: jest.fn() },
      device_sessions: { findFirst: jest.fn() },
      device_refresh_tokens: { findFirst: jest.fn() },
    },
  },
}));
import { db } from '@kilocode/web-shared/lib/drizzle';

const user = {
  id: 'oauth/widget-user',
  api_token_pepper: 'current-pepper',
  blocked_at: null,
  blocked_reason: null,
  google_user_email: 'widget@example.com',
} as User;
const organizationId = '11111111-1111-4111-8111-111111111111';
const deviceSessionId = '22222222-2222-4222-8222-222222222222';
const authority = jest.mocked(getResourceDelegationAuthority);
const currentUser = jest.mocked(db.query.kilocode_users.findFirst);
const session = jest.mocked(db.query.device_sessions.findFirst);
const refresh = jest.mocked(db.query.device_refresh_tokens.findFirst);
const effectiveMembership = jest.mocked(loadEffectiveMembershipRows);

function headers(token: string): Headers {
  return new Headers({ Authorization: `Bearer ${token}` });
}

beforeEach(() => {
  process.env = { ...originalEnv, NEXTAUTH_SECRET: 'widget-contract-test-secret' };
  jest.clearAllMocks();
  currentUser.mockResolvedValue(user);
  session.mockResolvedValue({ id: deviceSessionId } as DeviceSession);
  refresh.mockResolvedValue({ token_hash: 'unconsumed' } as DeviceRefreshToken);
  effectiveMembership.mockResolvedValue([{ role: 'owner', organizationId }]);
  mockSsoPolicy.mockResolvedValue({ status: 'not_required', organizationId });
  mockEligibility.mockResolvedValue({ ok: true, existingUser: true });
  authority.mockResolvedValue({
    user,
    credentialKind: 'device-access',
    deviceSessionId,
    isModern: false,
    runtimeAdmission: {
      source: 'user',
      authorizationUserId: user.id,
      authorizationPepper: user.api_token_pepper,
    },
  });
});

afterEach(() => {
  process.env = originalEnv;
});

describe('dedicated Home widget credential', () => {
  it('binds verified device/account/org authority, lasts thirty days, and cannot authorize ordinary APIs', async () => {
    const requestHeaders = headers('source-access-token');
    const issued = await issueHomeWidgetCredential(user, organizationId, requestHeaders);
    expect(authority).toHaveBeenCalledWith(user, { headers: requestHeaders, organizationId });
    const claims = jwt.verify(issued.token, 'widget-contract-test-secret', {
      audience: HOME_WIDGET_AUDIENCE,
    });
    expect(claims).toMatchObject({
      widgetUserId: user.id,
      deviceSessionId,
      organizationId,
      tokenPurpose: 'home-widget',
    });
    if (typeof claims === 'string' || claims.exp === undefined || claims.iat === undefined)
      throw new Error('claims missing');
    expect(claims.exp - claims.iat).toBe(HOME_WIDGET_CREDENTIAL_SECONDS);
    expect(issued.expiresAt).toBe(claims.exp * 1000);
    expect(await authenticateHomeWidget(headers(issued.token))).toEqual({
      userId: user.id,
      organizationId,
      grantId: null,
      grantRevision: null,
      grantExpiresAt: null,
    });
    await expect(validateAuthorizationHeader(headers(issued.token))).resolves.toHaveProperty(
      'error'
    );
  });

  it('refuses browser or human API principals without a native device session', async () => {
    authority.mockResolvedValue({
      user,
      credentialKind: 'human-api',
      isModern: false,
      runtimeAdmission: {
        source: 'user',
        authorizationUserId: user.id,
        authorizationPepper: user.api_token_pepper,
      },
    });
    await expect(issueHomeWidgetCredential(user, null, new Headers())).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it.each([
    ['another organization', '22222222-2222-4222-8222-222222222222'],
    ['the personal account', null],
  ])('refuses an organization-scoped credential minting for %s', async (_target, requested) => {
    authority.mockResolvedValue({
      user,
      credentialKind: 'device-access',
      deviceSessionId,
      organizationId,
      isModern: false,
      runtimeAdmission: {
        source: 'user',
        authorizationUserId: user.id,
        authorizationPepper: user.api_token_pepper,
      },
    });
    await expect(issueHomeWidgetCredential(user, requested)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it.each([
    'user missing',
    'blocked',
    'pepper rotated',
    'session revoked',
    'session expired',
    'organization access removed',
  ])('rejects %s on every read', async failure => {
    const issued = await issueHomeWidgetCredential(user, organizationId);
    if (failure === 'user missing') currentUser.mockResolvedValue(undefined);
    if (failure === 'blocked')
      currentUser.mockResolvedValue({ ...user, blocked_reason: 'blocked' });
    if (failure === 'pepper rotated')
      currentUser.mockResolvedValue({ ...user, api_token_pepper: 'rotated' });
    if (failure === 'session revoked') session.mockResolvedValue(undefined);
    if (failure === 'session expired') refresh.mockResolvedValue(undefined);
    if (failure === 'organization access removed') effectiveMembership.mockResolvedValue([]);
    await expect(authenticateHomeWidget(headers(issued.token))).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('decides organization access through the shared effective-membership rule', async () => {
    const issued = await issueHomeWidgetCredential(user, organizationId);
    // The shared rule resolves a direct row and a role inherited from a live parent; receipt
    // consults it rather than a direct-only membership read.
    effectiveMembership.mockClear();
    effectiveMembership.mockResolvedValue([{ role: 'owner', organizationId }]);
    await expect(authenticateHomeWidget(headers(issued.token))).resolves.toMatchObject({
      userId: user.id,
      organizationId,
    });
    expect(effectiveMembership).toHaveBeenCalledWith(user.id, organizationId);
  });

  it('rejects receipt when the live organization SSO policy requires SSO', async () => {
    const issued = await issueHomeWidgetCredential(user, organizationId);
    mockSsoPolicy.mockResolvedValue({ status: 'required', organizationId });
    await expect(authenticateHomeWidget(headers(issued.token))).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('answers a retryable 503 when the signing secret is unavailable', async () => {
    const issued = await issueHomeWidgetCredential(user, null);
    const secret = process.env.NEXTAUTH_SECRET;
    delete process.env.NEXTAUTH_SECRET;
    try {
      currentUser.mockClear();
      await expect(authenticateHomeWidget(headers(issued.token))).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(currentUser).not.toHaveBeenCalled();
    } finally {
      if (secret !== undefined) process.env.NEXTAUTH_SECRET = secret;
    }
  });

  it.each(['wrong audience', 'wrong environment', 'expired', 'future issuance', 'wrong signature'])(
    'rejects %s before database access',
    async failure => {
      const issued = await issueHomeWidgetCredential(user, null);
      const claims = jwt.verify(issued.token, 'widget-contract-test-secret');
      if (typeof claims === 'string') throw new Error('claims missing');
      if (failure === 'wrong audience') claims.aud = 'kilo-api';
      if (failure === 'wrong environment') claims.env = 'other-environment';
      if (failure === 'expired') claims.exp = Math.floor(Date.now() / 1000) - 1;
      if (failure === 'future issuance') claims.iat = Math.floor(Date.now() / 1000) + 60;
      const token = jwt.sign(
        claims,
        failure === 'wrong signature' ? 'wrong-secret' : 'widget-contract-test-secret'
      );
      currentUser.mockClear();
      await expect(authenticateHomeWidget(headers(token))).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(currentUser).not.toHaveBeenCalled();
    }
  );

  it('rejects a credential that carries no device session before database access', async () => {
    const issued = await issueHomeWidgetCredential(user, null);
    const claims = jwt.verify(issued.token, 'widget-contract-test-secret');
    if (typeof claims === 'string') throw new Error('claims missing');
    delete claims.deviceSessionId;
    const token = jwt.sign(claims, 'widget-contract-test-secret');
    currentUser.mockClear();
    await expect(authenticateHomeWidget(headers(token))).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(currentUser).not.toHaveBeenCalled();
  });

  it('answers a retryable unavailable for a UTS credential without a UTS transport', async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const uts = `${encode({ alg: 'EdDSA', typ: 'at+jwt' })}.${encode({ sub: user.id })}.signature`;
    currentUser.mockClear();
    await expect(authenticateHomeWidget(headers(uts))).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(currentUser).not.toHaveBeenCalled();
  });

  it('still accepts a legacy credential', async () => {
    const issued = await issueHomeWidgetCredential(user, null);
    await expect(authenticateHomeWidget(headers(issued.token))).resolves.toMatchObject({
      userId: user.id,
      organizationId: null,
    });
  });

  it('refuses a personal legacy credential when the account domain became SSO-required', async () => {
    const issued = await issueHomeWidgetCredential(user, null);
    mockEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-bound',
    });
    await expect(authenticateHomeWidget(headers(issued.token))).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });
});
