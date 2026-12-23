import {
  assertGitHubInstallationRuntimeAuthorized,
  filterAuthorizedGitHubInstallationIntegrationIds,
  getGitHubInstallationHolderRejectionReason,
  getGitHubRuntimeAssociationRejectionReason,
  GitHubRuntimeAuthorizationError,
  isGitHubRuntimeAssociationAuthorized,
  type GitHubInstallationHolderState,
} from './runtime-authorization';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { PgDialect } from 'drizzle-orm/pg-core';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: { select: jest.fn() } }));

const mockHasGitHubReviewRepositoryAssignmentForOrganization = jest.fn();
const mockIsOrganizationInGitHubReviewFamily = jest.fn(
  async (_githubInstallationId: string, _organizationId: string) => false
);
const mockFilterOrganizationsInGitHubReviewFamily = jest.fn(
  async (_githubInstallationId: string, _organizationIds: readonly string[]) => [] as string[]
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
  isOrganizationInGitHubReviewFamily: (githubInstallationId: string, organizationId: string) =>
    mockIsOrganizationInGitHubReviewFamily(githubInstallationId, organizationId),
  filterOrganizationsInGitHubReviewFamily: (
    githubInstallationId: string,
    organizationIds: readonly string[]
  ) => mockFilterOrganizationsInGitHubReviewFamily(githubInstallationId, organizationIds),
}));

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

  it('requires explicit shared admission for organization-owned agent-only associations', () => {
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
    expect(getGitHubRuntimeAssociationRejectionReason(shared, { purpose: 'agent' })).toBe(
      'sharing_not_allowed'
    );
    expect(getGitHubRuntimeAssociationRejectionReason(shared, { purpose: 'management' })).toBe(
      'sharing_not_allowed'
    );
    expect(
      getGitHubRuntimeAssociationRejectionReason(shared, {
        purpose: 'agent',
        sharedOrganizationAdmitted: true,
      })
    ).toBeNull();
    expect(
      getGitHubRuntimeAssociationRejectionReason(shared, {
        purpose: 'management',
        sharedOrganizationAdmitted: true,
      })
    ).toBeNull();
    expect(
      getGitHubRuntimeAssociationRejectionReason(shared, {
        purpose: 'code_review',
        delegatedCodeReview: true,
      })
    ).toBeNull();
    expect(
      getGitHubRuntimeAssociationRejectionReason(shared, {
        purpose: 'workflow',
        sharedOrganizationAdmitted: true,
      })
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
  it('returns no ids without querying when given none', async () => {
    jest.mocked(db.select).mockClear();
    await expect(
      filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', [])
    ).resolves.toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('authorizes all matching integrations in one batched query', async () => {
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
    const subQuery = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnValue({}),
    };
    jest
      .mocked(db.select)
      .mockClear()
      .mockReturnValueOnce(outerQuery as never)
      .mockReturnValueOnce(subQuery as never);
    mockFilterOrganizationsInGitHubReviewFamily.mockClear();
    mockFilterOrganizationsInGitHubReviewFamily.mockResolvedValueOnce(['organization-1']);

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

    // One batched association query plus its notExists canonical-installation subquery,
    // independent of the number of candidate integrations.
    expect(db.select).toHaveBeenCalledTimes(2);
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
  });

  it('validates organization-owned agent-only rows against the allowlist and family', async () => {
    const previousAllowlist = process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
    const allowlistedOrganization = '00000000-0000-4000-8000-00000000000a';
    const familyOrganization = '00000000-0000-4000-8000-00000000000b';
    const outsiderOrganization = '00000000-0000-4000-8000-00000000000c';
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = allowlistedOrganization;
    try {
      const baseAssociation = {
        ...association,
        integration: {
          ...association.integration,
          owned_by_user_id: null,
          github_connection_role: 'agent_only' as const,
          github_installation_id: 'canonical-installation-1',
        },
        installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
        userRecordId: null,
      };
      const associations = [
        {
          ...baseAssociation,
          integration: {
            ...baseAssociation.integration,
            id: 'integration-allowlisted',
            owned_by_organization_id: allowlistedOrganization,
          },
        },
        {
          ...baseAssociation,
          integration: {
            ...baseAssociation.integration,
            id: 'integration-family',
            owned_by_organization_id: familyOrganization,
          },
        },
        {
          ...baseAssociation,
          integration: {
            ...baseAssociation.integration,
            id: 'integration-outsider',
            owned_by_organization_id: outsiderOrganization,
          },
        },
      ];
      const query = {
        from: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockResolvedValue(associations),
      };
      jest
        .mocked(db.select)
        .mockClear()
        .mockReturnValueOnce(query as never)
        .mockReturnValueOnce({
          from: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnValue({}),
        } as never);
      mockFilterOrganizationsInGitHubReviewFamily.mockClear();
      mockFilterOrganizationsInGitHubReviewFamily.mockResolvedValueOnce([familyOrganization]);

      await expect(
        filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', [
          'integration-allowlisted',
          'integration-family',
          'integration-outsider',
        ])
      ).resolves.toEqual(['integration-allowlisted', 'integration-family']);
      expect(mockFilterOrganizationsInGitHubReviewFamily).toHaveBeenCalledTimes(1);
      expect(mockFilterOrganizationsInGitHubReviewFamily).toHaveBeenCalledWith(
        'canonical-installation-1',
        [familyOrganization, outsiderOrganization]
      );
    } finally {
      if (previousAllowlist === undefined) {
        delete process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
      } else {
        process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = previousAllowlist;
      }
    }
  });

  it('rejects allowlist-admitted organization-owned rows after removal from the allowlist', async () => {
    const previousAllowlist = process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
    const allowlistedOrganization = '00000000-0000-4000-8000-00000000000a';
    try {
      const candidate = {
        ...association,
        integration: {
          ...association.integration,
          owned_by_user_id: null,
          owned_by_organization_id: allowlistedOrganization,
          github_connection_role: 'agent_only' as const,
          github_installation_id: 'canonical-installation-1',
        },
        installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
        userRecordId: null,
      };
      const query = {
        from: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockResolvedValue([candidate]),
      };
      const subQuery = {
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnValue({}),
      };
      const select = jest.mocked(db.select).mockClear();
      mockFilterOrganizationsInGitHubReviewFamily.mockClear();

      process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = allowlistedOrganization;
      select.mockReturnValueOnce(query as never).mockReturnValueOnce(subQuery as never);
      await expect(
        filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', [
          'integration-1',
        ])
      ).resolves.toEqual(['integration-1']);
      expect(mockFilterOrganizationsInGitHubReviewFamily).not.toHaveBeenCalled();

      process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
      select.mockReturnValueOnce(query as never).mockReturnValueOnce(subQuery as never);
      mockFilterOrganizationsInGitHubReviewFamily.mockResolvedValueOnce([]);
      await expect(
        filterAuthorizedGitHubInstallationIntegrationIds('installation-1', 'lite', [
          'integration-1',
        ])
      ).resolves.toEqual([]);
      expect(mockFilterOrganizationsInGitHubReviewFamily).toHaveBeenCalledWith(
        'canonical-installation-1',
        [allowlistedOrganization]
      );
    } finally {
      if (previousAllowlist === undefined) {
        delete process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
      } else {
        process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = previousAllowlist;
      }
    }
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
    // Called twice: once for the outer association query, once for the notExists
    // canonical-installation subquery that guards unbound associations against shadowing an
    // already-canonicalized installation.
    expect(db.select).toHaveBeenCalledTimes(2);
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

  it('revalidates organization-owned agent-only admission for exact agent purposes', async () => {
    const previousAllowlist = process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
    try {
      const sharedAssociation = {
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
        limit: jest.fn().mockResolvedValue([sharedAssociation]),
      };
      jest
        .mocked(db.select)
        .mockClear()
        .mockReturnValue(query as never);

      mockIsOrganizationInGitHubReviewFamily.mockClear();
      mockIsOrganizationInGitHubReviewFamily.mockResolvedValueOnce(false);
      await expect(
        assertGitHubInstallationRuntimeAuthorized(
          'installation-1',
          'lite',
          'integration-1',
          'agent'
        )
      ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });
      expect(mockIsOrganizationInGitHubReviewFamily).toHaveBeenCalledWith(
        association.integration.github_installation_id,
        'organization-1'
      );

      mockIsOrganizationInGitHubReviewFamily.mockResolvedValueOnce(true);
      await expect(
        assertGitHubInstallationRuntimeAuthorized(
          'installation-1',
          'lite',
          'integration-1',
          'management'
        )
      ).resolves.toBeUndefined();
    } finally {
      if (previousAllowlist === undefined) {
        delete process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
      } else {
        process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = previousAllowlist;
      }
    }
  });

  it('admits an allowlisted organization-owned agent-only association without a family query', async () => {
    const previousAllowlist = process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS =
      '00000000-0000-4000-8000-00000000000a';
    try {
      const sharedAssociation = {
        ...association,
        integration: {
          ...association.integration,
          owned_by_user_id: null,
          owned_by_organization_id: '00000000-0000-4000-8000-00000000000a',
          github_connection_role: 'agent_only' as const,
        },
        installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
        userRecordId: null,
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

      mockIsOrganizationInGitHubReviewFamily.mockClear();
      await expect(
        assertGitHubInstallationRuntimeAuthorized(
          'installation-1',
          'lite',
          'integration-1',
          'agent'
        )
      ).resolves.toBeUndefined();
      expect(mockIsOrganizationInGitHubReviewFamily).not.toHaveBeenCalled();
    } finally {
      if (previousAllowlist === undefined) {
        delete process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
      } else {
        process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = previousAllowlist;
      }
    }
  });

  it('rejects an allowlisted organization-owned association after allowlist removal', async () => {
    const previousAllowlist = process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS =
      '00000000-0000-4000-8000-00000000000a';
    try {
      const sharedAssociation = {
        ...association,
        integration: {
          ...association.integration,
          owned_by_user_id: null,
          owned_by_organization_id: '00000000-0000-4000-8000-00000000000a',
          github_connection_role: 'agent_only' as const,
        },
        installation: { ...association.installation!, sharing_mode: 'web_cloud_agent' as const },
        userRecordId: null,
      };
      const query = {
        from: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        limit: jest.fn().mockResolvedValue([sharedAssociation]),
      };
      const select = jest
        .mocked(db.select)
        .mockClear()
        .mockReturnValue(query as never);

      await expect(
        assertGitHubInstallationRuntimeAuthorized(
          'installation-1',
          'lite',
          'integration-1',
          'agent'
        )
      ).resolves.toBeUndefined();

      process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
      mockIsOrganizationInGitHubReviewFamily.mockClear();
      mockIsOrganizationInGitHubReviewFamily.mockResolvedValueOnce(false);
      select.mockReturnValue(query as never);
      await expect(
        assertGitHubInstallationRuntimeAuthorized(
          'installation-1',
          'lite',
          'integration-1',
          'agent'
        )
      ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });
      expect(mockIsOrganizationInGitHubReviewFamily).toHaveBeenCalledWith(
        association.integration.github_installation_id,
        '00000000-0000-4000-8000-00000000000a'
      );
    } finally {
      if (previousAllowlist === undefined) {
        delete process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
      } else {
        process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = previousAllowlist;
      }
    }
  });
});
