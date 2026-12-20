const mockVerify = jest.fn();
const mockMembershipRows = jest.fn();
const mockSsoPolicy = jest.fn();
const mockUser = jest.fn();
const mockEligibility = jest.fn();
const mockDomainAuthority = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  kiloApiUserVerifier: () => ({
    status: 'ready',
    verifier: { verify: (...args: unknown[]) => mockVerify(...args) },
    prewarmFeedToken: jest.fn(),
  }),
}));

jest.mock('@kilocode/web-shared/lib/user/kilo-api-bearer-family', () => ({
  kiloApiBearerFamily: () => 'uts',
  prewarmsFeedToken: () => false,
}));

jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => ({
  loadEffectiveMembershipRows: (...args: unknown[]) => mockMembershipRows(...args),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) => mockSsoPolicy(...args),
  resolveSsoAuthorityForDomain: (...args: unknown[]) => mockDomainAuthority(...args),
}));
jest.mock('./email-signin-eligibility', () => ({
  checkDomainSignInEligibility: (...args: unknown[]) => mockEligibility(...args),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: {
      kilocode_users: { findFirst: (...args: unknown[]) => mockUser(...args) },
    },
  },
}));

import { KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';
import { authenticateUtsHomeWidget } from './home-widget-uts-receiver';

const userId = 'oauth/widget-user';
const organizationId = '11111111-1111-4111-8111-111111111111';
const grantId = '33333333-3333-4333-8333-333333333333';
const now = Math.floor(Date.now() / 1000);
const claims = {
  iss: 'https://uts.kiloapps.io',
  exp: now + 3600,
  aud: 'kilo-api',
  sub: userId,
  client_id: KILO_MOBILE_CLIENT_ID,
  iat: now,
  jti: '44444444-4444-4444-8444-444444444444',
  scope: 'kilo-api:home-widget.use',
  org: organizationId,
  sid: grantId,
  grant_rev: 3,
  grant_exp: now + 3600,
  auth_time: now,
  amr: ['pwd'],
  env: 'production',
};

function verifyAs(claimOverrides: Record<string, unknown>, org: string | null) {
  mockVerify.mockResolvedValue({
    ok: true,
    credential: 'access_token',
    issuerKind: 'uts',
    claims: { ...claims, ...claimOverrides },
    caller: {
      kind: 'user',
      subject: userId,
      clientId: KILO_MOBILE_CLIENT_ID,
      org,
      sessionId: null,
      actor: null,
    },
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUser.mockResolvedValue({
    blocked_at: null,
    blocked_reason: null,
    google_user_email: 'widget@example.com',
  });
  mockMembershipRows.mockResolvedValue([{ role: 'owner', organizationId }]);
  mockSsoPolicy.mockResolvedValue({ status: 'not_required' });
  mockEligibility.mockResolvedValue({ ok: true, existingUser: true });
  mockDomainAuthority.mockResolvedValue({ status: 'not_required', domain: 'example.com' });
  verifyAs({}, organizationId);
});

describe('UTS Home widget receipt', () => {
  it('accepts a role inherited from a live parent organization', async () => {
    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).resolves.toEqual({
      userId,
      organizationId,
      grantId,
      grantRevision: claims.grant_rev,
      grantExpiresAt: claims.grant_exp,
    });
    expect(mockMembershipRows).toHaveBeenCalledWith(userId, organizationId);
  });

  it('denies the receipt when the effective membership is gone', async () => {
    mockMembershipRows.mockResolvedValue([]);
    const receipt = authenticateUtsHomeWidget('Bearer uts-token', 'uts-token');
    await expect(receipt).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('overlaps the user, membership, and organization SSO policy reads', async () => {
    let resolveUser!: (value: unknown) => void;
    mockUser.mockReturnValue(
      new Promise(resolve => {
        resolveUser = resolve;
      })
    );
    let resolveMembership!: (value: unknown) => void;
    mockMembershipRows.mockReturnValue(
      new Promise(resolve => {
        resolveMembership = resolve;
      })
    );
    let resolveSso!: (value: unknown) => void;
    mockSsoPolicy.mockReturnValue(
      new Promise(resolve => {
        resolveSso = resolve;
      })
    );
    const receipt = authenticateUtsHomeWidget('Bearer uts-token', 'uts-token');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockUser).toHaveBeenCalled();
    expect(mockMembershipRows).toHaveBeenCalledWith(userId, organizationId);
    expect(mockSsoPolicy).toHaveBeenCalledWith(organizationId.toLowerCase());
    resolveUser({
      blocked_at: null,
      blocked_reason: null,
      google_user_email: 'widget@example.com',
    });
    resolveMembership([{ role: 'owner', organizationId }]);
    resolveSso({ status: 'not_required' });
    await expect(receipt).resolves.toMatchObject({ userId, organizationId });
  });

  it('admits an SSO-required organization with amr=["sso"] when sso_org is omitted or matches', async () => {
    mockSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId,
      source: 'self',
      sourceOrganizationId: organizationId,
      domains: ['example.com'],
      workosOrganizationId: 'org-bound',
    });

    verifyAs({ amr: ['sso'] }, organizationId);
    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).resolves.toMatchObject(
      {
        userId,
        organizationId,
      }
    );

    verifyAs({ amr: ['sso'], sso_org: 'org-bound' }, organizationId);
    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).resolves.toMatchObject(
      {
        userId,
        organizationId,
      }
    );
  });

  it('denies an SSO-required organization when the token signed in through a foreign WorkOS org', async () => {
    mockSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId,
      source: 'self',
      sourceOrganizationId: organizationId,
      domains: ['example.com'],
      workosOrganizationId: 'org-bound',
    });
    verifyAs({ amr: ['sso'], sso_org: 'org-foreign' }, organizationId);

    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('admits a personal widget for an SSO-required domain with amr=["sso"] when sso_org is omitted or matches', async () => {
    mockEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-bound',
    });
    mockDomainAuthority.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: organizationId,
      workosOrganizationId: 'org-bound',
    });

    verifyAs({ org: undefined, amr: ['sso'] }, null);
    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).resolves.toMatchObject(
      {
        userId,
        organizationId: null,
      }
    );

    verifyAs({ org: undefined, amr: ['sso'], sso_org: 'org-bound' }, null);
    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).resolves.toMatchObject(
      {
        userId,
        organizationId: null,
      }
    );
  });

  it('denies a personal widget for an SSO-required domain with a foreign WorkOS org', async () => {
    verifyAs({ org: undefined, amr: ['sso'], sso_org: 'org-foreign' }, null);
    mockEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-bound',
    });
    mockDomainAuthority.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: organizationId,
      workosOrganizationId: 'org-bound',
    });

    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('returns SERVICE_UNAVAILABLE for a personal widget when WorkOS domain authority is unresolved (503)', async () => {
    verifyAs({ org: undefined, amr: ['sso'] }, null);
    mockEligibility.mockResolvedValue({
      ok: false,
      status: 503,
      errorCode: 'SSO_ERROR',
    });
    mockDomainAuthority.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: organizationId,
      workosOrganizationId: 'org-bound',
    });

    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('denies a personal widget when local WorkOS authority is unbound or disagrees with live eligibility', async () => {
    verifyAs({ org: undefined, amr: ['sso'] }, null);
    mockEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-bound',
    });
    mockDomainAuthority.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: organizationId,
      workosOrganizationId: null,
    });

    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });

    mockDomainAuthority.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: organizationId,
      workosOrganizationId: 'org-different',
    });

    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('denies a personal widget for an SSO-required domain without SSO provenance', async () => {
    verifyAs({ org: undefined }, null);
    mockEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-bound',
    });
    mockDomainAuthority.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: organizationId,
      workosOrganizationId: 'org-bound',
    });

    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('reads no membership for a personal widget', async () => {
    verifyAs({ org: undefined }, null);
    const receipt = authenticateUtsHomeWidget('Bearer uts-token', 'uts-token');
    await expect(receipt).resolves.toMatchObject({ userId, organizationId: null });
    expect(mockMembershipRows).not.toHaveBeenCalled();
  });

  it('resolves a non-Gmail domain authority once and passes it to sign-in eligibility', async () => {
    verifyAs({ org: undefined, amr: ['sso'] }, null);
    mockEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-bound',
    });
    const authority = {
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: organizationId,
      workosOrganizationId: 'org-bound',
    };
    mockDomainAuthority.mockResolvedValue(authority);

    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).resolves.toMatchObject(
      { userId, organizationId: null }
    );
    expect(mockDomainAuthority).toHaveBeenCalledTimes(1);
    expect(mockDomainAuthority).toHaveBeenCalledWith('example.com');
    expect(mockEligibility).toHaveBeenCalledWith('widget@example.com', {
      knownExistingUser: { google_user_email: 'widget@example.com' },
      preloadedSsoAuthority: authority,
    });
  });

  it('skips domain SSO authority resolution for Gmail personal accounts', async () => {
    verifyAs({ org: undefined, amr: ['sso'] }, null);
    mockUser.mockResolvedValue({
      blocked_at: null,
      blocked_reason: null,
      google_user_email: 'widget@gmail.com',
    });
    mockEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-bound',
    });
    mockDomainAuthority.mockResolvedValue({
      status: 'required',
      domain: 'gmail.com',
      sourceOrganizationId: organizationId,
      workosOrganizationId: 'org-bound',
    });

    await expect(authenticateUtsHomeWidget('Bearer uts-token', 'uts-token')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockDomainAuthority).not.toHaveBeenCalled();
    expect(mockEligibility).toHaveBeenCalledWith('widget@gmail.com', {
      knownExistingUser: { google_user_email: 'widget@gmail.com' },
    });
  });
});
