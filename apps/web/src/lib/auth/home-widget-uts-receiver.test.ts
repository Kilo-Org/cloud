const mockVerify = jest.fn();
const mockMembershipRows = jest.fn();
const mockSsoPolicy = jest.fn();
const mockUser = jest.fn();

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
  mockUser.mockResolvedValue({ blocked_at: null, blocked_reason: null });
  mockMembershipRows.mockResolvedValue([{ role: 'owner', organizationId }]);
  mockSsoPolicy.mockResolvedValue({ status: 'not_required' });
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
    expect(mockSsoPolicy).not.toHaveBeenCalled();
  });

  it('reads no membership for a personal widget', async () => {
    verifyAs({ org: undefined }, null);
    const receipt = authenticateUtsHomeWidget('Bearer uts-token', 'uts-token');
    await expect(receipt).resolves.toMatchObject({ userId, organizationId: null });
    expect(mockMembershipRows).not.toHaveBeenCalled();
  });
});
