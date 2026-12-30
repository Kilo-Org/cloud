import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { TRPCError } from '@trpc/server';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  kfactoryHumanCredential,
  kfactoryPageSelection,
  parseKFactoryOrganizationHeader,
  resolveKFactoryBrowserCredentialWorkspace,
  resolveKFactoryWorkspaceAccess,
  scopeMatchesKFactoryAuthBinding,
  type KFactoryWorkspaceSelection,
} from './workspace';

const mockLimit = jest.fn();
const mockMembershipChain: Record<string, jest.Mock> = {
  from: jest.fn(() => mockMembershipChain),
  innerJoin: jest.fn(() => mockMembershipChain),
  where: jest.fn(() => mockMembershipChain),
  limit: mockLimit,
};
const mockSelect = jest.fn(() => mockMembershipChain);
const mockDb = { select: mockSelect };

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return mockDb;
  },
}));
jest.mock('@/lib/admin/admin-permissions', () => ({
  getCurrentKFactoryAccessState: jest.fn(),
}));
jest.mock('./runtime', () => ({
  kfactoryEnabled: jest.fn(),
  getKFactoryStorageStatus: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));

import { organization_memberships, organizations } from '@kilocode/db/schema';
import { getCurrentKFactoryAccessState } from '@/lib/admin/admin-permissions';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/worker-utils/organization-membership';
import { kfactoryEnabled, getKFactoryStorageStatus } from './runtime';

const mockKFactoryEnabled = jest.mocked(kfactoryEnabled);
const mockGetKFactoryStorageStatus = jest.mocked(getKFactoryStorageStatus);
const mockGetCurrentKFactoryAccessState = jest.mocked(getCurrentKFactoryAccessState);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);

const organizationId = '11111111-1111-4111-8111-111111111111';
const otherOrganizationId = '22222222-2222-4222-8222-222222222222';

function auth(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: 'actor-1', is_bot: false },
    credential: 'session',
    authFailedResponse: null,
    ...overrides,
  } as unknown as GetAuthResponse;
}

function headersWith(value?: string): Headers {
  const headers = new Headers();
  if (value !== undefined) headers.set('X-KiloCode-OrganizationId', value);
  return headers;
}

