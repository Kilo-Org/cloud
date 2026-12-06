import type {
  User,
  DeviceSession,
  DeviceRefreshToken,
  Organization,
  OrganizationMembership,
} from '@kilocode/db/schema';
import jwt from 'jsonwebtoken';
import { validateAuthorizationHeader } from '@kilocode/web-shared/lib/tokens';
import {
  authenticateHomeWidget,
  HOME_WIDGET_AUDIENCE,
  HOME_WIDGET_CREDENTIAL_SECONDS,
} from './home-widget-credential';
const originalEnv = process.env;
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: {
      kilocode_users: { findFirst: jest.fn() },
      device_sessions: { findFirst: jest.fn() },
      device_refresh_tokens: { findFirst: jest.fn() },
      organizations: { findFirst: jest.fn() },
      organization_memberships: { findFirst: jest.fn() },
    },
  },
}));
import { db } from '@kilocode/web-shared/lib/drizzle';

const user = {
  id: 'oauth/widget-user',
  api_token_pepper: 'current-pepper',
  blocked_at: null,
  blocked_reason: null,
} as User;
const organizationId = '11111111-1111-4111-8111-111111111111';
const deviceSessionId = '22222222-2222-4222-8222-222222222222';
const currentUser = jest.mocked(db.query.kilocode_users.findFirst);
const session = jest.mocked(db.query.device_sessions.findFirst);
const refresh = jest.mocked(db.query.device_refresh_tokens.findFirst);
const organization = jest.mocked(db.query.organizations.findFirst);
const membership = jest.mocked(db.query.organization_memberships.findFirst);

function headers(token: string): Headers {
  return new Headers({ Authorization: `Bearer ${token}` });
}

/** The retired long-lived credential's exact wire, signed here so the verifier keeps its contract. */
function legacyCredential(organizationId: string | null = null) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const claims = {
    widgetUserId: user.id,
    apiTokenPepper: user.api_token_pepper,
    organizationId,
    deviceSessionId,
    env: process.env.NODE_ENV,
    tokenPurpose: 'home-widget' as const,
    aud: HOME_WIDGET_AUDIENCE,
    iat: issuedAt,
    exp: issuedAt + HOME_WIDGET_CREDENTIAL_SECONDS,
  };
  return {
    token: jwt.sign(claims, 'widget-contract-test-secret', { algorithm: 'HS256' }),
    expiresAt: claims.exp * 1000,
  };
}

beforeEach(() => {
  process.env = { ...originalEnv, NEXTAUTH_SECRET: 'widget-contract-test-secret' };
  jest.clearAllMocks();
  currentUser.mockResolvedValue(user);
  session.mockResolvedValue({ id: deviceSessionId } as DeviceSession);
  refresh.mockResolvedValue({ token_hash: 'unconsumed' } as DeviceRefreshToken);
  organization.mockResolvedValue({ id: organizationId } as Organization);
  membership.mockResolvedValue({ organization_id: organizationId } as OrganizationMembership);
});

afterEach(() => {
  process.env = originalEnv;
});

describe('dedicated Home widget credential', () => {
  it('accepts a well-formed legacy credential and refuses it on ordinary API auth', async () => {
    const issued = legacyCredential(organizationId);
    const claims = jwt.verify(issued.token, 'widget-contract-test-secret', {
      audience: HOME_WIDGET_AUDIENCE,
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

  it.each([
    'user missing',
    'blocked',
    'pepper rotated',
    'session revoked',
    'session expired',
    'org removed',
    'membership removed',
  ])('rejects %s on every read', async failure => {
    const issued = legacyCredential(organizationId);
    if (failure === 'user missing') currentUser.mockResolvedValue(undefined);
    if (failure === 'blocked')
      currentUser.mockResolvedValue({ ...user, blocked_reason: 'blocked' });
    if (failure === 'pepper rotated')
      currentUser.mockResolvedValue({ ...user, api_token_pepper: 'rotated' });
    if (failure === 'session revoked') session.mockResolvedValue(undefined);
    if (failure === 'session expired') refresh.mockResolvedValue(undefined);
    if (failure === 'org removed') organization.mockResolvedValue(undefined);
    if (failure === 'membership removed') membership.mockResolvedValue(undefined);
    await expect(authenticateHomeWidget(headers(issued.token))).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it.each(['wrong audience', 'wrong environment', 'expired', 'future issuance', 'wrong signature'])(
    'rejects %s before database access',
    async failure => {
      const issued = legacyCredential();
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
    const issued = legacyCredential();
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

  it('answers a retryable unavailable for a UTS credential while the UTS receiver is off', async () => {
    process.env.UTS_HOME_WIDGET_RECEIVER = 'off';
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const uts = `${encode({ alg: 'EdDSA', typ: 'at+jwt' })}.${encode({ sub: user.id })}.signature`;
    currentUser.mockClear();
    await expect(authenticateHomeWidget(headers(uts))).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(currentUser).not.toHaveBeenCalled();
  });

  it('still accepts a legacy credential while the UTS receiver is off', async () => {
    process.env.UTS_HOME_WIDGET_RECEIVER = 'off';
    const issued = legacyCredential();
    await expect(authenticateHomeWidget(headers(issued.token))).resolves.toMatchObject({
      userId: user.id,
      organizationId: null,
    });
  });
});
