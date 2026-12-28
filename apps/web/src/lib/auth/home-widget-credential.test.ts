import { liveDeviceSessionCondition } from '@kilocode/db/device-session-condition';
import { device_refresh_tokens, device_sessions, type User } from '@kilocode/db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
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
  ...(jest.requireActual(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  ) as object),
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) => mockSsoPolicy(...args),
  resolveSsoAuthorityForDomain: jest.fn(async () => ({ status: 'not_required' })),
}));
jest.mock('./email-signin-eligibility', () => ({
  checkDomainSignInEligibility: (...args: unknown[]) => mockEligibility(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/user-sso-authority', () => {
  const actual = jest.requireActual<{
    ssoAuthorityForUser: (...args: unknown[]) => unknown;
  }>('@kilocode/web-shared/lib/uts-bff/user-sso-authority');
  return {
    ...actual,
    ssoClaimsLateral: () => ({ claims: 'sso_claims' }),
    ssoClaimsJoinCondition: 'sso_claims_join_condition',
    userEmailDomain: 'user_email_domain',
  };
});
const originalEnv = process.env;
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(),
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
const selectPrincipal = jest.mocked(db.select);
const effectiveMembership = jest.mocked(loadEffectiveMembershipRows);

type WidgetPrincipalRow = {
  id: string;
  blocked_at: string | null;
  blocked_reason: string | null;
  api_token_pepper: string | null;
  google_user_email: string;
  ssoClaims: Array<{
    id: string;
    domain: string;
    matchedDomain: string;
    parentOrganizationId: string | null;
    workosOrganizationId: string | null;
  }> | null;
  ssoDomain: string | null;
};

const principalRow: WidgetPrincipalRow = {
  id: user.id,
  blocked_at: null,
  blocked_reason: null,
  api_token_pepper: 'current-pepper',
  google_user_email: user.google_user_email,
  ssoClaims: [],
  ssoDomain: 'example.com',
};
let principalRows: WidgetPrincipalRow[] = [];
let joinedTables: unknown[] = [];
let joinedSql: string[] = [];
let joinedParams: unknown[][] = [];
let leftJoined: Array<{ lateral: unknown; condition: unknown }> = [];

function createSelectChain() {
  const chain: Record<string, jest.Mock> = {};
  chain.from = jest.fn(() => chain);
  chain.innerJoin = jest.fn((table: unknown, condition: unknown) => {
    joinedTables.push(table);
    const query = new PgDialect().sqlToQuery(condition as never);
    joinedSql.push(query.sql);
    joinedParams.push(query.params);
    return chain;
  });
  chain.leftJoinLateral = jest.fn((lateral: unknown, condition: unknown) => {
    leftJoined.push({ lateral, condition });
    return chain;
  });
  chain.where = jest.fn(() => chain);
  chain.limit = jest.fn(async () => principalRows);
  return chain;
}

function headers(token: string): Headers {
  return new Headers({ Authorization: `Bearer ${token}` });
}

beforeEach(() => {
  process.env = { ...originalEnv, NEXTAUTH_SECRET: 'widget-contract-test-secret' };
  jest.clearAllMocks();
  principalRows = [{ ...principalRow }];
  joinedTables = [];
  joinedSql = [];
  joinedParams = [];
  leftJoined = [];
  selectPrincipal.mockImplementation(() => createSelectChain() as never);
  effectiveMembership.mockResolvedValue([{ role: 'owner', organizationId }]);
  mockSsoPolicy.mockResolvedValue({ status: 'not_required', organizationId });
  mockEligibility.mockResolvedValue({ ok: true, existingUser: true });
  authority.mockResolvedValue({
    user,
    credentialKind: 'device-access',
    deviceSessionId,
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

  it.each(['user missing', 'blocked', 'pepper rotated', 'organization access removed'])(
    'rejects %s on every read',
    async failure => {
      const issued = await issueHomeWidgetCredential(user, organizationId);
      if (failure === 'user missing') principalRows = [];
      if (failure === 'blocked') principalRows = [{ ...principalRow, blocked_reason: 'blocked' }];
      if (failure === 'pepper rotated')
        principalRows = [{ ...principalRow, api_token_pepper: 'rotated' }];
      if (failure === 'organization access removed') effectiveMembership.mockResolvedValue([]);
      await expect(authenticateHomeWidget(headers(issued.token))).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
    }
  );

  it('reads the user, device session, and live refresh token in one joined query', async () => {
    const issued = await issueHomeWidgetCredential(user, organizationId);
    joinedTables = [];
    joinedSql = [];
    joinedParams = [];
    leftJoined = [];
    selectPrincipal.mockClear();
    await expect(authenticateHomeWidget(headers(issued.token))).resolves.toMatchObject({
      userId: user.id,
      organizationId,
    });
    expect(selectPrincipal).toHaveBeenCalledTimes(1);
    expect(joinedTables).toEqual([device_sessions, device_refresh_tokens]);
    expect(joinedSql).toHaveLength(2);
    const expectedSessionQuery = new PgDialect().sqlToQuery(
      liveDeviceSessionCondition({ deviceSessionId, userId: user.id })
    );
    expect(joinedSql[0]).toBe(expectedSessionQuery.sql);
    expect(joinedParams[0]).toEqual(expectedSessionQuery.params);
    expect(joinedSql[0]).toMatch(/revoked_at.+is null/i);
    expect(joinedSql[0]).toMatch(/device_sessions.+kilo_user_id/);
    expect(joinedSql[1]).toMatch(/consumed_at.+is null/);
    expect(joinedSql[1]).toMatch(/expires_at.+>/);
    expect(joinedSql[1]).toMatch(/device_refresh_tokens.+device_session_id.+device_sessions/);
    expect(leftJoined).toEqual([
      { lateral: { claims: 'sso_claims' }, condition: 'sso_claims_join_condition' },
    ]);
  });

  it('passes folded domain SSO authority to sign-in eligibility', async () => {
    const issued = await issueHomeWidgetCredential(user, null);
    mockEligibility.mockClear();
    await expect(authenticateHomeWidget(headers(issued.token))).resolves.toMatchObject({
      userId: user.id,
      organizationId: null,
    });
    expect(mockEligibility).toHaveBeenCalledWith('widget@example.com', {
      knownExistingUser: { google_user_email: 'widget@example.com' },
      preloadedSsoAuthority: { status: 'not_required', domain: 'example.com' },
    });
  });

  it('omits preloaded authority when the folded SQL read cannot prove the domain', async () => {
    const issued = await issueHomeWidgetCredential(user, null);
    principalRows = [{ ...principalRow, ssoClaims: null, ssoDomain: 'other.example' }];
    mockEligibility.mockClear();
    await expect(authenticateHomeWidget(headers(issued.token))).resolves.toMatchObject({
      userId: user.id,
      organizationId: null,
    });
    expect(mockEligibility).toHaveBeenCalledWith('widget@example.com', {
      knownExistingUser: { google_user_email: 'widget@example.com' },
    });
  });

  it('overlaps the joined principal read with the organization policy reads', async () => {
    const issued = await issueHomeWidgetCredential(user, organizationId);
    effectiveMembership.mockClear();
    mockSsoPolicy.mockClear();
    selectPrincipal.mockClear();
    let resolvePrincipal!: (rows: WidgetPrincipalRow[]) => void;
    const principalDeferred = new Promise<WidgetPrincipalRow[]>(resolve => {
      resolvePrincipal = resolve;
    });
    selectPrincipal.mockImplementation(() => {
      const chain = createSelectChain();
      chain.limit = jest.fn(() => principalDeferred);
      return chain as never;
    });
    let resolveMembership!: (rows: Awaited<ReturnType<typeof loadEffectiveMembershipRows>>) => void;
    effectiveMembership.mockReturnValue(
      new Promise<Awaited<ReturnType<typeof loadEffectiveMembershipRows>>>(resolve => {
        resolveMembership = resolve;
      })
    );
    let resolvePolicy!: (policy: { status: string; organizationId: string }) => void;
    mockSsoPolicy.mockReturnValue(
      new Promise(resolve => {
        resolvePolicy = resolve;
      })
    );
    const receipt = authenticateHomeWidget(headers(issued.token));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(selectPrincipal).toHaveBeenCalledTimes(1);
    expect(effectiveMembership).toHaveBeenCalledTimes(1);
    expect(effectiveMembership).toHaveBeenCalledWith(user.id, organizationId);
    expect(mockSsoPolicy).toHaveBeenCalledTimes(1);
    expect(mockSsoPolicy).toHaveBeenCalledWith(organizationId);
    resolvePrincipal([{ ...principalRow }]);
    resolveMembership([{ role: 'owner', organizationId }]);
    resolvePolicy({ status: 'not_required', organizationId });
    await expect(receipt).resolves.toMatchObject({ userId: user.id, organizationId });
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

  it.each(['BLOCKED', 'SSO_ERROR'])(
    'rejects organization receipt when the account domain becomes ineligible (%s)',
    async errorCode => {
      const issued = await issueHomeWidgetCredential(user, organizationId);
      mockEligibility.mockResolvedValue({ ok: false, status: 403, errorCode });

      await expect(authenticateHomeWidget(headers(issued.token))).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
    }
  );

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
      selectPrincipal.mockClear();
      await expect(authenticateHomeWidget(headers(issued.token))).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(selectPrincipal).not.toHaveBeenCalled();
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
      selectPrincipal.mockClear();
      await expect(authenticateHomeWidget(headers(token))).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(selectPrincipal).not.toHaveBeenCalled();
    }
  );

  it('rejects a credential that carries no device session before database access', async () => {
    const issued = await issueHomeWidgetCredential(user, null);
    const claims = jwt.verify(issued.token, 'widget-contract-test-secret');
    if (typeof claims === 'string') throw new Error('claims missing');
    delete claims.deviceSessionId;
    const token = jwt.sign(claims, 'widget-contract-test-secret');
    selectPrincipal.mockClear();
    await expect(authenticateHomeWidget(headers(token))).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(selectPrincipal).not.toHaveBeenCalled();
  });

  it('answers a retryable unavailable for a UTS credential without a UTS transport', async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const uts = `${encode({ alg: 'EdDSA', typ: 'at+jwt' })}.${encode({ sub: user.id })}.signature`;
    selectPrincipal.mockClear();
    await expect(authenticateHomeWidget(headers(uts))).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(selectPrincipal).not.toHaveBeenCalled();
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
