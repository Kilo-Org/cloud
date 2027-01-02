import {
  assertGitHubInstallationRuntimeAuthorized,
  filterAuthorizedGitHubInstallationIntegrationIds,
  getGitHubInstallationHolderRejectionReason,
  getGitHubRuntimeAssociationRejectionReason,
  GitHubRuntimeAuthorizationError,
  isGitHubRuntimeAssociationAuthorized,
  revalidateGitHubInstallationRuntimeAuthorized,
  type GitHubInstallationHolderState,
} from './runtime-authorization';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { PgDialect } from 'drizzle-orm/pg-core';
import { runWithGitHubRuntimeAuthorizationScope } from './runtime-authorization-scope';
import type * as MultipleInstallationsModule from './multiple-installations';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: { select: jest.fn() } }));

const mockHasGitHubReviewRepositoryAssignmentForOrganization = jest.fn();
const mockGetOrganizationsInGitHubReviewFamily = jest.fn(
  async (..._args: unknown[]) => [] as string[]
);
const mockIsOrganizationInGitHubReviewFamily = jest.fn(async (..._args: unknown[]) => false);
const mockCanOrganizationCreateSharedGitHubConnection = jest.fn((..._args: unknown[]) => false);
const mockGetSharedGitHubInstallationOrganizationIds = jest.fn(
  (..._args: unknown[]) => new Set<string>()
);

jest.mock('@/lib/integrations/github/review-repository-assignments', () => ({
  hasGitHubReviewRepositoryAssignmentForOrganization: (
    githubInstallationId: string,
    organizationId: string,
    repositoryId?: number
  ) =>
    mockHasGitHubReviewRepositoryAssignmentForOrganization(
      githubInstallationId,
      organizationId,
      repositoryId
    ),
  getOrganizationsInGitHubReviewFamily: (...args: unknown[]) =>
    mockGetOrganizationsInGitHubReviewFamily(...args),
  isOrganizationInGitHubReviewFamily: (...args: unknown[]) =>
    mockIsOrganizationInGitHubReviewFamily(...args),
}));

jest.mock('./multiple-installations', () => {
  const actual = jest.requireActual<typeof MultipleInstallationsModule>('./multiple-installations');
  return {
    canOrganizationCreateSharedGitHubConnection: (...args: unknown[]) =>
      mockCanOrganizationCreateSharedGitHubConnection(...args),
    getSharedGitHubInstallationOrganizationIds: (...args: unknown[]) =>
      mockGetSharedGitHubInstallationOrganizationIds(...args),
    getGitHubSharedConnectionAdmission: actual.getGitHubSharedConnectionAdmission,
  };
});

const association = {
  integration: {
    id: 'integration-1',
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    integration_status: 'active',
    suspended_at: null,
    auth_invalid_at: null,
    github_disconnected_at: null,
    github_connection_role: 'workflow',
    github_installation_id: '00000000-0000-4000-8000-000000000001',
    metadata: null,
  },
  installation: {
    lifecycle_state: 'active',
    sharing_mode: 'exclusive',
    suspended_at: null,
    deleted_at: null,
    auth_invalid_at: null,
  },
  organizationDeletedAt: null,
  userRecordId: 'user-1',
  userBlockedAt: null,
  userBlockedReason: null,
} as const;

