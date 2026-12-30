import { beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import type { User } from '@kilocode/db/schema';
import {
  getProfileOrganizations,
  profileOrganizationsFromRows,
  readClientProfileOrganizationRows,
  type ProfileOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { resolveNamedPolicyClientContext } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { GET } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getProfileOrganizations: jest.fn(),
  readClientProfileOrganizationRows: jest.fn(),
  profileOrganizationsFromRows: jest.fn(),
  isProfileOrganizationAccessBlocked: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server',
  () => ({ resolveNamedPolicyClientContext: jest.fn() })
);

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetProfileOrganizations = jest.mocked(getProfileOrganizations);
const mockedReadClientProfileOrganizationRows = jest.mocked(readClientProfileOrganizationRows);
const mockedProfileOrganizationsFromRows = jest.mocked(profileOrganizationsFromRows);
const mockedResolveNamedPolicyClientContext = jest.mocked(resolveNamedPolicyClientContext);

const userId = randomUUID();

function organization(id: string, name: string): ProfileOrganization {
  return { id, name, role: 'owner' } as ProfileOrganization;
}

function authenticate(signedOrganizationId?: string, organizationId?: string) {
  mockedGetUserFromAuth.mockResolvedValue({
    user: {
      id: userId,
      google_user_email: 'member@example.com',
      google_user_name: 'Member',
      google_user_image_url: 'https://example.com/avatar.png',
      personal_account_disabled: false,
    } as User,
    authFailedResponse: null,
    ...(signedOrganizationId !== undefined && { signedOrganizationId }),
    ...(organizationId !== undefined && { organizationId }),
  });
}

describe('GET /api/profile', () => {
  const organizationA = organization(randomUUID(), 'Organization A');
  const organizationB = organization(randomUUID(), 'Organization B');

  beforeEach(() => {
    jest.resetAllMocks();
    mockedGetProfileOrganizations.mockResolvedValue([organizationA, organizationB]);
  });

  it('scopes a default profile response to the signed organization', async () => {
    authenticate(organizationA.id.toUpperCase());

    const response = await GET(new NextRequest('https://example.test/api/profile'));

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      organizations?: ProfileOrganization[];
      selectedOrganizationId?: string;
    };
    expect(body.organizations?.map(({ id }) => id)).toEqual([organizationA.id]);
    expect(body.selectedOrganizationId).toBe(organizationA.id);
  });

  it('keeps every organization for a personal credential without a signed organization', async () => {
    authenticate();

    const response = await GET(new NextRequest('https://example.test/api/profile'));

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      organizations?: ProfileOrganization[];
      selectedOrganizationId?: string;
    };
    expect(body.organizations?.map(({ id }) => id)).toEqual([organizationA.id, organizationB.id]);
    expect(body.selectedOrganizationId).toBe(organizationA.id);
  });

  it('omits organizations when the signed organization is absent from the list', async () => {
    authenticate(randomUUID());

    const response = await GET(new NextRequest('https://example.test/api/profile'));

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      organizations?: ProfileOrganization[];
      selectedOrganizationId?: string;
    };
    expect(body).not.toHaveProperty('organizations');
    expect(body).not.toHaveProperty('selectedOrganizationId');
  });

  it('omits organizations when signed org is absent despite matching header', async () => {
    authenticate(randomUUID(), organizationB.id);

    const response = await GET(new NextRequest('https://example.test/api/profile'));

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      organizations?: ProfileOrganization[];
      selectedOrganizationId?: string;
    };
    expect(body).not.toHaveProperty('organizations');
    expect(body).not.toHaveProperty('selectedOrganizationId');
  });

  function structuredErrorEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
    return spy.mock.calls.flatMap(call => {
      try {
        const parsed = JSON.parse(String(call[0]));
        return parsed?.event === 'profile.client_context.resolution_error' ? [parsed] : [];
      } catch {
        return [];
      }
    });
  }

  function clientContextRequest() {
    return new NextRequest('https://example.test/api/profile?client_context=v1');
  }

  it('attributes client-context resolution failures and keeps the fallback response', async () => {
    authenticate();
    const failure = Object.assign(new TypeError('secret-message token=abc'), {
      code: 'E_CONTEXT',
    });
    mockedReadClientProfileOrganizationRows.mockRejectedValue(failure);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await GET(clientContextRequest());

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      const body = (await response.json()) as {
        organizations?: ProfileOrganization[];
        clientContext?: { status: string };
      };
      expect(body.clientContext).toEqual({ status: 'unavailable' });
      expect(body.organizations?.map(({ id }) => id)).toEqual([organizationA.id, organizationB.id]);
      const events = structuredErrorEvents(errorSpy);
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        event: 'profile.client_context.resolution_error',
        route: '/api/profile',
        operation: 'resolve_client_account_context',
        errorName: 'TypeError',
        errorCode: 'E_CONTEXT',
      });
      const logged = String(errorSpy.mock.calls[0]?.[0]);
      expect(logged).not.toContain(failure.message);
      expect(logged).not.toContain(userId);
      expect(logged).not.toContain(organizationA.id);
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(failure, {
        tags: { route: '/api/profile', operation: 'resolve_client_account_context' },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    ['a non-Error throw', 'sensitive-string-throw', 'NonError', undefined],
    [
      'a malformed error name',
      Object.assign(new Error('secret-message'), { name: 'bad name sensitive' }),
      'Error',
      undefined,
    ],
    [
      'a malformed error code',
      Object.assign(new Error('secret-message'), { code: 'bad code sensitive' }),
      'Error',
      'Unknown',
    ],
  ])(
    'bounds metadata for %s without leaking the thrown value',
    async (_label, thrown, expectedName, expectedCode) => {
      authenticate();
      mockedReadClientProfileOrganizationRows.mockRejectedValue(thrown);
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        const response = await GET(clientContextRequest());

        expect(response.status).toBe(200);
        const body = (await response.json()) as { clientContext?: { status: string } };
        expect(body.clientContext).toEqual({ status: 'unavailable' });
        const events = structuredErrorEvents(errorSpy);
        expect(events).toHaveLength(1);
        expect(events[0]).toEqual({
          event: 'profile.client_context.resolution_error',
          route: '/api/profile',
          operation: 'resolve_client_account_context',
          errorName: expectedName,
          ...(expectedCode !== undefined && { errorCode: expectedCode }),
        });
        const logged = String(errorSpy.mock.calls[0]?.[0]);
        expect(logged).not.toContain('sensitive');
        expect(logged).not.toContain('secret-message');
        expect(captureException).toHaveBeenCalledWith(thrown, {
          tags: { route: '/api/profile', operation: 'resolve_client_account_context' },
        });
      } finally {
        errorSpy.mockRestore();
      }
    }
  );

  it('is quiet when client-context resolution succeeds', async () => {
    authenticate();
    mockedReadClientProfileOrganizationRows.mockResolvedValue([] as never);
    mockedResolveNamedPolicyClientContext.mockReturnValue({
      enrollment: [],
      lockedOrganizationIds: new Set(),
    } as never);
    mockedProfileOrganizationsFromRows.mockReturnValue([organizationA]);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await GET(clientContextRequest());

      expect(response.status).toBe(200);
      const body = (await response.json()) as { clientContext?: unknown };
      expect(body.clientContext).toEqual({
        status: 'available',
        organizations: [],
        lockedOrganizationId: null,
      });
      expect(structuredErrorEvents(errorSpy)).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
