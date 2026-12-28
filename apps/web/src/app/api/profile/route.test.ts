import { beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { User } from '@kilocode/db/schema';
import {
  getProfileOrganizations,
  type ProfileOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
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
});
