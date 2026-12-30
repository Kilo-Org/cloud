/* eslint-disable @typescript-eslint/no-require-imports -- Jest mocks must be registered before loading the router. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { ProfileMetadata } from '@kilocode/cloud-agent-profile';
import { TRPCError } from '@trpc/server';
import type * as AgentProfilesRouter from './agent-profiles-router';

const mockListProfileMetadata =
  jest.fn<
    (db: unknown, owner: { type: 'user' | 'organization'; id: string }) => Promise<unknown[]>
  >();
const mockListProfiles =
  jest.fn<
    (db: unknown, owner: { type: 'user' | 'organization'; id: string }) => Promise<unknown[]>
  >();
const mockListProfileSelectorSummaries =
  jest.fn<
    (db: unknown, owner: { type: 'user' | 'organization'; id: string }) => Promise<unknown[]>
  >();
const mockEnsureOrganizationAccess =
  jest.fn<(ctx: unknown, organizationId: string, roles?: readonly string[]) => Promise<string>>();

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    ensureOrganizationAccess: (ctx: unknown, organizationId: string, roles?: readonly string[]) =>
      mockEnsureOrganizationAccess(ctx, organizationId, roles),
  };
});

jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@kilocode/cloud-agent-profile');
  return {
    ...actual,
    listProfileMetadata: (db: unknown, owner: { type: 'user' | 'organization'; id: string }) =>
      mockListProfileMetadata(db, owner),
    listProfiles: (db: unknown, owner: { type: 'user' | 'organization'; id: string }) =>
      mockListProfiles(db, owner),
    listProfileSelectorSummaries: (
      db: unknown,
      owner: { type: 'user' | 'organization'; id: string }
    ) => mockListProfileSelectorSummaries(db, owner),
  };
});

const { agentProfilesRouter } = require('./agent-profiles-router') as typeof AgentProfilesRouter;

type Caller = ReturnType<typeof agentProfilesRouter.createCaller>;

const USER_ID = 'user-1';
const ORG_ID = '00000000-0000-4000-8000-000000000001';

const metadata = (id: string, isDefault = false): ProfileMetadata => ({
  id,
  name: `Profile ${id}`,
  description: null,
  isDefault,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

function caller(scope: Record<string, unknown> = {}): Caller {
  return agentProfilesRouter.createCaller({
    user: { id: USER_ID },
    ...scope,
  } as never);
}

beforeEach(() => {
  mockListProfileMetadata.mockReset().mockResolvedValue([]);
  mockListProfiles.mockReset().mockResolvedValue([]);
  mockListProfileSelectorSummaries.mockReset().mockResolvedValue([]);
  mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
});

describe('agentProfiles.listMetadata', () => {
  test('reads personal metadata through listProfileMetadata only', async () => {
    const row = metadata('00000000-0000-4000-8000-000000000002');
    mockListProfileMetadata.mockResolvedValue([row]);

    await expect(caller().listMetadata({})).resolves.toEqual([row]);

    expect(mockListProfileMetadata).toHaveBeenCalledWith(expect.anything(), {
      type: 'user',
      id: USER_ID,
    });
    expect(mockListProfiles).not.toHaveBeenCalled();
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
  });

  test('checks organization access and reads organization metadata only', async () => {
    const row = metadata('00000000-0000-4000-8000-000000000003');
    mockListProfileMetadata.mockResolvedValue([row]);

    const result = await caller().listMetadata({ organizationId: ORG_ID });
    expect(result).toEqual([row]);

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), ORG_ID, undefined);
    expect(mockListProfileMetadata).toHaveBeenCalledWith(expect.anything(), {
      type: 'organization',
      id: ORG_ID,
    });
    expect(mockListProfiles).not.toHaveBeenCalled();
  });

  test('refuses the personal namespace for an organization-scoped credential', async () => {
    const scoped = caller({ signedOrganizationId: ORG_ID });

    await expect(scoped.listMetadata({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockListProfileMetadata).not.toHaveBeenCalled();
  });
});

describe('agentProfiles.listSelector', () => {
  test('reads organization selector summaries only', async () => {
    const row = {
      ...metadata('00000000-0000-4000-8000-000000000008', true),
      varCount: 2,
      commandCount: 1,
    };
    mockListProfileSelectorSummaries.mockResolvedValue([row]);

    await expect(caller().listSelector({ organizationId: ORG_ID })).resolves.toEqual([row]);

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), ORG_ID, undefined);
    expect(mockListProfileSelectorSummaries).toHaveBeenCalledWith(expect.anything(), {
      type: 'organization',
      id: ORG_ID,
    });
    expect(mockListProfiles).not.toHaveBeenCalled();
    expect(mockListProfileMetadata).not.toHaveBeenCalled();
  });

  test.each(['signedOrganizationId', 'utsSignedOrganizationId'] as const)(
    'keeps %s callers isolated to their organization collection',
    async scopeKey => {
      const row = {
        ...metadata('00000000-0000-4000-8000-000000000009'),
        varCount: 0,
        commandCount: 0,
      };
      mockListProfileSelectorSummaries.mockResolvedValue([row]);

      await expect(
        caller({ [scopeKey]: ORG_ID }).listSelector({ organizationId: ORG_ID })
      ).resolves.toEqual([row]);

      expect(mockListProfileSelectorSummaries).toHaveBeenCalledWith(expect.anything(), {
        type: 'organization',
        id: ORG_ID,
      });
    }
  );

  test('fails when organization access is denied', async () => {
    mockEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'denied' })
    );

    await expect(caller().listSelector({ organizationId: ORG_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockListProfileSelectorSummaries).not.toHaveBeenCalled();
  });

  test('refuses other organizations and personal-only credentials', async () => {
    const otherOrgId = '00000000-0000-4000-8000-000000000012';
    await expect(
      caller({ signedOrganizationId: ORG_ID }).listSelector({ organizationId: otherOrgId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller({ utsSignedOrganizationId: ORG_ID }).listSelector({ organizationId: otherOrgId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller({ utsPersonalScopeOnly: true }).listSelector({ organizationId: ORG_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockListProfileSelectorSummaries).not.toHaveBeenCalled();
  });
});

describe('agentProfiles.listCombinedMetadata', () => {
  test('groups metadata with owner types and prefers the personal default', async () => {
    const orgProfile = { ...metadata('00000000-0000-4000-8000-000000000004', true) };
    const personalProfile = { ...metadata('00000000-0000-4000-8000-000000000005', true) };
    mockListProfileMetadata.mockImplementation(async (_db, owner) => {
      return owner.type === 'organization' ? [orgProfile] : [personalProfile];
    });

    const result = await caller().listCombinedMetadata({ organizationId: ORG_ID });
    expect(result).toEqual({
      orgProfiles: [{ ...orgProfile, ownerType: 'organization' }],
      personalProfiles: [{ ...personalProfile, ownerType: 'user' }],
      effectiveDefaultId: personalProfile.id,
    });

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), ORG_ID, undefined);
    expect(mockListProfiles).not.toHaveBeenCalled();
  });

  test('resolves the organization default when no personal default exists', async () => {
    const orgProfile = { ...metadata('00000000-0000-4000-8000-000000000006', true) };
    mockListProfileMetadata.mockImplementation(async (_db, owner) => {
      return owner.type === 'organization' ? [orgProfile] : [];
    });

    const result = await caller().listCombinedMetadata({ organizationId: ORG_ID });

    expect(result.effectiveDefaultId).toBe(orgProfile.id);
    expect(result.personalProfiles).toEqual([]);
  });

  test.each(['signedOrganizationId', 'utsSignedOrganizationId'] as const)(
    'keeps %s callers isolated to their organization collection',
    async scopeKey => {
      const orgProfile = { ...metadata('00000000-0000-4000-8000-000000000007', true) };
      mockListProfileMetadata.mockImplementation(async (_db, owner) => {
        return owner.type === 'organization' ? [orgProfile] : [metadata('personal-other')];
      });

      const result = await caller({ [scopeKey]: ORG_ID }).listCombinedMetadata({
        organizationId: ORG_ID,
      });

      expect(mockListProfileMetadata).toHaveBeenCalledTimes(1);
      expect(mockListProfileMetadata).toHaveBeenCalledWith(expect.anything(), {
        type: 'organization',
        id: ORG_ID,
      });
      expect(result.personalProfiles).toEqual([]);
      expect(result.effectiveDefaultId).toBe(orgProfile.id);
      expect(mockListProfiles).not.toHaveBeenCalled();
    }
  );

  test('fails when organization access is denied', async () => {
    mockEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'denied' })
    );

    const call = caller().listCombinedMetadata({ organizationId: ORG_ID });
    await expect(call).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockListProfileMetadata).not.toHaveBeenCalled();
  });
});
