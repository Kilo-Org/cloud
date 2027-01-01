import type { WorkerDb } from '@kilocode/db/client';
import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as BalanceValidation from '../../balance-validation.js';
import type { Env, TRPCContext } from '../../types.js';
import type * as WorkspacePullRequestModule from '../../session/workspace-pull-request.js';
import type * as EnvironmentBuildTargetModule from '../../environment-build/target.js';

const handlerMocks = vi.hoisted(() => ({
  getPgDb: vi.fn(),
  admitsInteractiveOrganizationCredential: vi.fn(),
  validateBalanceOnly: vi.fn(),
  readEnvironmentReference: vi.fn(),
  loadEnvironmentBuildInput: vi.fn(),
  listProfileMetadata: vi.fn(),
  listProfiles: vi.fn(),
  setDefaultProfile: vi.fn(),
  clearDefaultProfile: vi.fn(),
  environmentActorAccess: vi.fn(),
  collectEnvironmentSecretPins: vi.fn(),
  resolveEnvironmentBuildTarget: vi.fn(),
  readWorkspacePullRequestSummaries: vi.fn(),
}));

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: handlerMocks.admitsInteractiveOrganizationCredential,
}));
vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof CloudAgentProfile>()),
  readEnvironmentReference: handlerMocks.readEnvironmentReference,
  loadEnvironmentBuildInput: handlerMocks.loadEnvironmentBuildInput,
  listProfileMetadata: handlerMocks.listProfileMetadata,
  listProfiles: handlerMocks.listProfiles,
  setDefaultProfile: handlerMocks.setDefaultProfile,
  clearDefaultProfile: handlerMocks.clearDefaultProfile,
}));
vi.mock('../../db/pg.js', () => ({ getPgDb: handlerMocks.getPgDb }));
vi.mock('../../balance-validation.js', async importOriginal => ({
  ...(await importOriginal<typeof BalanceValidation>()),
  validateBalanceOnly: handlerMocks.validateBalanceOnly,
}));
vi.mock('../../environment-build/access.js', () => ({
  environmentActorAccess: handlerMocks.environmentActorAccess,
}));
vi.mock('../../environment-build/target.js', async importOriginal => ({
  ...(await importOriginal<typeof EnvironmentBuildTargetModule>()),
  resolveEnvironmentBuildTarget: handlerMocks.resolveEnvironmentBuildTarget,
}));
vi.mock('../../v1/admission.js', () => ({
  environmentBuildTargetPolicy: vi.fn(),
  managedComputeSkipsBalance: () => false,
}));
vi.mock('../../v1/environment-secret-pins.js', () => ({
  collectEnvironmentSecretPins: handlerMocks.collectEnvironmentSecretPins,
}));
vi.mock('../../session/workspace-pull-request.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspacePullRequestModule>()),
  readWorkspacePullRequestSummaries: handlerMocks.readWorkspacePullRequestSummaries,
}));

import { router } from '../auth.js';
import { withInteractiveSessionSso } from '../../interactive-session-sso.js';
import { getAnalysisCreditAdmission } from './analysis-credit-admission.js';
import { buildEnvironment, getEnvironmentNetworkSecretPins } from './environment-build.js';
import { getAuthorizedHostedWorkspace } from './hosted-workspace-access.js';
import { getHostedWorkspace } from './hosted-workspace-list.js';
import { listHostedWorkspaceProfiles } from './hosted-workspace-profiles.js';
import { refreshHostedWorkspacePullRequest } from './hosted-workspace-pull-request-refresh.js';
import { assertOrganizationMembership } from './organization-membership.js';

function membershipDb(rows: unknown[]) {
  const limit = vi.fn(async () => rows);
  const where = vi.fn((_condition: SQL) => ({ limit }));
  const innerJoin = vi.fn((_table: unknown, _on: SQL) => ({ where }));
  const from = vi.fn(() => ({ innerJoin }));
  const select = vi.fn(() => ({ from }));
  return { db: { select } as unknown as WorkerDb, select, from, innerJoin, where, limit };
}

const userId = 'usr_1';
const organizationId = '11111111-1111-4111-8111-111111111111';
const environmentId = '8f1f1c58-6c3f-4a1a-9e64-0d5f1f3c2b11';
const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111' as const;