describe('getGitHubInstallationHolderRejectionReason', () => {
  it('admits a healthy personal row', () => {
    expect(getGitHubInstallationHolderRejectionReason(association)).toBeNull();
  });

  it('admits a healthy organization row', () => {
    expect(
      getGitHubInstallationHolderRejectionReason({
        ...association,
        integration: {
          ...association.integration,
          owned_by_user_id: null,
          owned_by_organization_id: 'organization-1',
        },
        userRecordId: null,
      })
    ).toBeNull();
  });

  it('admits a roleless organization row', () => {
    // The holder contract stores no connection role: the organization workflow
    // connection definition matches a row without one, so a missing role cannot
    // disqualify a holder.
    const rolelessOrganization: GitHubInstallationHolderState = {
      integration: {
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        integration_status: 'active',
        suspended_at: null,
        auth_invalid_at: null,
        github_disconnected_at: null,
      },
      organizationDeletedAt: null,
      userRecordId: null,
      userBlockedAt: null,
      userBlockedReason: null,
    };

    expect(getGitHubInstallationHolderRejectionReason(rolelessOrganization)).toBeNull();
  });

  it('admits an absent row because there is no holder to reject', () => {
    expect(getGitHubInstallationHolderRejectionReason(null)).toBeNull();
  });

  it.each([
    [
      'integration_status',
      { ...association, integration: { ...association.integration, integration_status: null } },
    ],
    [
      'integration_status',
      {
        ...association,
        integration: { ...association.integration, integration_status: 'suspended' },
      },
    ],
    [
      'suspended',
      { ...association, integration: { ...association.integration, suspended_at: '2026-09-04' } },
    ],
    [
      'auth_invalid',
      {
        ...association,
        integration: { ...association.integration, auth_invalid_at: '2026-09-04' },
      },
    ],
    [
      'disconnected',
      {
        ...association,
        integration: { ...association.integration, github_disconnected_at: '2026-09-04' },
      },
    ],
    ['blocked_personal_owner', { ...association, userBlockedReason: 'blocked' }],
    ['blocked_personal_owner', { ...association, userBlockedAt: '2026-09-04T00:00:00.000Z' }],
    [
      'deleted_organization',
      {
        ...association,
        integration: {
          ...association.integration,
          owned_by_user_id: null,
          owned_by_organization_id: 'organization-1',
        },
        userRecordId: null,
        organizationDeletedAt: '2026-09-04',
      },
    ],
    ['missing_personal_owner', { ...association, userRecordId: null }],
    ['missing_personal_owner', { ...association, userRecordId: 'different-user' }],
    [
      'malformed_owner',
      { ...association, integration: { ...association.integration, owned_by_user_id: null } },
    ],
    [
      'malformed_owner',
      {
        ...association,
        integration: { ...association.integration, owned_by_organization_id: 'organization-1' },
      },
    ],
  ] as const)('rejects a holder with %s', (reason, candidate) => {
    expect(getGitHubInstallationHolderRejectionReason(candidate)).toBe(reason);
  });
});

