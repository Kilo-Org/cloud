jest.mock('@workos-inc/node', () => {
  const mockWorkOSInstance = {
    organizations: {
      listOrganizations: jest.fn(),
    },
  };

  return {
    WorkOS: jest.fn(() => mockWorkOSInstance),
    mockWorkOSInstance,
  };
});

jest.mock('@/lib/user', () => ({
  createOrUpdateUser: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  addSsoUserToOrganization: jest.fn(async () => false),
  getOrganizationById: jest.fn(async () => ({ id: 'org-local' })),
  getOrganizationMembers: jest.fn(async () => []),
  skipCustomerSourceSurveyForOrgJoin: jest.fn(async () => {}),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const domains = new Set(['example.com', 'second.example.com']);
  return {
    resolveSsoAuthorityForDomain: jest.fn(async (domain: string) =>
      domains.has(domain)
        ? {
            status: 'required',
            domain,
            sourceOrganizationId: 'org-local',
            workosOrganizationId: null,
          }
        : { status: 'not_required', domain }
    ),
  };
});

jest.mock('@/lib/organizations/workos-authority', () => ({
  lookupWorkosConnection: jest.fn(async (_organizationId: string, connectionId: string) => ({
    id: 'workos-org',
    connectionIds: connectionId === 'conn-123' ? [connectionId] : [],
    verifiedDomains: ['example.com'],
  })),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: jest.fn(async () => {}),
}));

jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendOrgSSOUserJoinedEmail: jest.fn(async () => {}),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

import { createOrUpdateUser } from '@/lib/user';
import {
  addSsoUserToOrganization,
  skipCustomerSourceSurveyForOrgJoin,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { processSSOUserLogin, verifyWorkOsSignInAuthority } from './sso';
import { WorkOS } from '@workos-inc/node';
import { getWorkOsClient } from '@/lib/workos';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

const mockCreateOrUpdateUser = jest.mocked(createOrUpdateUser);
const mockAddSsoUserToOrganization = jest.mocked(addSsoUserToOrganization);
const mockSkipCustomerSourceSurveyForOrgJoin = jest.mocked(skipCustomerSourceSurveyForOrgJoin);
const { mockWorkOSInstance } = jest.requireMock('@workos-inc/node') as {
  mockWorkOSInstance: { organizations: { listOrganizations: jest.Mock } };
};

function getMockListOrganizations() {
  return mockWorkOSInstance.organizations.listOrganizations;
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, WORKOS_API_KEY: 'workos-test-key' });
});

afterEach(() => jest.restoreAllMocks());

test('uses the selected WorkOS key and rejects a missing selected key before calling the SDK', async () => {
  const previousRead = globalThis.__kilocodeServerSecretRead;
  const missing = new Error('Selected WorkOS key is missing');
  const constructor = jest.mocked(WorkOS);
  try {
    await getWorkOsClient();
    expect(constructor).toHaveBeenLastCalledWith('workos-test-key');

    installServerSecretRead(async name => {
      expect(name).toBe('WORKOS_API_KEY');
      return 'selected-workos-test-key';
    });
    await getWorkOsClient();
    expect(constructor).toHaveBeenLastCalledWith('selected-workos-test-key');
    // A caller that passes a budget forwards it; a caller without one keeps the one-argument form.
    await getWorkOsClient({ timeout: 5_000, maxRetries: 0 });
    expect(constructor).toHaveBeenLastCalledWith('selected-workos-test-key', {
      timeout: 5_000,
      maxRetries: 0,
    });
    const calls = constructor.mock.calls.length;

    installServerSecretRead(async () => {
      throw missing;
    });
    await expect(getWorkOsClient()).rejects.toBe(missing);
    expect(constructor).toHaveBeenCalledTimes(calls);
  } finally {
    globalThis.__kilocodeServerSecretRead = previousRead;
  }
});