function organizationWorkspace() {
  return {
    workspaceId,
    userId,
    organizationId,
    name: null,
    repositoryProvider: null,
    gitUrl: null,
    gitBranch: null,
    profileId: null,
    deletionState: 'active' as const,
    created: 1,
    updated: 1,
    lastActivity: 1,
    sessions: [],
    nextSessionCursor: null,
  };
}

function trpcContext(env: Env): TRPCContext {
  return {
    env,
    userId,
    authToken: 'control-token',
    request: new Request('https://worker.test/trpc'),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  handlerMocks.getPgDb.mockReset().mockReturnValue(membershipDb([{ id: 'membership_1' }]).db);
  handlerMocks.admitsInteractiveOrganizationCredential.mockReset().mockResolvedValue(true);
  handlerMocks.validateBalanceOnly.mockReset().mockResolvedValue({ success: true });
  handlerMocks.readEnvironmentReference.mockReset().mockResolvedValue({
    owner: { type: 'organization', id: organizationId },
    configurationRevision: 3,
  });
  handlerMocks.loadEnvironmentBuildInput.mockReset().mockResolvedValue(null);
  handlerMocks.listProfileMetadata.mockReset().mockResolvedValue([]);
  handlerMocks.listProfiles.mockReset().mockResolvedValue([]);
  handlerMocks.setDefaultProfile.mockReset().mockResolvedValue(undefined);
  handlerMocks.clearDefaultProfile.mockReset().mockResolvedValue(undefined);
  handlerMocks.environmentActorAccess.mockReset().mockResolvedValue('manage');
  handlerMocks.collectEnvironmentSecretPins.mockReset().mockResolvedValue([]);
  handlerMocks.resolveEnvironmentBuildTarget.mockReset();
  handlerMocks.readWorkspacePullRequestSummaries.mockReset().mockResolvedValue(new Map());
});

describe('assertOrganizationMembership', () => {
  it('joins organizations and filters out soft-deleted organizations', async () => {
    const membership = membershipDb([{ id: 'membership_1' }]);

    await expect(
      assertOrganizationMembership(membership.db, 'usr_1', 'org_1')
    ).resolves.toBeUndefined();

    expect(membership.select).toHaveBeenCalledOnce();
    expect(membership.from).toHaveBeenCalledOnce();
    expect(membership.innerJoin).toHaveBeenCalledOnce();
    expect(membership.limit).toHaveBeenCalledWith(1);

    const dialect = new PgDialect();
    const join = dialect.sqlToQuery(membership.innerJoin.mock.calls[0]![1]);
    expect(join.sql).toContain(
      '"organizations"."id" = "organization_memberships"."organization_id"'
    );
    expect(join.sql).toContain('"organizations"."deleted_at" is null');

    const filter = dialect.sqlToQuery(membership.where.mock.calls[0]![0]);
    expect(filter.params).toEqual(['org_1', 'usr_1']);
    expect(filter.sql).toContain('NOT EXISTS (');
    expect(filter.sql).toContain(
      '"organization_service_accounts"."kilo_user_id" = "organization_memberships"."kilo_user_id"'
    );
    expect(filter.sql).toContain(`"organization_service_accounts"."status" <> 'active'`);
    expect(filter.sql).toContain('"organization_service_accounts"."deleted_at" IS NOT NULL');
  });

  it('rejects with FORBIDDEN when the user has no live organization membership', async () => {
    const membership = membershipDb([]);

    await expect(
      assertOrganizationMembership(membership.db, 'usr_1', 'org_1')
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You do not have access to this organization',
    });
  });

  it('enforces live organization SSO for an admitted member', async () => {
    const membership = membershipDb([{ id: 'membership_1' }]);
    handlerMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        assertOrganizationMembership(membership.db, 'usr_1', 'org_1')
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });

    expect(handlerMocks.admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(
      membership.db,
      { organizationId: 'org_1', amr: undefined }
    );
  });

  it('does not read SSO policy for a non-member', async () => {
    const membership = membershipDb([]);

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        assertOrganizationMembership(membership.db, 'usr_1', 'org_1')
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You do not have access to this organization',
    });

    expect(handlerMocks.admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it('fails closed when the SSO policy read fails', async () => {
    const membership = membershipDb([{ id: 'membership_1' }]);
    handlerMocks.admitsInteractiveOrganizationCredential.mockRejectedValue(
      new Error('policy read failed')
    );

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        assertOrganizationMembership(membership.db, 'usr_1', 'org_1')
      )
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });
});