describe('isGitHubRuntimeAssociationAuthorized', () => {
  it('allows a healthy association with an active canonical installation', () => {
    expect(isGitHubRuntimeAssociationAuthorized(association)).toBe(true);
  });

  it('preserves workflow authority regardless of legacy sharing mode', () => {
    expect(
      isGitHubRuntimeAssociationAuthorized({
        ...association,
        installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' },
      })
    ).toBe(true);
  });

  it('rejects agent-only associations for workflow consumers', () => {
    const shared = {
      ...association,
      integration: { ...association.integration, github_connection_role: 'agent_only' as const },
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
    };
    expect(isGitHubRuntimeAssociationAuthorized(shared)).toBe(false);
    expect(isGitHubRuntimeAssociationAuthorized(shared, { purpose: 'workflow' })).toBe(false);
    expect(getGitHubRuntimeAssociationRejectionReason(shared)).toBe('sharing_not_allowed');
  });

  it('allows agent-only associations for trusted agent and management purposes', () => {
    const shared = {
      ...association,
      integration: { ...association.integration, github_connection_role: 'agent_only' as const },
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
    };
    expect(isGitHubRuntimeAssociationAuthorized(shared, { purpose: 'agent' })).toBe(true);
    expect(
      getGitHubRuntimeAssociationRejectionReason(shared, { purpose: 'management' })
    ).toBeNull();
  });

  it('requires sharing admission for organization-owned agent-only associations', () => {
    const organizationShared = {
      ...association,
      integration: {
        ...association.integration,
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        github_connection_role: 'agent_only' as const,
      },
      userRecordId: null,
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
    };
    expect(
      getGitHubRuntimeAssociationRejectionReason(organizationShared, { purpose: 'agent' })
    ).toBe('sharing_not_allowed');
    expect(
      getGitHubRuntimeAssociationRejectionReason(organizationShared, { purpose: 'management' })
    ).toBe('sharing_not_allowed');
    expect(
      getGitHubRuntimeAssociationRejectionReason(organizationShared, {
        purpose: 'agent',
        agentOnlySharingAllowed: true,
      })
    ).toBeNull();
    expect(
      getGitHubRuntimeAssociationRejectionReason(
        {
          ...organizationShared,
          integration: { ...organizationShared.integration, github_installation_id: null },
          installation: null,
        },
        { purpose: 'agent', agentOnlySharingAllowed: true }
      )
    ).toBe('sharing_not_allowed');
  });

  it('admits an agent-only association for delegated Code Review work only', () => {
    const shared = {
      ...association,
      integration: { ...association.integration, github_connection_role: 'agent_only' as const },
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
    };
    expect(getGitHubRuntimeAssociationRejectionReason(shared, { purpose: 'code_review' })).toBe(
      'sharing_not_allowed'
    );
    expect(
      getGitHubRuntimeAssociationRejectionReason(shared, {
        purpose: 'code_review',
        delegatedCodeReview: true,
      })
    ).toBeNull();
  });

  it('accepts a roleless organization association that the workflow definition resolved', () => {
    const resolved = {
      ...association,
      integration: {
        ...association.integration,
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        github_connection_role: null,
      },
      userRecordId: null,
    };

    // Without the caller stating that the definition resolved the row, a
    // missing role is still a sharing decision this path must refuse.
    expect(getGitHubRuntimeAssociationRejectionReason(resolved)).toBe('sharing_not_allowed');
    expect(
      getGitHubRuntimeAssociationRejectionReason(resolved, {
        resolvedOrganizationWorkflowConnection: true,
      })
    ).toBeNull();
    expect(
      isGitHubRuntimeAssociationAuthorized(resolved, {
        resolvedOrganizationWorkflowConnection: true,
      })
    ).toBe(true);
  });

  it('keeps a roleless personal association refused even when a caller states the definition resolved it', () => {
    const rolelessPersonal = {
      ...association,
      integration: { ...association.integration, github_connection_role: null },
    };

    // Personal associations always store their role, so the definition cannot
    // have resolved one; the claim alone must not widen this gate.
    expect(
      getGitHubRuntimeAssociationRejectionReason(rolelessPersonal, {
        resolvedOrganizationWorkflowConnection: true,
      })
    ).toBe('sharing_not_allowed');
  });

  it('keeps an agent-only association refused on the workflow path when the definition is in play', () => {
    const shared = {
      ...association,
      integration: {
        ...association.integration,
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        github_connection_role: 'agent_only' as const,
      },
      userRecordId: null,
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
    };

    expect(
      getGitHubRuntimeAssociationRejectionReason(shared, {
        purpose: 'workflow',
        resolvedOrganizationWorkflowConnection: true,
      })
    ).toBe('sharing_not_allowed');
  });

  it('still enforces lifecycle health for agent consumers', () => {
    expect(isGitHubRuntimeAssociationAuthorized(association, { purpose: 'agent' })).toBe(true);
    expect(
      isGitHubRuntimeAssociationAuthorized(
        {
          ...association,
          installation: { ...association.installation!, suspended_at: '2026-09-04' },
        },
        { purpose: 'agent' }
      )
    ).toBe(false);
  });

  it('preserves an unbound healthy legacy association without accepting a broken canonical link', () => {
    expect(
      isGitHubRuntimeAssociationAuthorized({
        ...association,
        integration: { ...association.integration, github_installation_id: null },
        installation: null,
      })
    ).toBe(true);
    expect(isGitHubRuntimeAssociationAuthorized({ ...association, installation: null })).toBe(
      false
    );
  });

  it('denies a locally disconnected association', () => {
    expect(
      isGitHubRuntimeAssociationAuthorized({
        ...association,
        integration: {
          ...association.integration,
          github_disconnected_at: '2026-09-04T00:00:00.000Z',
        },
      })
    ).toBe(false);
  });

  it('denies a blocked personal owner', () => {
    expect(
      isGitHubRuntimeAssociationAuthorized({ ...association, userBlockedReason: 'blocked' })
    ).toBe(false);
  });

  it('denies a personal owner whose account carries a block timestamp', () => {
    const candidate = {
      ...association,
      userBlockedAt: new Date().toISOString(),
      userBlockedReason: null,
    };
    expect(getGitHubRuntimeAssociationRejectionReason(candidate)).toBe('blocked_personal_owner');
    expect(isGitHubRuntimeAssociationAuthorized(candidate)).toBe(false);
  });

  it('denies deleted owners and unhealthy canonical installations', () => {
    expect(
      isGitHubRuntimeAssociationAuthorized({
        ...association,
        integration: {
          ...association.integration,
          owned_by_user_id: null,
          owned_by_organization_id: 'org-1',
        },
        organizationDeletedAt: '2026-09-04T00:00:00.000Z',
      })
    ).toBe(false);
    expect(
      isGitHubRuntimeAssociationAuthorized({
        ...association,
        installation: {
          lifecycle_state: 'suspended',
          sharing_mode: 'exclusive',
          suspended_at: '2026-09-04T00:00:00.000Z',
          deleted_at: null,
          auth_invalid_at: null,
        },
      })
    ).toBe(false);
  });
});