describe('KFactory workspace resolution', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockSelect.mockImplementation(() => mockMembershipChain);
    for (const method of ['from', 'innerJoin', 'where'] as const) {
      mockMembershipChain[method]!.mockImplementation(() => mockMembershipChain);
    }
    mockLimit.mockResolvedValue([{ id: 'membership-1' }]);
    mockKFactoryEnabled.mockReturnValue(true);
    mockGetKFactoryStorageStatus.mockResolvedValue('available');
    mockGetCurrentKFactoryAccessState.mockResolvedValue({
      status: 'allowed',
      personalAccountDisabled: false,
    });
    mockAssertOrganizationSso.mockResolvedValue(undefined);
  });

  describe('organization header parsing', () => {
    it('treats the missing header as Personal and reads a canonical lowercase UUID', () => {
      expect(parseKFactoryOrganizationHeader(new Headers())).toEqual({ status: 'absent' });
      expect(parseKFactoryOrganizationHeader(headersWith(organizationId))).toEqual({
        status: 'selected',
        organizationId,
      });
    });

    it.each([
      ['empty', ''],
      ['malformed', 'not-a-uuid'],
      ['uppercase non-canonical', 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'],
      ['lowercase non-canonical characters', '11111111-1111-4111-8111-11111111111g'],
      ['whitespace inside', `${organizationId.slice(0, 8)} ${organizationId.slice(8)}`],
      ['duplicated values', `${organizationId},${organizationId}`],
      ['extra value', `${organizationId},${otherOrganizationId}`],
    ])('rejects a %s organization header', (_label, value) => {
      expect(parseKFactoryOrganizationHeader(headersWith(value))).toEqual({ status: 'invalid' });
    });

    it('rejects untrimmed values even if a proxy preserves them', () => {
      const untrimmed = {
        get: () => ` ${organizationId} `,
      } as unknown as Headers;
      expect(parseKFactoryOrganizationHeader(untrimmed)).toEqual({ status: 'invalid' });
    });
  });

  describe('page selection', () => {
    it('requires Personal pages to omit the organization header', () => {
      expect(
        kfactoryPageSelection({
          kind: 'personal',
          requestHeaders: new Headers(),
        })
      ).toEqual({ kind: 'personal' });
      expect(
        kfactoryPageSelection({
          kind: 'personal',
          requestHeaders: headersWith(organizationId),
        })
      ).toBeNull();
      expect(
        kfactoryPageSelection({
          kind: 'personal',
          requestHeaders: headersWith('invalid'),
        })
      ).toBeNull();
    });

    it('selects the route organization only when the header is absent or matches', () => {
      expect(
        kfactoryPageSelection({
          kind: 'organization',
          organizationId,
          requestHeaders: new Headers(),
        })
      ).toEqual({ kind: 'organization', organizationId });
      expect(
        kfactoryPageSelection({
          kind: 'organization',
          organizationId,
          requestHeaders: headersWith(organizationId),
        })
      ).toEqual({ kind: 'organization', organizationId });
    });

    it.each([
      ['a different organization header', headersWith(otherOrganizationId), organizationId],
      ['an invalid header', headersWith('not-a-uuid'), organizationId],
      ['a non-canonical route organization', new Headers(), 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'],
      ['a malformed route organization', new Headers(), 'not-a-uuid'],
    ])('rejects %s', (_label, requestHeaders, routeOrganizationId) => {
      expect(
        kfactoryPageSelection({
          kind: 'organization',
          organizationId: routeOrganizationId,
          requestHeaders,
        })
      ).toBeNull();
    });
  });

  describe('credential classification', () => {
    it.each([
      ['session', {}, 'browser'],
      ['uts_session', {}, 'browser'],
      ['human_bearer', { deviceSessionId: 'device-1' }, 'bearer'],
      ['human_bearer', {}, null],
      ['human_bearer', { deviceSessionId: 'device-1', cloudAgentAuthority: {} }, null],
      ['human_bearer', { deviceSessionId: 'device-1', cloudAgentRuntimeProxied: true }, null],
      ['human_bearer', { deviceSessionId: 'device-1', internalApiUse: true }, null],
      ['human_bearer', { deviceSessionId: 'device-1', botId: 'bot-1' }, null],
      ['human_bearer', { deviceSessionId: 'device-1', tokenSource: 'cloud-agent' }, null],
      ['session', { user: { id: 'actor-1', is_bot: true } }, null],
      ['delegated_workload', {}, null],
    ])('classifies %s credentials with %j as %s', (credential, extra, expected) => {
      expect(kfactoryHumanCredential(auth({ credential, ...extra }))).toBe(expected);
    });

    it('rejects bearer credentials for browser-only surfaces', () => {
      const bearer = auth({ credential: 'human_bearer', deviceSessionId: 'device-1' });
      expect(kfactoryHumanCredential(bearer, { browserOnly: true })).toBeNull();
      expect(kfactoryHumanCredential(auth({ credential: 'session' }), { browserOnly: true })).toBe(
        'browser'
      );
    });
  });

  describe('signed and bound credential matching', () => {
    it('requires Personal selection to be unbound', () => {
      expect(scopeMatchesKFactoryAuthBinding({}, { kind: 'personal' })).toBe(true);
      expect(scopeMatchesKFactoryAuthBinding({ organizationId }, { kind: 'personal' })).toBe(false);
      expect(
        scopeMatchesKFactoryAuthBinding(
          { signedOrganizationId: organizationId },
          { kind: 'personal' }
        )
      ).toBe(false);
    });

    it('requires explicit organization selection to match signed and bound claims', () => {
      const selection: KFactoryWorkspaceSelection = {
        kind: 'organization',
        organizationId,
      };
      expect(scopeMatchesKFactoryAuthBinding({}, selection)).toBe(true);
      expect(scopeMatchesKFactoryAuthBinding({ organizationId }, selection)).toBe(true);
      expect(
        scopeMatchesKFactoryAuthBinding({ signedOrganizationId: organizationId }, selection)
      ).toBe(true);
      expect(
        scopeMatchesKFactoryAuthBinding(
          { signedOrganizationId: organizationId, organizationId },
          selection
        )
      ).toBe(true);
      expect(
        scopeMatchesKFactoryAuthBinding({ signedOrganizationId: otherOrganizationId }, selection)
      ).toBe(false);
      expect(
        scopeMatchesKFactoryAuthBinding({ organizationId: otherOrganizationId }, selection)
      ).toBe(false);
      expect(
        scopeMatchesKFactoryAuthBinding(
          { signedOrganizationId: 'not-a-uuid', organizationId },
          selection
        )
      ).toBe(false);
    });
  });

  describe('workspace access resolution', () => {
    it.each([
      ['Personal', { kind: 'personal' } as const, null],
      ['organization', { kind: 'organization', organizationId } as const, organizationId],
    ])(
      'resolves an allowed %s workspace with separate actor and owner ids',
      async (_label, selection, selectedOrg) => {
        const resolution = await resolveKFactoryWorkspaceAccess(auth(), selection);

        expect(resolution).toEqual({
          status: 'allowed',
          actorUserId: 'actor-1',
          workspace:
            selectedOrg === null
              ? { kind: 'personal', ownerId: 'user:actor-1', organizationId: null }
              : {
                  kind: 'organization',
                  ownerId: `org:${selectedOrg}`,
                  organizationId: selectedOrg,
                },
          credential: 'browser',
        });
        if (selectedOrg === null) {
          expect(mockSelect).not.toHaveBeenCalled();
          expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
        } else {
          expect(mockSelect).toHaveBeenCalledTimes(1);
          expect(mockMembershipChain.from).toHaveBeenCalledWith(organization_memberships);
          expect(mockMembershipChain.innerJoin).toHaveBeenCalledTimes(1);
          const joinCall = mockMembershipChain.innerJoin.mock.calls[0];
          expect(joinCall?.[0]).toBe(organizations);
          const dialect = new PgDialect();
          const joinQuery = dialect.sqlToQuery(joinCall?.[1] as SQL);
          expect(joinQuery.sql).toContain('deleted_at');
          expect(joinQuery.sql).not.toContain('parent_organizations');
          const whereStatement = mockMembershipChain.where.mock.calls[0]?.[0] as SQL;
          const whereQuery = dialect.sqlToQuery(whereStatement);
          expect(whereQuery.sql).toContain('organization_service_accounts');
          expect(whereQuery.sql).not.toContain('parent_organization_memberships');
          const whereParams = whereQuery.params.flatMap(value =>
            Array.isArray(value) ? value : [value]
          );
          expect(whereParams).toEqual(expect.arrayContaining(['actor-1', selectedOrg]));
          expect(whereParams).toEqual(
            expect.arrayContaining([...ORGANIZATION_SESSION_ACCESS_ROLES])
          );
          expect(whereParams).not.toContain('billing_manager');
          expect(mockLimit).toHaveBeenCalledWith(1);
          expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
            { browserSso: {} },
            selectedOrg,
            expect.anything()
          );
        }
      }
    );

    it('evaluates organization SSO policy with the credential provenance', async () => {
      await resolveKFactoryWorkspaceAccess(
        auth({
          credential: 'human_bearer',
          deviceSessionId: 'device-1',
        }),
        { kind: 'organization', organizationId }
      );
      expect(mockAssertOrganizationSso).toHaveBeenLastCalledWith(
        { browserSso: {} },
        organizationId,
        expect.anything()
      );

      await resolveKFactoryWorkspaceAccess(
        auth({
          credential: 'session',
          ssoSourceOrganizationId: organizationId,
          browserSessionSsoOrganization: 'org_workos',
        }),
        { kind: 'organization', organizationId }
      );
      expect(mockAssertOrganizationSso).toHaveBeenLastCalledWith(
        {
          browserSso: {
            ssoOrganizationId: organizationId,
            workosOrganizationId: 'org_workos',
          },
        },
        organizationId,
        expect.anything()
      );

      await expect(
        resolveKFactoryBrowserCredentialWorkspace(
          'actor-1',
          'session',
          { kind: 'organization', organizationId },
          { browserSso: { workosOrganizationId: 'org_workos' } }
        )
      ).resolves.toBe('allowed');
      expect(mockAssertOrganizationSso).toHaveBeenLastCalledWith(
        { browserSso: { workosOrganizationId: 'org_workos' } },
        organizationId,
        expect.anything()
      );
    });

    it('fails closed when the organization SSO policy denies or is unavailable', async () => {
      mockAssertOrganizationSso.mockRejectedValueOnce(
        new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
      );
      await expect(
        resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
      ).resolves.toEqual({ status: 'denied' });
      expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();

      mockAssertOrganizationSso.mockRejectedValueOnce(new Error('policy store unavailable'));
      await expect(
        resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
      ).resolves.toEqual({ status: 'unavailable' });
      expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();
    });

    it('denies before checking access or storage when the feature is disabled', async () => {
      mockKFactoryEnabled.mockReturnValue(false);
      await expect(resolveKFactoryWorkspaceAccess(auth(), { kind: 'personal' })).resolves.toEqual({
        status: 'denied',
      });
      expect(mockGetCurrentKFactoryAccessState).not.toHaveBeenCalled();
      expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();
    });

    it('denies non-human credentials and mismatched bindings without access lookups', async () => {
      await expect(
        resolveKFactoryWorkspaceAccess(auth({ credential: 'human_bearer' }), { kind: 'personal' })
      ).resolves.toEqual({ status: 'denied' });
      await expect(
        resolveKFactoryWorkspaceAccess(auth({ signedOrganizationId: otherOrganizationId }), {
          kind: 'organization',
          organizationId,
        })
      ).resolves.toEqual({ status: 'denied' });
      await expect(
        resolveKFactoryWorkspaceAccess(
          auth({ credential: 'human_bearer', deviceSessionId: 'device-1' }),
          { kind: 'personal' },
          { browserOnly: true }
        )
      ).resolves.toEqual({ status: 'denied' });
    });

    it('denies blocked or ungranted accounts and disabled Personal accounts', async () => {
      mockGetCurrentKFactoryAccessState.mockResolvedValue({ status: 'denied' });
      await expect(
        resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
      ).resolves.toEqual({ status: 'denied' });
      expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();

      mockGetCurrentKFactoryAccessState.mockResolvedValue({
        status: 'allowed',
        personalAccountDisabled: true,
      });
      await expect(resolveKFactoryWorkspaceAccess(auth(), { kind: 'personal' })).resolves.toEqual({
        status: 'denied',
      });
      await expect(
        resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
      ).resolves.toEqual(expect.objectContaining({ status: 'allowed' }));
    });

    it('denies missing direct memberships and non-deleted organizations with the same denial', async () => {
      mockLimit.mockResolvedValue([]);
      await expect(
        resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
      ).resolves.toEqual({ status: 'denied' });
      expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();
    });

    it('maps unexpected access, membership and storage failures to temporary unavailability', async () => {
      mockGetCurrentKFactoryAccessState.mockRejectedValueOnce(new Error('primary down'));
      await expect(resolveKFactoryWorkspaceAccess(auth(), { kind: 'personal' })).resolves.toEqual({
        status: 'unavailable',
      });

      mockLimit.mockRejectedValueOnce(new Error('membership down'));
      await expect(
        resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
      ).resolves.toEqual({ status: 'unavailable' });

      mockGetKFactoryStorageStatus.mockRejectedValueOnce(new Error('storage down'));
      await expect(resolveKFactoryWorkspaceAccess(auth(), { kind: 'personal' })).resolves.toEqual({
        status: 'unavailable',
      });
    });

    it('returns unavailability for an authorized workspace when storage is unavailable', async () => {
      mockGetKFactoryStorageStatus.mockResolvedValue('unavailable');
      await expect(
        resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
      ).resolves.toEqual({ status: 'unavailable' });
    });

    it('starts user, membership and SSO organization checks concurrently', async () => {
      const state =
        Promise.withResolvers<Awaited<ReturnType<typeof getCurrentKFactoryAccessState>>>();
      const membership = Promise.withResolvers<Array<{ id: string }>>();
      const sso = Promise.withResolvers<void>();
      mockGetCurrentKFactoryAccessState.mockReturnValueOnce(state.promise);
      mockLimit.mockReturnValueOnce(membership.promise);
      mockAssertOrganizationSso.mockReturnValueOnce(sso.promise);

      const resolution = resolveKFactoryWorkspaceAccess(auth(), {
        kind: 'organization',
        organizationId,
      });

      expect(mockGetCurrentKFactoryAccessState).toHaveBeenCalledTimes(1);
      expect(mockSelect).toHaveBeenCalledTimes(1);
      expect(mockLimit).toHaveBeenCalledTimes(1);
      expect(mockAssertOrganizationSso).toHaveBeenCalledTimes(1);
      expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();

      sso.resolve();
      membership.resolve([{ id: 'membership-1' }]);
      state.resolve({ status: 'allowed', personalAccountDisabled: false });

      await expect(resolution).resolves.toEqual(expect.objectContaining({ status: 'allowed' }));
      expect(mockGetKFactoryStorageStatus).toHaveBeenCalledTimes(1);
    });

    it('preserves user, membership and SSO failure precedence with concurrent checks', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const stateDown =
          Promise.withResolvers<Awaited<ReturnType<typeof getCurrentKFactoryAccessState>>>();
        mockGetCurrentKFactoryAccessState.mockReturnValueOnce(stateDown.promise);
        mockLimit.mockRejectedValueOnce(new Error('membership down'));
        mockAssertOrganizationSso.mockRejectedValueOnce(
          new TRPCError({ code: 'FORBIDDEN', message: 'sso denied' })
        );
        const first = resolveKFactoryWorkspaceAccess(auth(), {
          kind: 'organization',
          organizationId,
        });
        expect(mockSelect).toHaveBeenCalledTimes(1);
        expect(mockAssertOrganizationSso).toHaveBeenCalledTimes(1);
        stateDown.reject(new Error('primary down'));
        await expect(first).resolves.toEqual({ status: 'unavailable' });
        expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();

        mockGetCurrentKFactoryAccessState.mockResolvedValueOnce({ status: 'denied' });
        mockLimit.mockRejectedValueOnce(new Error('membership down'));
        mockAssertOrganizationSso.mockRejectedValueOnce(new Error('policy down'));
        await expect(
          resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
        ).resolves.toEqual({ status: 'denied' });
        expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();

        mockGetCurrentKFactoryAccessState.mockResolvedValueOnce({
          status: 'allowed',
          personalAccountDisabled: false,
        });
        mockLimit.mockResolvedValueOnce([]);
        mockAssertOrganizationSso.mockRejectedValueOnce(new Error('policy down'));
        await expect(
          resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
        ).resolves.toEqual({ status: 'denied' });
        expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();

        mockGetCurrentKFactoryAccessState.mockResolvedValueOnce({
          status: 'allowed',
          personalAccountDisabled: false,
        });
        mockLimit.mockRejectedValueOnce(new Error('membership down'));
        mockAssertOrganizationSso.mockRejectedValueOnce(
          new TRPCError({ code: 'FORBIDDEN', message: 'sso denied' })
        );
        await expect(
          resolveKFactoryWorkspaceAccess(auth(), { kind: 'organization', organizationId })
        ).resolves.toEqual({ status: 'unavailable' });
        expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });
  });
});
