import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import type * as OrganizationsUtilsModule from '@kilocode/web-shared/routers/organizations/utils';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { TRPCError } from '@trpc/server';
import { requireAgentScope, requireManageOwner, requireReadOwner } from './access';

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<typeof OrganizationsUtilsModule>(
    '@kilocode/web-shared/routers/organizations/utils'
  ),
  ensureOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getOrganizationById: jest.fn(),
}));

const runId = '11111111-1111-4111-8111-111111111111';
const otherRunId = '22222222-2222-4222-8222-222222222222';
const environmentId = '33333333-3333-4333-8333-333333333333';
const organizationId = '44444444-4444-4444-8444-444444444444';
const userId = 'user_environment_setup';

function authority(
  environmentSetup: CloudAgentAuthority['environmentSetup'],
  organization: string | null = null
): CloudAgentAuthority {
  return {
    version: 1,
    ownerId: userId,
    parentSessionId: 'workspace_parent',
    organizationId: organization,
    authorizationId: '55555555-5555-4555-8555-555555555555',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    ...(environmentSetup ? { environmentSetup } : {}),
  };
}

function context(cloudAgentAuthority?: CloudAgentAuthority): TRPCContext {
  return { user: { id: userId }, cloudAgentAuthority } as unknown as TRPCContext;
}

describe('requireAgentScope', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(ensureOrganizationAccess).mockResolvedValue('member');
    jest.mocked(getOrganizationById).mockResolvedValue({ id: organizationId } as never);
  });

  it('rejects a missing claim before checking roles', async () => {
    await expect(requireAgentScope(context(), runId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Environment setup authority required',
    });

    expect(ensureOrganizationAccess).not.toHaveBeenCalled();
  });

  it('rejects a claim for another run', async () => {
    const ctx = context(authority({ runId: otherRunId, environmentId }));

    await expect(requireAgentScope(ctx, runId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Environment setup authority required',
    });

    expect(ensureOrganizationAccess).not.toHaveBeenCalled();
  });

  it('rejects a member of the organization', async () => {
    jest
      .mocked(ensureOrganizationAccess)
      .mockRejectedValue(
        new TRPCError({ code: 'UNAUTHORIZED', message: 'Organization access required' })
      );
    const ctx = context(authority({ runId, environmentId }, organizationId));

    await expect(requireAgentScope(ctx, runId)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });

    expect(ensureOrganizationAccess).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_MANAGE_ROLES
    );
  });

  it('accepts an admin with a matching claim', async () => {
    jest.mocked(ensureOrganizationAccess).mockResolvedValue('owner');
    const ctx = context(authority({ runId, environmentId }, organizationId));

    await expect(requireAgentScope(ctx, runId)).resolves.toEqual({
      owner: { type: 'organization', id: organizationId },
      organizationId,
      claim: { runId, environmentId },
    });

    expect(ensureOrganizationAccess).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(getOrganizationById).toHaveBeenCalledWith(organizationId);
  });

  it('accepts a personal authority without an organization check', async () => {
    const ctx = context(authority({ runId, environmentId }));

    await expect(requireAgentScope(ctx, runId)).resolves.toEqual({
      owner: { type: 'user', id: userId },
      organizationId: undefined,
      claim: { runId, environmentId },
    });

    expect(ensureOrganizationAccess).not.toHaveBeenCalled();
  });
});

describe('signed organization scope on owner helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(ensureOrganizationAccess).mockResolvedValue('owner');
    jest.mocked(getOrganizationById).mockResolvedValue({ id: organizationId } as never);
  });

  const scopedCredentials: [string, Partial<TRPCContext>][] = [
    ['signedOrganizationId', { signedOrganizationId: organizationId }],
    ['utsSignedOrganizationId', { utsSignedOrganizationId: organizationId }],
  ];
  it.each(scopedCredentials)('rejects an omitted organization for %s', async (_name, scope) => {
    const ctx = { user: { id: userId }, ...scope } as unknown as TRPCContext;

    await expect(requireReadOwner(ctx, undefined)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(requireManageOwner(ctx, undefined)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    expect(ensureOrganizationAccess).not.toHaveBeenCalled();
  });

  it('rejects a different organization than the signed scope', async () => {
    const ctx = {
      user: { id: userId },
      signedOrganizationId: '66666666-6666-4666-8666-666666666666',
    } as unknown as TRPCContext;

    await expect(requireReadOwner(ctx, organizationId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(requireManageOwner(ctx, organizationId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    expect(ensureOrganizationAccess).not.toHaveBeenCalled();
  });

  it('allows a matching signed organization through the normal access checks', async () => {
    const ctx = {
      user: { id: userId },
      signedOrganizationId: organizationId,
    } as unknown as TRPCContext;

    await expect(requireReadOwner(ctx, organizationId)).resolves.toEqual({
      type: 'organization',
      id: organizationId,
    });
    await expect(requireManageOwner(ctx, organizationId)).resolves.toEqual({
      type: 'organization',
      id: organizationId,
    });
    expect(ensureOrganizationAccess).toHaveBeenCalledWith(ctx, organizationId);
    expect(ensureOrganizationAccess).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_MANAGE_ROLES
    );
  });

  it('rejects any organization for a personal-only delegated credential', async () => {
    const ctx = {
      user: { id: userId },
      utsPersonalScopeOnly: true,
    } as unknown as TRPCContext;

    await expect(requireReadOwner(ctx, organizationId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(requireManageOwner(ctx, organizationId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(requireReadOwner(ctx, undefined)).resolves.toEqual({
      type: 'user',
      id: userId,
    });
    expect(ensureOrganizationAccess).not.toHaveBeenCalled();
  });
});