const rejectionCases = [
  ['missing_association', null],
  [
    'malformed_owner',
    { ...association, integration: { ...association.integration, owned_by_user_id: null } },
  ],
  [
    'malformed_owner',
    {
      ...association,
      integration: { ...association.integration, owned_by_organization_id: 'org-1' },
    },
  ],
  ['missing_personal_owner', { ...association, userRecordId: null }],
  ['missing_personal_owner', { ...association, userRecordId: 'different-user' }],
  ['blocked_personal_owner', { ...association, userBlockedReason: 'sensitive blocked reason' }],
  [
    'deleted_organization',
    {
      ...association,
      integration: {
        ...association.integration,
        owned_by_user_id: null,
        owned_by_organization_id: 'org-1',
      },
      organizationDeletedAt: '2026-09-04',
    },
  ],
  [
    'integration_status',
    { ...association, integration: { ...association.integration, integration_status: null } },
  ],
  [
    'integration_status',
    {
      ...association,
      integration: { ...association.integration, integration_status: 'suspended' },
    },
  ],
  [
    'suspended',
    { ...association, integration: { ...association.integration, suspended_at: '2026-09-04' } },
  ],
  [
    'auth_invalid',
    { ...association, integration: { ...association.integration, auth_invalid_at: '2026-09-04' } },
  ],
  [
    'disconnected',
    {
      ...association,
      integration: { ...association.integration, github_disconnected_at: '2026-09-04' },
    },
  ],
  ['installation_unavailable', { ...association, installation: null }],
  [
    'installation_unavailable',
    {
      ...association,
      installation: { ...association.installation, lifecycle_state: 'suspended' },
    },
  ],
  [
    'sharing_not_allowed',
    {
      ...association,
      integration: { ...association.integration, github_connection_role: 'agent_only' },
    },
  ],
] as const;

