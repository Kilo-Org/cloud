import { beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { GET } from './route';

const mockCreateTRPCContext = jest.fn();
const mockEnsureOrganizationAccessAndFetchOrg = jest.fn();
const mockEnsureOrganizationAccess = jest.fn();
const mockGetOrganizationMembers = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  CODE_INDEXING_ENABLED: true,
}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/trpc/init'),
  createTRPCContext: (...args: unknown[]) => mockCreateTRPCContext(...args),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  ),
  ensureOrganizationAccessAndFetchOrg: (...args: unknown[]) =>
    mockEnsureOrganizationAccessAndFetchOrg(...args),
  ensureOrganizationAccess: (...args: unknown[]) => mockEnsureOrganizationAccess(...args),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organizations'
  ),
  getOrganizationMembers: (...args: unknown[]) => mockGetOrganizationMembers(...args),
}));

const mockedCreateTRPCContext = jest.mocked(mockCreateTRPCContext);
const mockedEnsureOrganizationAccessAndFetchOrg = jest.mocked(
  mockEnsureOrganizationAccessAndFetchOrg
);
const mockedEnsureOrganizationAccess = jest.mocked(mockEnsureOrganizationAccess);
const mockedGetOrganizationMembers = jest.mocked(mockGetOrganizationMembers);

const ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174000';

function requestFor(id: string) {
  return GET(new NextRequest(`https://example.test/api/organizations/${id}`), {
    params: Promise.resolve({ id }),
  });
}

describe('GET /api/organizations/[id]', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedCreateTRPCContext.mockResolvedValue({
      user: { id: 'user-1', is_admin: false },
      headersList: new Headers(),
      authViaToken: false,
      tokenSource: null,
      credential: 'session',
    } as never);
    mockedEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Member roster path must not run' })
    );
    mockedGetOrganizationMembers.mockRejectedValue(new Error('Member roster must not be queried'));
  });

  test('returns the organization with filtered settings and normalized code indexing', async () => {
    mockedEnsureOrganizationAccessAndFetchOrg.mockResolvedValue({
      id: ORGANIZATION_ID,
      name: 'Acme',
      plan: 'team',
      settings: {
        disable_openrouter: true,
        data_region: 'eu',
        disable_new_models: true,
        model_deny_list: ['openai/gpt-4o'],
      },
    } as never);

    const response = await requestFor(ORGANIZATION_ID.toUpperCase());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: ORGANIZATION_ID,
      name: 'Acme',
      settings: {
        model_deny_list: ['openai/gpt-4o'],
        code_indexing_enabled: false,
      },
    });
    expect(mockedEnsureOrganizationAccessAndFetchOrg).toHaveBeenCalledTimes(1);
    expect(mockedEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedGetOrganizationMembers).not.toHaveBeenCalled();
  });

  test('keeps advanced settings for enterprise organizations', async () => {
    mockedEnsureOrganizationAccessAndFetchOrg.mockResolvedValue({
      id: ORGANIZATION_ID,
      name: 'Enterprise Co',
      plan: 'enterprise',
      settings: {
        disable_openrouter: true,
        data_region: 'us',
        disable_new_models: true,
        code_indexing_enabled: true,
      },
    } as never);

    const response = await requestFor(ORGANIZATION_ID);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: ORGANIZATION_ID,
      name: 'Enterprise Co',
      settings: {
        disable_openrouter: true,
        data_region: 'us',
        disable_new_models: true,
        code_indexing_enabled: true,
      },
    });
  });

  test('rejects invalid organization ids before resolving access', async () => {
    const response = await requestFor('not-a-uuid');

    expect(response.status).toBe(400);
    expect(mockedEnsureOrganizationAccessAndFetchOrg).not.toHaveBeenCalled();
    expect(mockedGetOrganizationMembers).not.toHaveBeenCalled();
  });

  test('returns NOT_FOUND without querying the member roster', async () => {
    mockedEnsureOrganizationAccessAndFetchOrg.mockRejectedValue(
      new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' })
    );

    const response = await requestFor(ORGANIZATION_ID);

    expect(response.status).toBe(404);
    expect(mockedEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedGetOrganizationMembers).not.toHaveBeenCalled();
  });

  test('uses the organization-only route handler instead of the root tRPC router', () => {
    const routeSource = fs.readFileSync(path.join(__dirname, 'route.ts'), 'utf8');
    const helperSource = fs.readFileSync(
      path.join(__dirname, '../../../../lib/organizations/organization-read-route-handler.ts'),
      'utf8'
    );

    expect(routeSource).toContain('handleOrganizationReadRequest');
    expect(routeSource).not.toContain('@/lib/trpc-route-handler');
    expect(helperSource).toContain('ensureOrganizationAccessAndFetchOrg');
    expect(helperSource).not.toContain('getOrganizationMembers');
    expect(helperSource).not.toContain('organization_sso_domains');
    expect(helperSource).not.toContain('parent_organization_id');
  });
});
