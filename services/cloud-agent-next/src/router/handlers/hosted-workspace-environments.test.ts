import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env, TRPCContext } from '../../types.js';
import { router } from '../auth.js';
import {
  listHostedWorkspaceEnvironments,
  listHostedWorkspaceEnvironmentsInput,
} from './hosted-workspace-environments.js';

const mocks = vi.hoisted(() => ({
  getPgDb: vi.fn(),
  listHostedEnvironmentSummaries: vi.fn(),
  hasOrganizationAccess: vi.fn(),
}));

vi.mock('../../db/pg', () => ({ getPgDb: mocks.getPgDb }));
vi.mock('@kilocode/worker-utils', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, hasOrganizationAccess: mocks.hasOrganizationAccess };
});
vi.mock('@kilocode/cloud-agent-profile', async importActual => ({
  ...(await importActual<typeof CloudAgentProfile>()),
  listHostedEnvironmentSummaries: mocks.listHostedEnvironmentSummaries,
}));

const userId = 'oauth/google:profile-owner';
const organizationId = '11111111-1111-4111-8111-111111111111';
const environmentId = '33333333-3333-4333-8333-333333333333';
const db = { select: vi.fn() };

const ctx = {
  env: {} as Env,
  userId,
  authToken: 'authenticated-user-token',
  request: new Request('https://worker.test/trpc/listHostedWorkspaceEnvironments'),
} satisfies TRPCContext;

function caller(overrides: Partial<TRPCContext> = {}) {
  return router({ listHostedWorkspaceEnvironments }).createCaller({ ...ctx, ...overrides });
}

const repository = { type: 'github' as const, repo: 'acme/widgets' };

function summary() {
  return {
    id: environmentId,
    name: 'Build environment',
    description: null,
    configurationRevision: 4,
    repositories: [{ platform: 'github' as const, repoFullName: 'acme/widgets' }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getPgDb.mockReturnValue(db);
  mocks.hasOrganizationAccess.mockResolvedValue(true);
  mocks.listHostedEnvironmentSummaries.mockResolvedValue({
    environments: [summary()],
    hasMore: false,
  });
});

describe('hosted workspace environments catalog', () => {
  it('lists personal display-safe environment summaries for the primary repository', async () => {
    const result = await caller().listHostedWorkspaceEnvironments({ repository });

    expect(result).toEqual({
      hostedEnvironmentsVersion: 1,
      environments: [summary()],
    });
    expect(Object.keys(result.environments[0] ?? {}).sort()).toEqual([
      'configurationRevision',
      'description',
      'id',
      'name',
      'repositories',
    ]);
    expect(mocks.hasOrganizationAccess).not.toHaveBeenCalled();
    expect(mocks.listHostedEnvironmentSummaries).toHaveBeenCalledWith(db, {
      owner: { type: 'user', id: userId },
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
      limit: 50,
      offset: 0,
    });
  });

  it('scopes an organization catalog to the verified organization owner', async () => {
    const result = await caller().listHostedWorkspaceEnvironments({
      kilocodeOrganizationId: organizationId,
      repository,
    });

    expect(result.environments).toEqual([summary()]);
    expect(mocks.hasOrganizationAccess).toHaveBeenCalledWith(db, {
      kiloUserId: userId,
      organizationId,
    });
    expect(mocks.listHostedEnvironmentSummaries).toHaveBeenCalledWith(db, {
      owner: { type: 'organization', id: organizationId },
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
      limit: 50,
      offset: 0,
    });
  });

  it('refuses an organization catalog when membership is missing', async () => {
    mocks.hasOrganizationAccess.mockResolvedValue(false);

    await expect(
      caller().listHostedWorkspaceEnvironments({
        kilocodeOrganizationId: organizationId,
        repository,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.listHostedEnvironmentSummaries).not.toHaveBeenCalled();
  });

  it('refuses an organization catalog for a personal-bound hosted token', async () => {
    await expect(
      caller({ hostedTenant: { organizationId: null } }).listHostedWorkspaceEnvironments({
        kilocodeOrganizationId: organizationId,
        repository,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.listHostedEnvironmentSummaries).not.toHaveBeenCalled();
  });

  it('returns an empty catalog for a repository type without environment identity', async () => {
    const result = await caller().listHostedWorkspaceEnvironments({
      repository: { type: 'git', url: 'https://git.example.com/acme/widgets.git' },
    });

    expect(result).toEqual({ hostedEnvironmentsVersion: 1, environments: [] });
    expect(mocks.listHostedEnvironmentSummaries).not.toHaveBeenCalled();
  });

  it('pages with a next page and fails closed at the page cap instead of truncating', async () => {
    mocks.listHostedEnvironmentSummaries.mockResolvedValue({
      environments: [summary()],
      hasMore: true,
    });

    const second = await caller().listHostedWorkspaceEnvironments({ repository, page: 2 });
    expect(second.nextPage).toBe(3);
    expect(mocks.listHostedEnvironmentSummaries).toHaveBeenLastCalledWith(db, {
      owner: { type: 'user', id: userId },
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
      limit: 50,
      offset: 50,
    });

    const penultimate = await caller().listHostedWorkspaceEnvironments({ repository, page: 99 });
    expect(penultimate.nextPage).toBe(100);

    await expect(
      caller().listHostedWorkspaceEnvironments({ repository, page: 100 })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'hosted_workspace_environment_catalog_unavailable',
    });

    mocks.listHostedEnvironmentSummaries.mockResolvedValue({
      environments: [summary()],
      hasMore: false,
    });
    const last = await caller().listHostedWorkspaceEnvironments({ repository, page: 100 });
    expect(last.nextPage).toBeUndefined();
  });

  it('rejects unsupported top-level selector fields at the input boundary', () => {
    expect(() =>
      listHostedWorkspaceEnvironmentsInput.parse({
        repository,
        environment: { id: environmentId, configurationRevision: 4 },
      })
    ).toThrow();
  });

  it('uses a typed error shape for a failed organization membership check', async () => {
    mocks.hasOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'nope' })
    );

    await expect(
      caller().listHostedWorkspaceEnvironments({
        kilocodeOrganizationId: organizationId,
        repository,
      })
    ).rejects.toBeInstanceOf(TRPCError);
  });
});