describe('filterAuthorizedGitHubInstallationIntegrationIds', () => {
  beforeEach(() => {
    mockGetOrganizationsInGitHubReviewFamily.mockReset().mockResolvedValue([]);
    mockIsOrganizationInGitHubReviewFamily.mockReset().mockResolvedValue(false);
    mockCanOrganizationCreateSharedGitHubConnection.mockReset().mockReturnValue(false);
    mockGetSharedGitHubInstallationOrganizationIds.mockReset().mockReturnValue(new Set());
  });

  it('returns no ids without querying when given none', async () => {
    jest.mocked(db.select).mockClear();
    await expect(
      filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', [])
    ).resolves.toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('authorizes all matching integrations in one batched query', async () => {
    mockGetOrganizationsInGitHubReviewFamily.mockResolvedValueOnce(['organization-1']);
    const healthyAgentOnlyOrganization = {
      ...association,
      integration: {
        ...association.integration,
        id: 'integration-2',
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        github_connection_role: 'agent_only' as const,
      },
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
      userRecordId: null,
    };
    const blockedPersonal = {
      ...association,
      integration: { ...association.integration, id: 'integration-3' },
      userBlockedReason: 'blocked',
    };
    const deletedOrganization = {
      ...healthyAgentOnlyOrganization,
      integration: {
        ...healthyAgentOnlyOrganization.integration,
        id: 'integration-4',
        owned_by_organization_id: 'organization-2',
      },
      organizationDeletedAt: '2026-09-04',
    };
    const outerWhere = jest
      .fn()
      .mockResolvedValue([
        healthyAgentOnlyOrganization,
        blockedPersonal,
        association,
        deletedOrganization,
      ]);
    const outerQuery = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: outerWhere,
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValueOnce(outerQuery as never);

    await expect(
      filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', [
        'integration-1',
        'integration-2',
        'integration-3',
        'integration-4',
        'integration-5',
        'integration-1',
      ])
    ).resolves.toEqual(['integration-1', 'integration-2']);

    // One batched association query, independent of the number of candidate integrations.
    expect(db.select).toHaveBeenCalledTimes(1);
    const query = new PgDialect().sqlToQuery(outerWhere.mock.calls[0][0]);
    expect(query.sql).toContain(' in (');
    expect(query.params).toEqual(
      expect.arrayContaining([
        'integration-1',
        'integration-2',
        'integration-3',
        'integration-4',
        'integration-5',
      ])
    );
    expect(mockGetOrganizationsInGitHubReviewFamily).toHaveBeenCalledTimes(1);
    expect(mockGetOrganizationsInGitHubReviewFamily).toHaveBeenCalledWith(
      association.integration.github_installation_id,
      expect.arrayContaining(['organization-1', 'organization-2'])
    );
  });

  it('keeps allowlist-admitted associations authorized after the allowlist changes', async () => {
    mockGetOrganizationsInGitHubReviewFamily.mockReset().mockResolvedValue([]);
    mockIsOrganizationInGitHubReviewFamily.mockReset().mockResolvedValue(false);
    mockCanOrganizationCreateSharedGitHubConnection.mockReset().mockReturnValue(false);
    mockGetSharedGitHubInstallationOrganizationIds.mockReset().mockReturnValue(new Set());
    const allowlistedAgentOnly = {
      ...association,
      integration: {
        ...association.integration,
        id: 'integration-allowlisted',
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        github_connection_role: 'agent_only' as const,
        metadata: { github_shared_connection_admission: 'allowlist' },
      },
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
      userRecordId: null,
    };
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockResolvedValue([allowlistedAgentOnly]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await expect(
      filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', [
        'integration-allowlisted',
      ])
    ).resolves.toEqual(['integration-allowlisted']);
    expect(mockGetOrganizationsInGitHubReviewFamily).not.toHaveBeenCalled();
    expect(mockIsOrganizationInGitHubReviewFamily).not.toHaveBeenCalled();
  });

  it.each([
    ['review-family admission', { github_shared_connection_admission: 'review_family' }],
    ['null admission', { github_shared_connection_admission: null }],
    ['unknown admission', { github_shared_connection_admission: 'other' }],
    ['string metadata', 'allowlist'],
    ['array metadata', []],
    ['null metadata', null],
  ])('refuses %s outside the allowlist and live family', async (_label, metadata) => {
    const organizationAgentOnly = {
      ...association,
      integration: {
        ...association.integration,
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        github_connection_role: 'agent_only' as const,
        metadata,
      },
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
      userRecordId: null,
    };
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockResolvedValue([organizationAgentOnly]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await expect(
      filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', ['integration-1'])
    ).resolves.toEqual([]);
    expect(mockGetOrganizationsInGitHubReviewFamily).toHaveBeenCalledWith(
      association.integration.github_installation_id,
      ['organization-1']
    );
  });

  it('refuses organization agent-only associations outside the sharing allowlist and live family', async () => {
    const organizationAgentOnly = {
      ...association,
      integration: {
        ...association.integration,
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        github_connection_role: 'agent_only' as const,
      },
      userRecordId: null,
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
    };
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([organizationAgentOnly]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await expect(
      assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1', 'agent')
    ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });
    expect(mockIsOrganizationInGitHubReviewFamily).toHaveBeenCalledWith(
      association.integration.github_installation_id,
      'organization-1'
    );

    mockIsOrganizationInGitHubReviewFamily.mockResolvedValueOnce(true);
    await expect(
      assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1', 'agent')
    ).resolves.toBeUndefined();

    mockCanOrganizationCreateSharedGitHubConnection.mockReturnValueOnce(true);
    await expect(
      assertGitHubInstallationRuntimeAuthorized(
        'installation-1',
        'lite',
        'integration-1',
        'management'
      )
    ).resolves.toBeUndefined();
  });

  it('keeps a connection admitted through the sharing allowlist after it leaves the allowlist', async () => {
    const organizationAgentOnly = {
      ...association,
      integration: {
        ...association.integration,
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        github_connection_role: 'agent_only' as const,
        metadata: { github_shared_connection_admission: 'allowlist' },
      },
      userRecordId: null,
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
    };
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([organizationAgentOnly]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);
    mockGetOrganizationsInGitHubReviewFamily.mockReset().mockResolvedValue([]);
    mockGetSharedGitHubInstallationOrganizationIds.mockReset().mockReturnValue(new Set());
    mockCanOrganizationCreateSharedGitHubConnection.mockReset().mockReturnValue(false);
    mockIsOrganizationInGitHubReviewFamily.mockReset().mockResolvedValue(false);

    await expect(
      assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1', 'agent')
    ).resolves.toBeUndefined();
    expect(mockIsOrganizationInGitHubReviewFamily).not.toHaveBeenCalled();
  });
});

