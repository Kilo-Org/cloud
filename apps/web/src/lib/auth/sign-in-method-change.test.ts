jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveSsoAuthorityForDomain: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: jest.fn(),
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  recordAuthEvent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  recordAdminAction: jest.fn(),
  userActionTarget: (userId: string) => ({ type: 'user', id: userId }),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: {
      organizations: {
        findFirst: jest.fn(),
      },
    },
  },
}));

import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import { authorizeSignInMethodChange, recordSignInMethodChange } from './sign-in-method-change';

const mockResolveAuthority = jest.mocked(resolveSsoAuthorityForDomain);
const mockCreateAuditLog = jest.mocked(createAuditLog);
const mockRecordAuthEvent = jest.mocked(recordAuthEvent);
const mockFindOrganization = jest.mocked(db.query.organizations.findFirst);

const requiredAuthority = {
  status: 'required' as const,
  domain: 'example.com',
  sourceOrganizationId: 'org-1',
  workosOrganizationId: null,
};

const user = {
  id: 'user-1',
  google_user_email: 'member@example.com',
  google_user_name: 'Member',
  is_admin: false,
  is_super_admin: false,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockResolveAuthority.mockResolvedValue(requiredAuthority);
  mockFindOrganization.mockResolvedValue({
    settings: { allow_non_sso_sign_in_methods: false },
  } as never);
});

describe('authorizeSignInMethodChange and recordSignInMethodChange', () => {
  it('reuses the authority resolved by authorization without looking it up again', async () => {
    const authorization = await authorizeSignInMethodChange({
      user,
      change: 'unlink',
      provider: 'github',
    });
    expect(authorization).toEqual({ refusal: null, ssoAuthority: requiredAuthority });

    await recordSignInMethodChange({
      user,
      change: 'unlink',
      provider: 'github',
      ssoAuthority: authorization.ssoAuthority,
    });

    expect(mockResolveAuthority).toHaveBeenCalledTimes(1);
    expect(mockResolveAuthority).toHaveBeenCalledWith('example.com');
    expect(mockRecordAuthEvent).toHaveBeenCalledTimes(1);
    expect(mockCreateAuditLog).toHaveBeenCalledTimes(1);
    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'organization.user.unlink_sign_in_method',
        actor_id: user.id,
        organization_id: 'org-1',
      })
    );
  });

  it('does not resolve authority when the caller supplies an explicit null authority', async () => {
    await recordSignInMethodChange({
      user,
      change: 'link',
      provider: 'github',
      ssoAuthority: null,
    });

    expect(mockResolveAuthority).not.toHaveBeenCalled();
    expect(mockRecordAuthEvent).toHaveBeenCalledTimes(1);
    expect(mockCreateAuditLog).not.toHaveBeenCalled();
  });

  it('falls back to resolving authority when no authority is passed', async () => {
    await recordSignInMethodChange({
      user,
      change: 'link',
      provider: 'github',
    });

    expect(mockResolveAuthority).toHaveBeenCalledTimes(1);
    expect(mockRecordAuthEvent).toHaveBeenCalledTimes(1);
    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'organization.user.link_sign_in_method',
        organization_id: 'org-1',
      })
    );
  });

  it('refuses a link for an SSO-required domain that disallows non-SSO methods', async () => {
    const authorization = await authorizeSignInMethodChange({
      user,
      change: 'link',
      provider: 'github',
    });

    expect(authorization).toEqual({
      refusal: 'ssoLinkNotAllowed',
      ssoAuthority: requiredAuthority,
    });
    expect(mockFindOrganization).toHaveBeenCalledTimes(1);
  });

  it('allows the OpenAI link for an SSO-required domain', async () => {
    const authorization = await authorizeSignInMethodChange({
      user,
      change: 'link',
      provider: 'openai',
    });

    expect(authorization).toEqual({ refusal: null, ssoAuthority: requiredAuthority });
    expect(mockFindOrganization).not.toHaveBeenCalled();
  });
});