describe('processSSOUserLogin', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getMockListOrganizations().mockResolvedValue({
      data: [{ id: 'workos-org', name: 'Example Org', externalId: 'org-local' }],
    });
    mockCreateOrUpdateUser.mockResolvedValue({
      success: true,
      user: {
        id: 'user-workos',
        google_user_email: 'new-user@example.com',
        google_user_name: 'New User',
        blocked_reason: null,
      },
      isNew: true,
    } as Awaited<ReturnType<typeof createOrUpdateUser>>);
  });

  it('passes accepted Impact attribution through WorkOS account creation', async () => {
    const requestHeaders = new Headers({ 'x-forwarded-for': '203.0.113.10' });
    const accountInfo = {
      google_user_email: 'new-user@example.com',
      google_user_name: 'New User',
      google_user_image_url: 'https://example.com/avatar.png',
      hosted_domain: 'example.com',
      provider: 'workos' as const,
      provider_account_id: 'workos-user-123',
      organization_id: 'workos-org',
      connection_id: 'conn-123',
    };
    const trackingContext = {
      affiliateTouch: null,
      referralTouch: null,
      locale: 'en-US',
      countryCode: 'US',
    };

    await expect(
      processSSOUserLogin(accountInfo, requestHeaders, 'impact-click-123', trackingContext)
    ).resolves.toBe(true);

    expect(mockCreateOrUpdateUser).toHaveBeenCalledWith(
      accountInfo,
      undefined,
      true,
      requestHeaders,
      'impact-click-123',
      trackingContext
    );
    expect(mockAddSsoUserToOrganization).toHaveBeenCalledWith('org-local', 'user-workos', {
      isNewUser: true,
    });
  });

  it('provisions a user whose second claimed domain resolves to the authority', async () => {
    getMockListOrganizations().mockResolvedValue({
      data: [{ id: 'workos-org-second', name: 'Example Org', externalId: 'org-local' }],
    });

    await expect(
      processSSOUserLogin({
        google_user_email: 'new-user@second.example.com',
        google_user_name: 'New User',
        google_user_image_url: '',
        hosted_domain: 'second.example.com',
        provider: 'workos',
        provider_account_id: 'workos-user-second',
        organization_id: 'workos-org-second',
        connection_id: 'conn-123',
      })
    ).resolves.toBe(true);

    expect(mockAddSsoUserToOrganization).toHaveBeenCalledWith('org-local', 'user-workos', {
      isNewUser: true,
    });
  });

  it.each([true, false])(
    'forwards the invitation token for a WorkOS login with isNew=%s',
    async isNew => {
      mockCreateOrUpdateUser.mockResolvedValueOnce({
        success: true,
        user: {
          id: 'user-workos',
          google_user_email: 'new-user@example.com',
          google_user_name: 'New User',
          blocked_reason: null,
        },
        isNew,
      } as Awaited<ReturnType<typeof createOrUpdateUser>>);
      const accountInfo = {
        google_user_email: 'new-user@example.com',
        google_user_name: 'New User',
        google_user_image_url: 'https://example.com/avatar.png',
        hosted_domain: 'example.com',
        provider: 'workos' as const,
        provider_account_id: 'workos-user-123',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      };

      await expect(
        processSSOUserLogin(accountInfo, undefined, undefined, undefined, 'invite-token')
      ).resolves.toBe(true);
      expect(mockAddSsoUserToOrganization).toHaveBeenCalledWith('org-local', 'user-workos', {
        isNewUser: isNew,
        invitationToken: 'invite-token',
      });
      expect(mockSkipCustomerSourceSurveyForOrgJoin).not.toHaveBeenCalled();
    }
  );

  it('skips the customer-source survey when the user joins the org via SSO', async () => {
    mockAddSsoUserToOrganization.mockResolvedValueOnce(true);
    const accountInfo = {
      google_user_email: 'new-user@example.com',
      google_user_name: 'New User',
      google_user_image_url: 'https://example.com/avatar.png',
      hosted_domain: 'example.com',
      provider: 'workos' as const,
      provider_account_id: 'workos-user-123',
      organization_id: 'workos-org',
      connection_id: 'conn-123',
    };

    await expect(processSSOUserLogin(accountInfo)).resolves.toBe(true);

    expect(mockSkipCustomerSourceSurveyForOrgJoin).toHaveBeenCalledWith('user-workos');
  });

  it('refuses settlement when the profile organization is not the domain organization', async () => {
    await expect(
      processSSOUserLogin({
        google_user_email: 'new-user@example.com',
        google_user_name: 'New User',
        google_user_image_url: '',
        hosted_domain: 'example.com',
        provider: 'workos',
        provider_account_id: 'workos-user-123',
        organization_id: 'other-tenant-org',
        connection_id: 'conn-123',
      })
    ).resolves.toContain('error=OAUTH_ERROR');
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
  });

  it('refuses settlement when the connection does not belong to the organization', async () => {
    await expect(
      processSSOUserLogin({
        google_user_email: 'new-user@example.com',
        google_user_name: 'New User',
        google_user_image_url: '',
        hosted_domain: 'example.com',
        provider: 'workos',
        provider_account_id: 'workos-user-123',
        organization_id: 'workos-org',
        connection_id: 'conn-other-tenant',
      })
    ).resolves.toContain('error=OAUTH_ERROR');
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
  });

  it.each([
    ['organization_id', { organization_id: null, connection_id: 'conn-123' }],
    ['connection_id', { organization_id: 'workos-org', connection_id: null }],
    ['organization_id and connection_id', { organization_id: null, connection_id: null }],
  ])('refuses direct settlement when %s is missing', async (_label, ids) => {
    await expect(
      processSSOUserLogin({
        google_user_email: 'new-user@example.com',
        google_user_name: 'New User',
        google_user_image_url: '',
        hosted_domain: 'example.com',
        provider: 'workos',
        provider_account_id: 'workos-user-123',
        ...ids,
      })
    ).resolves.toContain('error=OAUTH_ERROR');
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
  });

  it('verifyWorkOsSignInAuthority accepts the domain organization and its live connection', async () => {
    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).resolves.toEqual({ organizationId: 'org-local', workOSOrganizationId: 'workos-org' });
  });

  it('verifyWorkOsSignInAuthority refuses a foreign tenant organization', async () => {
    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'other-tenant-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('SSO sign-in organization does not match the domain organization');
  });

  it('verifyWorkOsSignInAuthority refuses a connection outside the domain organization', async () => {
    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'workos-org',
        connection_id: 'conn-other-tenant',
      })
    ).rejects.toThrow('SSO sign-in connection does not belong to the domain organization');
  });

  it('verifyWorkOsSignInAuthority refuses an id-less parked proof with no preverified escape', async () => {
    const parked = {
      google_user_email: 'new-user@example.com',
      organization_id: null,
      connection_id: null,
    };
    await expect(verifyWorkOsSignInAuthority(parked)).rejects.toThrow(
      'SSO sign-in organization does not match the domain organization'
    );
    // Exactly one present id is refused too: settlement needs the exact
    // organization and connection pair rechecked live, never one alone.
    await expect(
      verifyWorkOsSignInAuthority({ ...parked, organization_id: 'workos-org' })
    ).rejects.toThrow('SSO sign-in connection is missing');
    await expect(
      verifyWorkOsSignInAuthority({ ...parked, connection_id: 'conn-123' })
    ).rejects.toThrow('SSO sign-in organization does not match the domain organization');
  });

  it('does not touch the customer-source survey when the user is already a member', async () => {
    mockAddSsoUserToOrganization.mockResolvedValueOnce(false);
    const accountInfo = {
      google_user_email: 'new-user@example.com',
      google_user_name: 'New User',
      google_user_image_url: 'https://example.com/avatar.png',
      hosted_domain: 'example.com',
      provider: 'workos' as const,
      provider_account_id: 'workos-user-123',
      organization_id: 'workos-org',
      connection_id: 'conn-123',
    };

    await expect(processSSOUserLogin(accountInfo)).resolves.toBe(true);

    expect(mockSkipCustomerSourceSurveyForOrgJoin).not.toHaveBeenCalled();
  });
});