describe('runtime rejection diagnostics', () => {
  it.each(rejectionCases)('explains %s without changing rejection', (reason, candidate) => {
    expect(getGitHubRuntimeAssociationRejectionReason(candidate)).toBe(reason);
    expect(isGitHubRuntimeAssociationAuthorized(candidate)).toBe(false);
  });

  it.each([
    ['suspended_at', false],
    ['auth_invalid_at', false],
    ['github_disconnected_at', true],
  ] as const)('preserves undefined semantics for %s', (field, accepted) => {
    const candidate = {
      ...association,
      integration: { ...association.integration, [field]: undefined },
    };
    expect(isGitHubRuntimeAssociationAuthorized(candidate)).toBe(accepted);
  });

  it('preserves org acceptance when the left join has no deletion timestamp', () => {
    expect(
      isGitHubRuntimeAssociationAuthorized({
        ...association,
        integration: {
          ...association.integration,
          owned_by_user_id: null,
          owned_by_organization_id: 'org-1',
        },
        userRecordId: null,
      })
    ).toBe(true);
  });

  it.each(['unknown', 'active', 'suspended', 'deleted'] as const)(
    'rejects an unhealthy canonical installation regardless of %s lifecycle state',
    lifecycle_state => {
      expect(
        isGitHubRuntimeAssociationAuthorized({
          ...association,
          installation: {
            lifecycle_state,
            sharing_mode: 'exclusive',
            suspended_at: '2026-09-04',
            deleted_at: '2026-09-04',
            auth_invalid_at: '2026-09-04',
          },
        })
      ).toBe(false);
    }
  );

  it.each([
    ...rejectionCases.map(([reason, candidate]) => [reason, candidate ? [candidate] : []] as const),
    [
      'ambiguous_association',
      [
        association,
        { ...association, integration: { ...association.integration, id: 'integration-2' } },
      ],
    ] as const,
  ])('rejects %s with safe context using a bounded query', async (reason, rows) => {
    const limit = jest.fn().mockResolvedValue(rows);
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit,
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);
    const result = assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite');
    await expect(result).rejects.toBeInstanceOf(GitHubRuntimeAuthorizationError);
    await expect(result).rejects.toMatchObject({
      message: 'GitHub installation is unavailable for runtime use',
      reason,
      diagnostics: {
        installationId: 'installation-1',
        appType: 'lite',
        integrationIds: rows.map(row => row.integration.id),
      },
    });
    await result.catch(error => {
      expect(Object.keys(error.diagnostics).sort()).toEqual([
        'appType',
        'installationId',
        'integrationIds',
      ]);
      expect(JSON.stringify(error)).not.toContain('sensitive blocked reason');
    });
    // One association query guards unbound associations against shadowing an
    // already-canonicalized installation.
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(limit).toHaveBeenCalledTimes(1);
    expect(limit).toHaveBeenCalledWith(2);
  });

  it('narrows to a single candidate row when an exact expectedIntegrationId is supplied', async () => {
    const limit = jest.fn().mockResolvedValue([association]);
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit,
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1');

    expect(limit).toHaveBeenCalledWith(1);
  });

  it('treats an empty-string expectedIntegrationId as the generic, non-exact path', async () => {
    const limit = jest.fn().mockResolvedValue([association]);
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit,
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', '');

    // An empty string is falsy, so it must behave exactly like "no expectedIntegrationId"
    // (the generic, exclusive-only path) rather than being treated as an exact id to match.
    expect(limit).toHaveBeenCalledWith(2);
  });

  it('requires a repository assignment for delegated Code Review runtime access', async () => {
    const delegatedAssociation = {
      ...association,
      integration: {
        ...association.integration,
        owned_by_user_id: null,
        owned_by_organization_id: 'organization-1',
        github_connection_role: 'agent_only' as const,
      },
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
      userRecordId: null,
    };
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([delegatedAssociation]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    mockHasGitHubReviewRepositoryAssignmentForOrganization.mockClear();
    await expect(
      assertGitHubInstallationRuntimeAuthorized(
        'installation-1',
        'lite',
        'integration-1',
        'code_review'
      )
    ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });
    for (const repositoryId of [0, -1, 42.5]) {
      await expect(
        assertGitHubInstallationRuntimeAuthorized(
          'installation-1',
          'lite',
          'integration-1',
          'code_review',
          repositoryId
        )
      ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });
    }
    expect(mockHasGitHubReviewRepositoryAssignmentForOrganization).not.toHaveBeenCalled();

    mockHasGitHubReviewRepositoryAssignmentForOrganization.mockResolvedValueOnce(false);
    await expect(
      assertGitHubInstallationRuntimeAuthorized(
        'installation-1',
        'lite',
        'integration-1',
        'code_review',
        42
      )
    ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });

    mockHasGitHubReviewRepositoryAssignmentForOrganization.mockResolvedValueOnce(true);
    await expect(
      assertGitHubInstallationRuntimeAuthorized(
        'installation-1',
        'lite',
        'integration-1',
        'code_review',
        42
      )
    ).resolves.toBeUndefined();
    expect(mockHasGitHubReviewRepositoryAssignmentForOrganization).toHaveBeenCalledWith(
      association.integration.github_installation_id,
      'organization-1',
      42
    );
  });

  it('requires both an exact association and trusted purpose for secondary runtime access', async () => {
    const sharedAssociation = {
      ...association,
      integration: { ...association.integration, github_connection_role: 'agent_only' as const },
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
    };
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([sharedAssociation]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await expect(
      assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1', 'agent')
    ).resolves.toBeUndefined();
    await expect(
      assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1')
    ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });
    await expect(
      assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', undefined, 'agent')
    ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });
  });

  it('rejects a shared canonical installation on the generic (no exact id) path', async () => {
    const sharedAssociation = {
      ...association,
      integration: { ...association.integration, github_connection_role: 'agent_only' as const },
      installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
    };
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([sharedAssociation]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await expect(
      assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite')
    ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });
  });

  it('memoizes identical runtime authorization checks within a request scope', async () => {
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([association]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await runWithGitHubRuntimeAuthorizationScope(async () => {
      await assertGitHubInstallationRuntimeAuthorized(
        'installation-1',
        'lite',
        'integration-1',
        'workflow'
      );
      await assertGitHubInstallationRuntimeAuthorized(
        'installation-1',
        'lite',
        'integration-1',
        'workflow'
      );
      await assertGitHubInstallationRuntimeAuthorized(
        'installation-1',
        'lite',
        'integration-1',
        'workflow'
      );
    });

    expect(query.limit).toHaveBeenCalledTimes(1);
  });

  it('bypasses the request-scoped memo when revalidating deferred work', async () => {
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValueOnce([association]).mockResolvedValueOnce([]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await runWithGitHubRuntimeAuthorizationScope(async () => {
      await assertGitHubInstallationRuntimeAuthorized(
        'installation-1',
        'lite',
        'integration-1',
        'workflow'
      );
      await expect(
        revalidateGitHubInstallationRuntimeAuthorized(
          'installation-1',
          'lite',
          'integration-1',
          'workflow'
        )
      ).rejects.toMatchObject({ reason: 'missing_association' });
    });

    expect(query.limit).toHaveBeenCalledTimes(2);
  });

  it('keeps authorization denials memoized within a request scope', async () => {
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await runWithGitHubRuntimeAuthorizationScope(async () => {
      await expect(
        assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1')
      ).rejects.toBeInstanceOf(GitHubRuntimeAuthorizationError);
      await expect(
        assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1')
      ).rejects.toBeInstanceOf(GitHubRuntimeAuthorizationError);
    });

    expect(query.limit).toHaveBeenCalledTimes(1);
  });

  it('evicts transient authorization failures within a request scope so a later attempt can retry', async () => {
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest
        .fn()
        .mockRejectedValueOnce(new Error('database unavailable'))
        .mockResolvedValueOnce([association]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValue(query as never);

    await runWithGitHubRuntimeAuthorizationScope(async () => {
      await expect(
        assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1')
      ).rejects.toThrow('database unavailable');
      await expect(
        assertGitHubInstallationRuntimeAuthorized('installation-1', 'lite', 'integration-1')
      ).resolves.toBeUndefined();
    });

    expect(query.limit).toHaveBeenCalledTimes(2);
  });

  it('shares request-scoped memoization with batched authorization filtering', async () => {
    const outerQuery = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockResolvedValue([association]),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValueOnce(outerQuery as never);

    await runWithGitHubRuntimeAuthorizationScope(async () => {
      await expect(
        filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', [
          'integration-1',
          'integration-1',
        ])
      ).resolves.toEqual(['integration-1']);
      await expect(
        filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', [
          'integration-1',
          'integration-1',
        ])
      ).resolves.toEqual(['integration-1']);
    });

    expect(db.select).toHaveBeenCalledTimes(1);
  });
});