describe('organization-scoped handlers enforce live SSO', () => {
  it('gates analysis credit admission before reading the organization balance', async () => {
    handlerMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    handlerMocks.validateBalanceOnly.mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits: $1 minimum required',
    });
    const caller = router({ getAnalysisCreditAdmission }).createCaller(
      trpcContext({ KILOCODE_BACKEND_BASE_URL: 'https://backend.test' } as Env)
    );

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        caller.getAnalysisCreditAdmission({ organizationId })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(handlerMocks.validateBalanceOnly).not.toHaveBeenCalled();
  });

  it('fails closed on analysis credit admission policy read errors', async () => {
    handlerMocks.admitsInteractiveOrganizationCredential.mockRejectedValue(
      new Error('policy read failed')
    );
    const caller = router({ getAnalysisCreditAdmission }).createCaller(
      trpcContext({ KILOCODE_BACKEND_BASE_URL: 'https://backend.test' } as Env)
    );

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        caller.getAnalysisCreditAdmission({ organizationId })
      )
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(handlerMocks.validateBalanceOnly).not.toHaveBeenCalled();
  });

  it('refuses an analysis credit admission non-member before any SSO policy read', async () => {
    handlerMocks.getPgDb.mockReturnValue(membershipDb([]).db);
    const caller = router({ getAnalysisCreditAdmission }).createCaller(
      trpcContext({ KILOCODE_BACKEND_BASE_URL: 'https://backend.test' } as Env)
    );

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        caller.getAnalysisCreditAdmission({ organizationId })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You do not have access to this organization',
    });
    expect(handlerMocks.admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(handlerMocks.validateBalanceOnly).not.toHaveBeenCalled();
  });

  it('enforces SSO for organization-hosted workspace profiles after membership', async () => {
    handlerMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const caller = router({ listHostedWorkspaceProfiles }).createCaller(trpcContext({} as Env));

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        caller.listHostedWorkspaceProfiles({ kilocodeOrganizationId: organizationId })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(handlerMocks.listProfileMetadata).not.toHaveBeenCalled();
  });

  it('does not probe SSO policy for a hosted workspace profile non-member', async () => {
    handlerMocks.getPgDb.mockReturnValue(membershipDb([]).db);
    const caller = router({ listHostedWorkspaceProfiles }).createCaller(trpcContext({} as Env));

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        caller.listHostedWorkspaceProfiles({ kilocodeOrganizationId: organizationId })
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Profile access denied' });
    expect(handlerMocks.admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(handlerMocks.listProfileMetadata).not.toHaveBeenCalled();
  });

  it('enforces SSO for a requested organization before reading its workspace', async () => {
    handlerMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const getCloudAgentWorkspace = vi.fn(async () => organizationWorkspace());
    const ctx = {
      env: { SESSION_INGEST: { getCloudAgentWorkspace } } as unknown as Env,
      userId,
    };

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        getAuthorizedHostedWorkspace(ctx, { workspaceId, kilocodeOrganizationId: organizationId })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(getCloudAgentWorkspace).not.toHaveBeenCalled();
  });

  it('enforces SSO for the owning organization of a resolved workspace', async () => {
    handlerMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const getCloudAgentWorkspace = vi.fn(async () => organizationWorkspace());
    const ctx = {
      env: { SESSION_INGEST: { getCloudAgentWorkspace } } as unknown as Env,
      userId,
    };

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        getAuthorizedHostedWorkspace(ctx, { workspaceId })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
  });

  it('does not probe SSO policy for an unauthorized requested workspace organization', async () => {
    handlerMocks.getPgDb.mockReturnValue(membershipDb([]).db);
    const getCloudAgentWorkspace = vi.fn(async () => organizationWorkspace());
    const ctx = {
      env: { SESSION_INGEST: { getCloudAgentWorkspace } } as unknown as Env,
      userId,
    };

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        getAuthorizedHostedWorkspace(ctx, { workspaceId, kilocodeOrganizationId: organizationId })
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Workspace access denied' });
    expect(handlerMocks.admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(getCloudAgentWorkspace).not.toHaveBeenCalled();
  });

  it('enforces SSO when a hosted workspace resolves to an organization', async () => {
    handlerMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const getCloudAgentWorkspace = vi.fn(async () => organizationWorkspace());
    const caller = router({ getHostedWorkspace }).createCaller(
      trpcContext({ SESSION_INGEST: { getCloudAgentWorkspace } } as unknown as Env)
    );

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        caller.getHostedWorkspace({ workspaceId })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(handlerMocks.readWorkspacePullRequestSummaries).not.toHaveBeenCalled();
  });

  it('enforces SSO before refreshing an organization workspace pull request', async () => {
    handlerMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'refreshed', retryAt: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    const getCloudAgentWorkspace = vi.fn(async () => organizationWorkspace());
    const caller = router({ refreshHostedWorkspacePullRequest }).createCaller(
      trpcContext({
        SESSION_INGEST: { getCloudAgentWorkspace },
        INTERNAL_API_SECRET: 'internal-secret',
        KILOCODE_BACKEND_BASE_URL: 'https://api.test',
      } as unknown as Env)
    );

    try {
      await expect(
        withInteractiveSessionSso({ amr: undefined }, () =>
          caller.refreshHostedWorkspacePullRequest({ workspaceId })
        )
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not probe SSO policy when a workspace pull request refresh user lacks membership', async () => {
    handlerMocks.getPgDb.mockReturnValue(membershipDb([]).db);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const getCloudAgentWorkspace = vi.fn(async () => organizationWorkspace());
    const caller = router({ refreshHostedWorkspacePullRequest }).createCaller(
      trpcContext({ SESSION_INGEST: { getCloudAgentWorkspace } } as unknown as Env)
    );

    try {
      await expect(
        withInteractiveSessionSso({ amr: undefined }, () =>
          caller.refreshHostedWorkspacePullRequest({ workspaceId })
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Workspace access denied' });
      expect(handlerMocks.admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('enforces SSO for an authorized environment build before resolving the build target', async () => {
    handlerMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    handlerMocks.loadEnvironmentBuildInput.mockResolvedValue({
      reference: {
        owner: { type: 'organization', id: organizationId },
        configurationRevision: 3,
      },
      repoFullName: 'acme/repo',
      commands: [],
      sandboxAllocation: null,
      egressMode: null,
    });
    const requestBuild = vi.fn();
    const getByName = vi.fn(() => ({ requestBuild }));
    const caller = router({ buildEnvironment }).createCaller(
      trpcContext({ ENVIRONMENT_BUILD: { getByName } } as unknown as Env)
    );

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        caller.buildEnvironment({
          environmentId,
          kilocodeOrganizationId: organizationId,
          expectedRevision: 1,
          requestId: '12345678-1234-4234-8234-123456789abc',
        })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(handlerMocks.loadEnvironmentBuildInput).toHaveBeenCalledOnce();
    expect(handlerMocks.readEnvironmentReference).not.toHaveBeenCalled();
    expect(handlerMocks.resolveEnvironmentBuildTarget).not.toHaveBeenCalled();
    expect(handlerMocks.validateBalanceOnly).not.toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
    expect(requestBuild).not.toHaveBeenCalled();
  });

  it('does not probe SSO policy for an environment actor without access', async () => {
    handlerMocks.environmentActorAccess.mockResolvedValue('none');
    handlerMocks.loadEnvironmentBuildInput.mockResolvedValue({
      reference: {
        owner: { type: 'organization', id: organizationId },
        configurationRevision: 3,
      },
      repoFullName: 'acme/repo',
      commands: [],
      sandboxAllocation: null,
      egressMode: null,
    });
    const getByName = vi.fn();
    const caller = router({ buildEnvironment }).createCaller(
      trpcContext({ ENVIRONMENT_BUILD: { getByName } } as unknown as Env)
    );

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        caller.buildEnvironment({
          environmentId,
          kilocodeOrganizationId: organizationId,
          expectedRevision: 1,
          requestId: '12345678-1234-4234-8234-123456789abc',
        })
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Environment not found' });
    expect(handlerMocks.loadEnvironmentBuildInput).toHaveBeenCalledOnce();
    expect(handlerMocks.readEnvironmentReference).not.toHaveBeenCalled();
    expect(handlerMocks.admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(handlerMocks.resolveEnvironmentBuildTarget).not.toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
  });

  it('enforces SSO for organization environment network secret pins', async () => {
    handlerMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const caller = router({ getEnvironmentNetworkSecretPins }).createCaller(trpcContext({} as Env));

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        caller.getEnvironmentNetworkSecretPins({
          environmentId,
          kilocodeOrganizationId: organizationId,
        })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(handlerMocks.readEnvironmentReference).not.toHaveBeenCalled();
    expect(handlerMocks.collectEnvironmentSecretPins).not.toHaveBeenCalled();
  });
});
