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
    verifiedDomains: ['example.com', 'second.example.com'],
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
  getOrganizationMembers,
  skipCustomerSourceSurveyForOrgJoin,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { processSSOUserLogin, verifyWorkOsSignInAuthority } from './sso';
import { WorkOS } from '@workos-inc/node';
import { getWorkOsClient } from '@/lib/workos';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { lookupWorkosConnection } from '@/lib/organizations/workos-authority';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { sendOrgSSOUserJoinedEmail } from '@kilocode/web-shared/lib/email';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

const mockCreateOrUpdateUser = jest.mocked(createOrUpdateUser);
const mockAddSsoUserToOrganization = jest.mocked(addSsoUserToOrganization);
const mockSkipCustomerSourceSurveyForOrgJoin = jest.mocked(skipCustomerSourceSurveyForOrgJoin);
const { mockWorkOSInstance } = jest.requireMock('@workos-inc/node') as {
  mockWorkOSInstance: { organizations: { listOrganizations: jest.Mock } };
};

function getMockListOrganizations() {
  return mockWorkOSInstance.organizations.listOrganizations;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 50) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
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
      afterJoin: expect.any(Function),
    });
  });

  it('provisions a user whose second claimed domain resolves to the authority', async () => {
    getMockListOrganizations().mockResolvedValue({
      data: [{ id: 'workos-org-second', name: 'Example Org', externalId: 'org-local' }],
    });
    jest.mocked(lookupWorkosConnection).mockResolvedValueOnce({
      id: 'workos-org-second',
      connectionIds: ['conn-123'],
      verifiedDomains: ['example.com', 'second.example.com'],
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
      afterJoin: expect.any(Function),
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
        afterJoin: expect.any(Function),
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

  it('refuses settlement when the live WorkOS domain verification is revoked', async () => {
    jest.mocked(lookupWorkosConnection).mockResolvedValueOnce({
      id: 'workos-org',
      connectionIds: ['conn-123'],
      verifiedDomains: ['example.com'],
    });
    await expect(
      processSSOUserLogin({
        google_user_email: 'new-user@second.example.com',
        google_user_name: 'New User',
        google_user_image_url: '',
        hosted_domain: 'second.example.com',
        provider: 'workos',
        provider_account_id: 'workos-user-123',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).resolves.toContain('error=OAUTH_ERROR');
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
  });

  it('refuses settlement for a malformed email address', async () => {
    await expect(
      processSSOUserLogin({
        google_user_email: 'a@b@example.com',
        google_user_name: 'New User',
        google_user_image_url: '',
        hosted_domain: 'example.com',
        provider: 'workos',
        provider_account_id: 'workos-user-123',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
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

  it('verifyWorkOsSignInAuthority refuses a connection whose domain verification was revoked', async () => {
    jest.mocked(lookupWorkosConnection).mockResolvedValueOnce({
      id: 'workos-org',
      connectionIds: ['conn-123'],
      verifiedDomains: [],
    });
    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('SSO sign-in connection does not belong to the domain organization');
  });

  it('verifyWorkOsSignInAuthority refuses a connection whose live organization disagrees', async () => {
    jest.mocked(lookupWorkosConnection).mockResolvedValueOnce({
      id: 'other-workos-org',
      connectionIds: ['conn-123'],
      verifiedDomains: ['example.com'],
    });
    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('SSO sign-in connection does not belong to the domain organization');
  });

  it('verifyWorkOsSignInAuthority refuses a local authority bound to another WorkOS organization', async () => {
    jest.mocked(resolveSsoAuthorityForDomain).mockResolvedValueOnce({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-local',
      workosOrganizationId: 'other-workos-org',
    });
    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('WorkOS organization does not match the active SSO authority');
  });

  it('verifyWorkOsSignInAuthority accepts matching local WorkOS organization authority and uppercase domains', async () => {
    jest.mocked(resolveSsoAuthorityForDomain).mockResolvedValueOnce({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-local',
      workosOrganizationId: 'workos-org',
    });
    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'New-User@EXAMPLE.COM',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).resolves.toEqual({ organizationId: 'org-local', workOSOrganizationId: 'workos-org' });
    expect(jest.mocked(resolveSsoAuthorityForDomain)).toHaveBeenCalledWith('example.com');
    expect(getMockListOrganizations()).toHaveBeenCalledWith({ domains: ['example.com'] });
  });

  it.each([
    'example.com',
    '@example.com',
    'user@',
    'a@b@example.com',
    ' user@example.com',
    'user@example.com ',
    'user@not a domain.com',
    'user@-bad.example.com',
  ])('verifyWorkOsSignInAuthority rejects malformed email %p', async email => {
    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: email,
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('Invalid email address');
    expect(getMockListOrganizations()).not.toHaveBeenCalled();
    expect(jest.mocked(resolveSsoAuthorityForDomain)).not.toHaveBeenCalled();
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

  it('overlaps the WorkOS organization lookup with the local authority lookup', async () => {
    const listDeferred = deferred<{
      data: { id: string; name: string; externalId: string }[];
    }>();
    const authorityDeferred = deferred<{
      status: 'required';
      domain: string;
      sourceOrganizationId: string;
      workosOrganizationId: string | null;
    }>();
    let listStarted = false;
    let authorityStarted = false;
    getMockListOrganizations().mockImplementationOnce(() => {
      listStarted = true;
      return listDeferred.promise;
    });
    jest.mocked(resolveSsoAuthorityForDomain).mockImplementationOnce(() => {
      authorityStarted = true;
      return authorityDeferred.promise;
    });

    const verification = verifyWorkOsSignInAuthority({
      google_user_email: 'new-user@example.com',
      organization_id: 'workos-org',
      connection_id: 'conn-123',
    });
    await flushMicrotasks();
    const overlapped = listStarted && authorityStarted;

    listDeferred.resolve({
      data: [{ id: 'workos-org', name: 'Example Org', externalId: 'org-local' }],
    });
    authorityDeferred.resolve({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-local',
      workosOrganizationId: null,
    });

    await expect(verification).resolves.toEqual({
      organizationId: 'org-local',
      workOSOrganizationId: 'workos-org',
    });
    expect(overlapped).toBe(true);
  });

  it('does not start either authority lookup for an invalid email', async () => {
    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'user@',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('Invalid email address');
    expect(getMockListOrganizations()).not.toHaveBeenCalled();
    expect(jest.mocked(resolveSsoAuthorityForDomain)).not.toHaveBeenCalled();
  });

  it('preserves WorkOS lookup error precedence when both lookups reject', async () => {
    const workosError = new Error('WorkOS unavailable');
    const authorityError = new Error('Authority unavailable');
    getMockListOrganizations().mockRejectedValueOnce(workosError);
    jest.mocked(resolveSsoAuthorityForDomain).mockRejectedValueOnce(authorityError);

    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).rejects.toBe(workosError);
    expect(jest.mocked(resolveSsoAuthorityForDomain)).toHaveBeenCalledWith('example.com');
  });

  it('preserves organization validation error precedence over an authority rejection', async () => {
    const authorityError = new Error('Authority unavailable');
    getMockListOrganizations().mockResolvedValueOnce({
      data: [{ id: 'workos-org', name: 'Example Org', externalId: null }],
    });
    jest.mocked(resolveSsoAuthorityForDomain).mockRejectedValueOnce(authorityError);

    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('missing external_id');
    expect(jest.mocked(resolveSsoAuthorityForDomain)).toHaveBeenCalledWith('example.com');
  });

  it('does not wait for the authority lookup when the WorkOS lookup rejects', async () => {
    const authorityDeferred = deferred<{
      status: 'required';
      domain: string;
      sourceOrganizationId: string;
      workosOrganizationId: string | null;
    }>();
    jest
      .mocked(resolveSsoAuthorityForDomain)
      .mockImplementationOnce(() => authorityDeferred.promise);
    getMockListOrganizations().mockRejectedValueOnce(new Error('WorkOS unavailable'));

    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('WorkOS unavailable');
    expect(jest.mocked(resolveSsoAuthorityForDomain)).toHaveBeenCalledWith('example.com');

    authorityDeferred.reject(new Error('late authority error'));
    await flushMicrotasks();
  });

  it('does not wait for the authority lookup when organization validation fails', async () => {
    const authorityDeferred = deferred<{
      status: 'not_required';
      domain: string;
    }>();
    jest
      .mocked(resolveSsoAuthorityForDomain)
      .mockImplementationOnce(() => authorityDeferred.promise);
    getMockListOrganizations().mockResolvedValueOnce({
      data: [{ id: 'workos-org', name: 'Example Org', externalId: null }],
    });

    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('missing external_id');
    expect(jest.mocked(resolveSsoAuthorityForDomain)).toHaveBeenCalledWith('example.com');

    authorityDeferred.reject(new Error('late authority error'));
    await flushMicrotasks();
  });

  it('preserves authority mismatch precedence over organization id mismatch', async () => {
    jest.mocked(resolveSsoAuthorityForDomain).mockResolvedValueOnce({
      status: 'not_required',
      domain: 'example.com',
    });

    await expect(
      verifyWorkOsSignInAuthority({
        google_user_email: 'new-user@example.com',
        organization_id: 'other-tenant-org',
        connection_id: 'conn-123',
      })
    ).rejects.toThrow('WorkOS organization does not match the active SSO authority');
  });

  it('records auto_provision audit inside the join transaction and runs post-provisioning follow-ups concurrently', async () => {
    const fakeTx = {} as DrizzleTransaction;
    const started: string[] = [];
    mockAddSsoUserToOrganization.mockImplementationOnce(async (_orgId, _userId, options) => {
      await options?.afterJoin?.(fakeTx);
      return true;
    });
    const gate = deferred<void>();
    jest.mocked(skipCustomerSourceSurveyForOrgJoin).mockImplementationOnce(async () => {
      started.push('survey');
      await gate.promise;
    });
    jest.mocked(getOrganizationMembers).mockImplementationOnce(async () => {
      started.push('members');
      await gate.promise;
      return [];
    });
    jest.mocked(createAuditLog).mockImplementationOnce(async entry => {
      started.push(entry.action);
      expect(entry.tx).toBe(fakeTx);
      return {} as Awaited<ReturnType<typeof createAuditLog>>;
    });
    jest.mocked(createAuditLog).mockImplementationOnce(async entry => {
      started.push(entry.action);
      expect(entry.tx).toBeUndefined();
      await gate.promise;
      return {} as Awaited<ReturnType<typeof createAuditLog>>;
    });

    const login = processSSOUserLogin({
      google_user_email: 'new-user@example.com',
      google_user_name: 'New User',
      google_user_image_url: '',
      hosted_domain: 'example.com',
      provider: 'workos',
      provider_account_id: 'workos-user-123',
      organization_id: 'workos-org',
      connection_id: 'conn-123',
    });
    await flushMicrotasks();
    const startedBeforeRelease = [...started];

    gate.resolve();
    await expect(login).resolves.toBe(true);
    expect(startedBeforeRelease).toEqual(
      expect.arrayContaining(['organization.sso.auto_provision', 'survey', 'members'])
    );
    expect(startedBeforeRelease).toHaveLength(3);
    expect(started).toEqual([
      'organization.sso.auto_provision',
      'survey',
      'members',
      'organization.user.login',
    ]);
  });

  it('waits for all post-provisioning follow-ups to settle before returning the OAuth error redirect', async () => {
    const fakeTx = {} as DrizzleTransaction;
    mockAddSsoUserToOrganization.mockImplementationOnce(async (_orgId, _userId, options) => {
      await options?.afterJoin?.(fakeTx);
      return true;
    });
    jest
      .mocked(skipCustomerSourceSurveyForOrgJoin)
      .mockRejectedValueOnce(new Error('survey write failed'));
    const gate = deferred<void>();
    let membersSettled = false;
    jest.mocked(getOrganizationMembers).mockImplementationOnce(async () => {
      await gate.promise;
      membersSettled = true;
      return [];
    });

    const login = processSSOUserLogin({
      google_user_email: 'new-user@example.com',
      google_user_name: 'New User',
      google_user_image_url: '',
      hosted_domain: 'example.com',
      provider: 'workos',
      provider_account_id: 'workos-user-123',
      organization_id: 'workos-org',
      connection_id: 'conn-123',
    });
    let loginSettled = false;
    login.then(
      () => {
        loginSettled = true;
      },
      () => {
        loginSettled = true;
      }
    );
    await flushMicrotasks();

    expect(loginSettled).toBe(false);
    gate.resolve();
    await expect(login).resolves.toContain('error=OAUTH_ERROR');
    expect(membersSettled).toBe(true);
    const actions = jest.mocked(createAuditLog).mock.calls.map(([entry]) => entry.action);
    expect(actions).toContain('organization.sso.auto_provision');
    expect(actions).not.toContain('organization.user.login');
  });

  it('aborts login without running follow-ups when the transactional auto_provision audit write fails', async () => {
    const fakeTx = {} as DrizzleTransaction;
    mockAddSsoUserToOrganization.mockImplementationOnce(async (_orgId, _userId, options) => {
      await options?.afterJoin?.(fakeTx);
      return true;
    });
    jest.mocked(createAuditLog).mockRejectedValueOnce(new Error('audit write failed'));

    await expect(
      processSSOUserLogin({
        google_user_email: 'new-user@example.com',
        google_user_name: 'New User',
        google_user_image_url: '',
        hosted_domain: 'example.com',
        provider: 'workos',
        provider_account_id: 'workos-user-123',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).resolves.toContain('error=OAUTH_ERROR');

    expect(mockSkipCustomerSourceSurveyForOrgJoin).not.toHaveBeenCalled();
    expect(getOrganizationMembers).not.toHaveBeenCalled();
    expect(jest.mocked(createAuditLog)).toHaveBeenCalledTimes(1);
  });

  it('waits for all owner join emails to settle before failing the login', async () => {
    mockAddSsoUserToOrganization.mockResolvedValueOnce(true);
    jest.mocked(getOrganizationMembers).mockResolvedValueOnce([
      {
        id: 'owner-a',
        name: 'Owner A',
        email: 'owner-a@example.com',
        role: 'owner',
        status: 'active',
        inviteDate: null,
        dailyUsageLimitUsd: null,
        currentDailyUsageUsd: null,
      },
      {
        id: 'owner-b',
        name: 'Owner B',
        email: 'owner-b@example.com',
        role: 'owner',
        status: 'active',
        inviteDate: null,
        dailyUsageLimitUsd: null,
        currentDailyUsageUsd: null,
      },
    ]);
    const gate = deferred<void>();
    const emailMock = jest.mocked(sendOrgSSOUserJoinedEmail);
    emailMock.mockRejectedValueOnce(new Error('email A failed'));
    let secondEmailSettled = false;
    emailMock.mockImplementationOnce(async () => {
      await gate.promise;
      secondEmailSettled = true;
      return { sent: true };
    });

    const login = processSSOUserLogin({
      google_user_email: 'new-user@example.com',
      google_user_name: 'New User',
      google_user_image_url: '',
      hosted_domain: 'example.com',
      provider: 'workos',
      provider_account_id: 'workos-user-123',
      organization_id: 'workos-org',
      connection_id: 'conn-123',
    });
    let loginSettled = false;
    login.then(
      () => {
        loginSettled = true;
      },
      () => {
        loginSettled = true;
      }
    );
    await flushMicrotasks();

    expect(loginSettled).toBe(false);
    gate.resolve();
    await expect(login).resolves.toContain('error=OAUTH_ERROR');
    expect(secondEmailSettled).toBe(true);
  });

  it('sends owner join emails concurrently', async () => {
    mockAddSsoUserToOrganization.mockResolvedValueOnce(true);
    jest.mocked(getOrganizationMembers).mockResolvedValueOnce([
      {
        id: 'owner-a',
        name: 'Owner A',
        email: 'owner-a@example.com',
        role: 'owner',
        status: 'active',
        inviteDate: null,
        dailyUsageLimitUsd: null,
        currentDailyUsageUsd: null,
      },
      {
        id: 'owner-b',
        name: 'Owner B',
        email: 'owner-b@example.com',
        role: 'owner',
        status: 'active',
        inviteDate: null,
        dailyUsageLimitUsd: null,
        currentDailyUsageUsd: null,
      },
    ]);
    const gate = deferred<void>();
    const emailed: string[] = [];
    const emailMock = jest.mocked(sendOrgSSOUserJoinedEmail);
    emailMock.mockImplementationOnce(async email => {
      emailed.push(email);
      await gate.promise;
      return { sent: true };
    });
    emailMock.mockImplementationOnce(async email => {
      emailed.push(email);
      await gate.promise;
      return { sent: true };
    });

    const login = processSSOUserLogin({
      google_user_email: 'new-user@example.com',
      google_user_name: 'New User',
      google_user_image_url: '',
      hosted_domain: 'example.com',
      provider: 'workos',
      provider_account_id: 'workos-user-123',
      organization_id: 'workos-org',
      connection_id: 'conn-123',
    });
    await flushMicrotasks();
    const emailedBeforeRelease = [...emailed];

    gate.resolve();
    await expect(login).resolves.toBe(true);
    expect(emailedBeforeRelease).toEqual(['owner-a@example.com', 'owner-b@example.com']);
  });

  it('returns the OAuth error redirect when a post-provisioning follow-up fails', async () => {
    mockAddSsoUserToOrganization.mockResolvedValueOnce(true);
    jest
      .mocked(skipCustomerSourceSurveyForOrgJoin)
      .mockRejectedValueOnce(new Error('survey write failed'));

    await expect(
      processSSOUserLogin({
        google_user_email: 'new-user@example.com',
        google_user_name: 'New User',
        google_user_image_url: '',
        hosted_domain: 'example.com',
        provider: 'workos',
        provider_account_id: 'workos-user-123',
        organization_id: 'workos-org',
        connection_id: 'conn-123',
      })
    ).resolves.toContain('error=OAUTH_ERROR');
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
