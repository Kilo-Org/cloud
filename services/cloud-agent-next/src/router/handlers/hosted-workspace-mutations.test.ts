import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import type { WorkerDb } from '@kilocode/db/client';
import type * as OperationLedgerModule from '@kilocode/db/operation-ledger';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { appRouter } from '../../router.js';
import type * as SessionRegistration from '../../session/session-registration.js';
import type { SessionCreateRequest } from '../../session/session-requests.js';
import type { TRPCContext } from '../../types.js';
import {
  CreateHostedWorkspaceInput,
  DeleteHostedWorkspaceSessionInput,
  DeleteHostedWorkspaceSessionOutput,
  hostedWorkspaceCreateRequest,
} from './hosted-workspace-mutations.js';
import { CreateHostedWorkspaceSessionInput } from './session-worktree.js';
import { profileResolutionPolicyForSessionCreateOrigin } from './session-creation-preflight.js';

const mocks = vi.hoisted(() => ({
  admitOperation: vi.fn(),
  getOperation: vi.fn(),
  markReconcilePending: vi.fn(),
  recordOperationProgress: vi.fn(),
  settleOperation: vi.fn(),
  getPgDb: vi.fn(),
  requireCurrentSessionAccess: vi.fn(),
  mergeProfileConfiguration: vi.fn(),
  mergeExplicitProfileConfiguration: vi.fn(),
  loadEnvironmentForSession: vi.fn(),
  loadHostedEnvironmentForSession: vi.fn(),
  getBuiltinAgentSettings: vi.fn(),
  getCloudAgentUserSettings: vi.fn(),
  getModelContextLimits: vi.fn(),
  getWebSearchPreference: vi.fn(),
  assertRepositoryAccessBeforeSessionCreation: vi.fn(),
  assertEnvironmentRepositoriesAccess: vi.fn(),
  assertKiloModelAvailable: vi.fn(),
  createSessionWithLedger: vi.fn(),
  diagnostic: vi.fn(),
}));

vi.mock('@kilocode/db/operation-ledger', async importActual => ({
  ...(await importActual<typeof OperationLedgerModule>()),
  admitOperation: mocks.admitOperation,
  getOperation: mocks.getOperation,
  markReconcilePending: mocks.markReconcilePending,
  recordOperationProgress: mocks.recordOperationProgress,
  settleOperation: mocks.settleOperation,
}));

vi.mock('../../db/pg.js', () => ({ getPgDb: mocks.getPgDb }));

vi.mock('../../session-access.js', () => ({
  requireCurrentSessionAccess: mocks.requireCurrentSessionAccess,
}));

vi.mock('@kilocode/cloud-agent-profile', async importActual => ({
  ...(await importActual<typeof CloudAgentProfile>()),
  mergeProfileConfiguration: mocks.mergeProfileConfiguration,
  mergeExplicitProfileConfiguration: mocks.mergeExplicitProfileConfiguration,
  loadEnvironmentForSession: mocks.loadEnvironmentForSession,
  loadHostedEnvironmentForSession: mocks.loadHostedEnvironmentForSession,
  getBuiltinAgentSettings: mocks.getBuiltinAgentSettings,
  getCloudAgentUserSettings: mocks.getCloudAgentUserSettings,
  getModelContextLimits: mocks.getModelContextLimits,
  getWebSearchPreference: mocks.getWebSearchPreference,
}));

vi.mock('../../session/validate-repository-access.js', () => ({
  assertRepositoryAccessBeforeSessionCreation: mocks.assertRepositoryAccessBeforeSessionCreation,
  assertEnvironmentRepositoriesAccess: mocks.assertEnvironmentRepositoriesAccess,
}));

vi.mock('../../model-validation.js', () => ({
  assertKiloModelAvailable: mocks.assertKiloModelAvailable,
}));

vi.mock('../../session/session-registration.js', async importActual => ({
  ...(await importActual<typeof SessionRegistration>()),
  createSessionWithLedger: mocks.createSessionWithLedger,
}));

vi.mock('../../sandbox-control/diagnostics.js', () => ({
  logControlDiagnostic: mocks.diagnostic,
}));

const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const kiloSessionId = 'ses_12345678901234567890123456';
const validProfile = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };

const validCreate = {
  operationKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  clientProvenance: 'agent-manager',
  repository: { type: 'github', repo: 'Kilo-Org/cloud', branch: 'main' },
  message: { prompt: 'Start the workspace' },
  agent: { mode: 'code', model: 'anthropic/claude-sonnet-4' },
} as const;

describe('hosted workspace mutation inputs', () => {
  it('registers the new mutations on the app router', () => {
    expect(appRouter.createHostedWorkspace).toBeDefined();
    expect(appRouter.createHostedWorkspaceSession).toBeDefined();
    expect(appRouter.deleteHostedWorkspaceSession).toBeDefined();
  });

  it('accepts a new workspace without a profile and forwards no profile', () => {
    const input = CreateHostedWorkspaceInput.parse(validCreate);

    expect(input.profile).toBeUndefined();
    expect(hostedWorkspaceCreateRequest(input).profile).toBeUndefined();
  });

  it('accepts a create without a message and omits the initial turn', () => {
    const { message, ...withoutMessage } = validCreate;
    const input = CreateHostedWorkspaceInput.parse(withoutMessage);

    expect(message).toBeDefined();
    expect(input.message).toBeUndefined();
    expect(hostedWorkspaceCreateRequest(input).initialTurn).toBeUndefined();
  });

  it('accepts and forwards a valid explicit profile unchanged', () => {
    const input = CreateHostedWorkspaceInput.parse({ ...validCreate, profile: validProfile });

    expect(input.profile).toEqual(validProfile);
    expect(hostedWorkspaceCreateRequest(input).profile).toEqual(validProfile);
  });

  it.each([{}, null, '', { id: '' }, { id: 'not-a-uuid' }, { ...validProfile, unknown: true }])(
    'rejects a malformed supplied profile: %j',
    profile => {
      expect(CreateHostedWorkspaceInput.safeParse({ ...validCreate, profile }).success).toBe(false);
    }
  );

  it('accepts a repository without a branch', () => {
    const input = CreateHostedWorkspaceInput.parse({
      ...validCreate,
      repository: { type: 'github', repo: 'Kilo-Org/cloud' },
    });

    expect(hostedWorkspaceCreateRequest(input).repository.branch).toBeUndefined();
  });

  it('rejects a non-agent-manager provenance for new-workspace creation', () => {
    expect(
      CreateHostedWorkspaceInput.safeParse({ ...validCreate, clientProvenance: 'browser' }).success
    ).toBe(false);
  });

  it('requires an operation key for new-workspace creation', () => {
    expect(
      CreateHostedWorkspaceInput.safeParse({ ...validCreate, operationKey: undefined }).success
    ).toBe(false);
  });

  it('forwards a client-proposed Kilo session id into registration', () => {
    const input = CreateHostedWorkspaceInput.parse({ ...validCreate, kiloSessionId });

    expect(hostedWorkspaceCreateRequest(input).options?.kiloSessionId).toBe(kiloSessionId);
  });

  it('accepts a model-specific variant key on both create mutations', () => {
    for (const variant of ['high-2', 'thinking-v2', 'xhigh_1']) {
      const workspace = CreateHostedWorkspaceInput.parse({
        ...validCreate,
        agent: { ...validCreate.agent, variant },
      });
      expect(hostedWorkspaceCreateRequest(workspace).agent.variant).toBe(variant);

      expect(
        CreateHostedWorkspaceSessionInput.parse({
          workspaceId,
          operationKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          clientProvenance: 'agent-manager',
          message: { prompt: 'Second chat' },
          agent: { mode: 'code', model: 'anthropic/claude-sonnet-4', variant },
        }).agent.variant
      ).toBe(variant);
    }
  });

  it('does not accept workspace-wide overrides when adding a sibling', () => {
    const valid = {
      workspaceId,
      operationKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      clientProvenance: 'agent-manager',
      message: { prompt: 'Second chat' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4' },
    };
    expect(CreateHostedWorkspaceSessionInput.safeParse(valid).success).toBe(true);
    expect(
      CreateHostedWorkspaceSessionInput.safeParse({
        ...valid,
        repository: { type: 'github', repo: 'Kilo-Org/other' },
      }).success
    ).toBe(false);
    expect(CreateHostedWorkspaceSessionInput.safeParse({ ...valid, branch: 'other' }).success).toBe(
      false
    );
    expect(
      CreateHostedWorkspaceSessionInput.safeParse({ ...valid, profile: { id: workspaceId } })
        .success
    ).toBe(false);
  });

  it('requires a workspace-scoped cloud session id for deletion', () => {
    expect(
      DeleteHostedWorkspaceSessionInput.safeParse({
        workspaceId,
        sessionId: cloudAgentSessionId,
        operationKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }).success
    ).toBe(true);
    expect(
      DeleteHostedWorkspaceSessionInput.safeParse({
        workspaceId,
        sessionId: kiloSessionId,
        operationKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }).success
    ).toBe(false);
  });

  it('defaults cleanup to complete for deletion responses without the field', () => {
    expect(
      DeleteHostedWorkspaceSessionOutput.parse({
        success: true,
        workspaceId,
        sessionId: cloudAgentSessionId,
      })
    ).toEqual({
      success: true,
      workspaceId,
      sessionId: cloudAgentSessionId,
      cleanup: 'complete',
    });
  });
});

describe('createHostedWorkspace profile preflight', () => {
  const context = {
    userId: 'usr_test',
    authToken: 'test-token',
    request: new Request('https://fixture.invalid/trpc/createHostedWorkspace'),
    env: {},
  } as TRPCContext;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPgDb.mockReturnValue(sequenceDb([{ worktreeId: workspaceId }]));
    mocks.mergeProfileConfiguration.mockResolvedValue({
      resolvedProfileId: validProfile.id,
      setupCommands: ['pnpm install'],
    });
    mocks.mergeExplicitProfileConfiguration.mockResolvedValue({
      resolvedProfileId: validProfile.id,
      setupCommands: ['pnpm install'],
    });
    mocks.loadEnvironmentForSession.mockResolvedValue({ status: 'none' });
    mocks.getBuiltinAgentSettings.mockResolvedValue({});
    mocks.getCloudAgentUserSettings.mockResolvedValue({
      builtinAgents: {},
      modelContextLimits: {},
      webSearchPreference: 'default',
      autoGit: { autoCommit: true, autoBranch: true },
    });
    mocks.getModelContextLimits.mockResolvedValue({});
    mocks.getWebSearchPreference.mockResolvedValue('default');
    mocks.createSessionWithLedger.mockResolvedValue({
      cloudAgentSessionId,
      kiloSessionId,
      messageId: 'msg_123456789abc12345678901234',
    });
  });

  it('creates without resolving an implicit profile or applying setup commands', async () => {
    const input = CreateHostedWorkspaceInput.parse(validCreate);
    const caller = appRouter.createCaller(context);

    expect(profileResolutionPolicyForSessionCreateOrigin('agent-manager')).toEqual({
      defaultProfileResolution: 'explicit-profile-only',
    });
    await expect(caller.createHostedWorkspace(input)).resolves.toMatchObject({
      workspaceId,
      cloudAgentSessionId,
      kiloSessionId,
    });
    expect(mocks.mergeProfileConfiguration).not.toHaveBeenCalled();
    expect(mocks.loadEnvironmentForSession).not.toHaveBeenCalled();
    expect(mocks.createSessionWithLedger).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({
          resolved: expect.objectContaining({ setupCommands: undefined }),
        }),
        options: expect.objectContaining({
          createdOnPlatform: 'agent-manager',
          clientProvenance: 'agent-manager',
        }),
      }),
      expect.anything(),
      expect.objectContaining({ includeInitialMessage: true })
    );
    const request: SessionCreateRequest = mocks.createSessionWithLedger.mock.calls[0][0];
    expect(request.profile?.id).toBeUndefined();
    expect(request.profile?.resolvedProfileId).toBeUndefined();
  });

  it('creates an empty workspace without requiring a message id', async () => {
    mocks.createSessionWithLedger.mockResolvedValue({
      cloudAgentSessionId,
      kiloSessionId,
    });
    const { message, ...withoutMessage } = validCreate;
    const caller = appRouter.createCaller(context);

    expect(message).toBeDefined();
    await expect(
      caller.createHostedWorkspace(CreateHostedWorkspaceInput.parse(withoutMessage))
    ).resolves.toEqual({
      workspaceId,
      cloudAgentSessionId,
      kiloSessionId,
    });
    expect(mocks.createSessionWithLedger).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ includeInitialMessage: false })
    );
  });

  it('resolves an explicit profile for the caller before registration', async () => {
    const input = CreateHostedWorkspaceInput.parse({ ...validCreate, profile: validProfile });
    const caller = appRouter.createCaller(context);

    await caller.createHostedWorkspace(input);

    expect(mocks.mergeExplicitProfileConfiguration).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        profileId: validProfile.id,
        owner: { type: 'user', id: context.userId },
      })
    );
    expect(mocks.mergeProfileConfiguration).not.toHaveBeenCalled();
    expect(mocks.createSessionWithLedger).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({
          id: validProfile.id,
          resolvedProfileId: validProfile.id,
          resolved: expect.objectContaining({ setupCommands: ['pnpm install'] }),
        }),
      }),
      expect.anything(),
      expect.anything()
    );
  });

  it('rejects an explicit profile that is not accessible to the caller before registration', async () => {
    const { mergeExplicitProfileConfiguration } = await vi.importActual<typeof CloudAgentProfile>(
      '@kilocode/cloud-agent-profile'
    );
    mocks.mergeExplicitProfileConfiguration.mockImplementationOnce(
      mergeExplicitProfileConfiguration
    );
    mocks.getPgDb.mockReturnValue(sequenceDb([]));
    const input = CreateHostedWorkspaceInput.parse({ ...validCreate, profile: validProfile });
    const caller = appRouter.createCaller(context);

    await expect(caller.createHostedWorkspace(input)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: `Profile '${validProfile.id}' not found`,
    });
    expect(mocks.mergeExplicitProfileConfiguration).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        profileId: validProfile.id,
        owner: { type: 'user', id: context.userId },
      })
    );
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
    expect(mocks.admitOperation).not.toHaveBeenCalled();
  });
});

describe('createHostedWorkspace saved environment selection', () => {
  const environmentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const environment = {
    layer: { envVars: { FROM_ENV: '1' }, setupCommands: ['pnpm env-setup'] },
    sandboxAllocation: null,
    egressMode: null,
    egressAllowlist: null,
    reference: {
      environmentId,
      owner: { type: 'user' as const, id: 'usr_test' },
      configurationRevision: 4,
      repository: { platform: 'github' as const, repoFullName: 'Kilo-Org/cloud' },
    },
  };
  const context = {
    userId: 'usr_test',
    authToken: 'test-token',
    request: new Request('https://fixture.invalid/trpc/createHostedWorkspace'),
    env: {},
  } as TRPCContext;
  const selected = { id: environmentId, configurationRevision: 4 };
  const withEnvironment = { ...validCreate, environment: selected };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPgDb.mockReturnValue(sequenceDb([{ worktreeId: workspaceId }]));
    mocks.getOperation.mockResolvedValue(null);
    mocks.loadHostedEnvironmentForSession.mockResolvedValue({ status: 'match', environment });
    mocks.mergeProfileConfiguration.mockResolvedValue({
      resolvedProfileId: validProfile.id,
      setupCommands: ['pnpm install'],
    });
    mocks.mergeExplicitProfileConfiguration.mockResolvedValue({
      resolvedProfileId: validProfile.id,
      setupCommands: ['pnpm install'],
    });
    mocks.getBuiltinAgentSettings.mockResolvedValue({});
    mocks.getCloudAgentUserSettings.mockResolvedValue({
      builtinAgents: {},
      modelContextLimits: {},
      webSearchPreference: 'default',
      autoGit: { autoCommit: true, autoBranch: true },
    });
    mocks.getModelContextLimits.mockResolvedValue({});
    mocks.getWebSearchPreference.mockResolvedValue('default');
    mocks.createSessionWithLedger.mockResolvedValue({
      cloudAgentSessionId,
      kiloSessionId,
      messageId: 'msg_123456789abc12345678901234',
    });
  });

  it('forwards the selected environment and keeps profile layering independent', async () => {
    const caller = appRouter.createCaller(context);
    const input = CreateHostedWorkspaceInput.parse({
      ...withEnvironment,
      profile: validProfile,
    });

    expect(hostedWorkspaceCreateRequest(input).requestedEnvironment).toEqual({
      id: environmentId,
      configurationRevision: 4,
    });
    await expect(caller.createHostedWorkspace(input)).resolves.toMatchObject({
      workspaceId,
      cloudAgentSessionId,
      kiloSessionId,
    });
    expect(mocks.loadHostedEnvironmentForSession).toHaveBeenCalledWith(expect.anything(), {
      owner: { type: 'user', id: context.userId },
      repository: { platform: 'github', repoFullName: 'Kilo-Org/cloud' },
      environmentId,
    });
    expect(mocks.mergeExplicitProfileConfiguration).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        profileId: validProfile.id,
        environment: environment.layer,
      })
    );
    expect(mocks.mergeProfileConfiguration).not.toHaveBeenCalled();
    expect(mocks.createSessionWithLedger).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: environment.reference,
        requestedEnvironment: { id: environmentId, configurationRevision: 4 },
        profile: expect.objectContaining({
          id: validProfile.id,
          resolvedProfileId: validProfile.id,
          resolved: expect.objectContaining({ setupCommands: ['pnpm install'] }),
        }),
      }),
      expect.anything(),
      expect.objectContaining({ includeInitialMessage: true })
    );
  });

  it('keeps environment registration promptless when no initial message is sent', async () => {
    mocks.createSessionWithLedger.mockResolvedValue({ cloudAgentSessionId, kiloSessionId });
    const { message: _message, ...withoutMessage } = withEnvironment;
    const input = CreateHostedWorkspaceInput.parse(withoutMessage);

    await appRouter.createCaller(context).createHostedWorkspace(input);

    expect(mocks.createSessionWithLedger).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: environment.reference,
        requestedEnvironment: { id: environmentId, configurationRevision: 4 },
      }),
      expect.anything(),
      expect.objectContaining({ includeInitialMessage: false })
    );
  });

  it('treats omission as explicit no saved environment', async () => {
    const caller = appRouter.createCaller(context);

    await caller.createHostedWorkspace(CreateHostedWorkspaceInput.parse(validCreate));

    expect(mocks.loadHostedEnvironmentForSession).not.toHaveBeenCalled();
    const request: SessionCreateRequest = mocks.createSessionWithLedger.mock.calls[0][0];
    expect(request.requestedEnvironment).toBeUndefined();
    expect(request.environment).toBeUndefined();
  });

  it('resolves an organization environment for the verified organization owner', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    mocks.getPgDb.mockReturnValue(sequenceDb([{ id: 'member' }], [{ worktreeId: workspaceId }]));
    mocks.loadHostedEnvironmentForSession.mockResolvedValue({
      status: 'match',
      environment: {
        ...environment,
        reference: {
          ...environment.reference,
          owner: { type: 'organization' as const, id: organizationId },
        },
      },
    });
    const input = CreateHostedWorkspaceInput.parse({
      ...withEnvironment,
      options: { kilocodeOrganizationId: organizationId },
    });

    await appRouter.createCaller(context).createHostedWorkspace(input);

    expect(mocks.loadHostedEnvironmentForSession).toHaveBeenCalledWith(expect.anything(), {
      owner: { type: 'organization', id: organizationId },
      repository: { platform: 'github', repoFullName: 'Kilo-Org/cloud' },
      environmentId,
    });
  });

  it('rejects a saved environment combined with additional repository IDs before any lookup', async () => {
    const input = CreateHostedWorkspaceInput.parse({
      ...withEnvironment,
      additionalRepositoryIds: [2],
      options: { kilocodeOrganizationId: '11111111-1111-4111-8111-111111111111' },
    });

    await expect(
      appRouter.createCaller(context).createHostedWorkspace(input)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'hosted_workspace_environment_repository_conflict',
    });
    expect(mocks.loadHostedEnvironmentForSession).not.toHaveBeenCalled();
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
  });

  it.each([
    ['draft', 'BAD_REQUEST', 'hosted_workspace_environment_draft'],
    ['foreign', 'FORBIDDEN', 'hosted_workspace_environment_foreign'],
    ['revoked', 'NOT_FOUND', 'hosted_workspace_environment_revoked'],
    ['incompatible', 'BAD_REQUEST', 'hosted_workspace_environment_incompatible'],
  ] as const)('fails closed for a %s environment', async (status, code, message) => {
    mocks.loadHostedEnvironmentForSession.mockResolvedValue({ status });
    const input = CreateHostedWorkspaceInput.parse(withEnvironment);

    await expect(
      appRouter.createCaller(context).createHostedWorkspace(input)
    ).rejects.toMatchObject({ code, message });
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
  });

  it('rejects an environment selection for a generic git repository as unsupported', async () => {
    const input = CreateHostedWorkspaceInput.parse({
      ...withEnvironment,
      repository: { type: 'git', url: 'https://git.example.com/acme/widgets.git' },
    });

    await expect(
      appRouter.createCaller(context).createHostedWorkspace(input)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'hosted_workspace_environment_unsupported',
    });
    expect(mocks.loadHostedEnvironmentForSession).not.toHaveBeenCalled();
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
  });

  it('forwards a stale revision mismatch to ledger admission for the replay-safe decision', async () => {
    mocks.loadHostedEnvironmentForSession.mockResolvedValue({
      status: 'match',
      environment: {
        ...environment,
        reference: { ...environment.reference, configurationRevision: 5 },
      },
    });
    const input = CreateHostedWorkspaceInput.parse(withEnvironment);

    await appRouter.createCaller(context).createHostedWorkspace(input);

    expect(mocks.createSessionWithLedger).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({ configurationRevision: 5 }),
        requestedEnvironment: { id: environmentId, configurationRevision: 4 },
      }),
      expect.anything(),
      expect.anything()
    );
  });

  it('forwards a same-key replay result with the explicit environment selection', async () => {
    mocks.createSessionWithLedger.mockResolvedValue({
      cloudAgentSessionId,
      kiloSessionId,
      messageId: 'msg_123456789abc12345678901234',
      replayed: true,
    });
    const input = CreateHostedWorkspaceInput.parse(withEnvironment);

    await expect(
      appRouter.createCaller(context).createHostedWorkspace(input)
    ).resolves.toMatchObject({ cloudAgentSessionId, kiloSessionId, replayed: true });
    expect(mocks.createSessionWithLedger).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedEnvironment: { id: environmentId, configurationRevision: 4 },
      }),
      expect.anything(),
      expect.anything()
    );
  });

  it('propagates an intent conflict from a changed environment selection', async () => {
    mocks.createSessionWithLedger.mockRejectedValue(
      new TRPCError({ code: 'CONFLICT', message: 'session_create_intent_conflict' })
    );
    const input = CreateHostedWorkspaceInput.parse(withEnvironment);

    await expect(
      appRouter.createCaller(context).createHostedWorkspace(input)
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('hosted workspace organization repositories', () => {
  const organizationId = '11111111-1111-4111-8111-111111111111';
  const integrationId = '22222222-2222-4222-8222-222222222222';
  const scope = { organizationId, integrationId, primaryRepo: 'Kilo-Org/cloud' };
  const primary = { id: 1, fullName: scope.primaryRepo };
  const second = { id: 2, fullName: 'Kilo-Org/second' };
  const third = { id: 3, fullName: 'Kilo-Org/third' };
  const { message: _message, ...emptyCreate } = validCreate;
  const orgCreate = {
    ...emptyCreate,
    repository: { ...emptyCreate.repository, githubIntegrationId: integrationId },
    options: { kilocodeOrganizationId: organizationId },
  };
  const list = vi.fn();
  const resolve = vi.fn();
  const context = {
    userId: 'usr_test',
    authToken: 'test-token',
    request: new Request('https://fixture.invalid/trpc'),
    env: {
      GIT_TOKEN_SERVICE: {
        listHostedWorkspaceGitHubRepositories: list,
        resolveHostedWorkspaceGitHubRepositories: resolve,
      },
    },
  } as unknown as TRPCContext;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPgDb.mockReturnValue(sequenceDb([{ id: 'member' }], [{ worktreeId: workspaceId }]));
    mocks.createSessionWithLedger.mockResolvedValue({ cloudAgentSessionId, kiloSessionId });
    mocks.getBuiltinAgentSettings.mockResolvedValue({});
    mocks.getCloudAgentUserSettings.mockResolvedValue({
      builtinAgents: {},
      modelContextLimits: {},
      webSearchPreference: 'default',
      autoGit: { autoCommit: true, autoBranch: true },
    });
    mocks.getModelContextLimits.mockResolvedValue({});
    mocks.getWebSearchPreference.mockResolvedValue('default');
    resolve.mockResolvedValue({ success: true, primary, additional: [third, second] });
  });

  it('returns a passive page of safe repository fields and capability version', async () => {
    list.mockResolvedValue({
      success: true,
      repositories: [{ ...second, private: true, ignoredUpstreamField: 'not public' }],
      nextPage: 3,
    });
    await expect(
      appRouter.createCaller(context).listHostedWorkspaceRepositories({ ...scope, page: 2 })
    ).resolves.toEqual({
      hostedAdditionalRepositoriesVersion: 1,
      repositories: [{ ...second, private: true }],
      nextPage: 3,
    });
    expect(list).toHaveBeenCalledExactlyOnceWith({ ...scope, page: 2, userId: context.userId });
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
  });

  it('does not query the installation when organization membership was revoked', async () => {
    mocks.getPgDb.mockReturnValue(sequenceDb([]));
    await expect(
      appRouter.createCaller(context).listHostedWorkspaceRepositories(scope)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(list).not.toHaveBeenCalled();
    await expect(
      appRouter
        .createCaller(context)
        .createHostedWorkspace({ ...orgCreate, additionalRepositoryIds: [2] })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(resolve).not.toHaveBeenCalled();
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
  });

  it('passes the authorized sorted manifest to promptless registration with unchanged billing', async () => {
    await expect(
      appRouter
        .createCaller(context)
        .createHostedWorkspace({ ...orgCreate, additionalRepositoryIds: [3, 2] })
    ).resolves.toEqual({ workspaceId, cloudAgentSessionId, kiloSessionId });
    expect(resolve).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      userId: context.userId,
      additionalRepositoryIds: [2, 3],
    });
    expect(mocks.createSessionWithLedger).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        hostedGitHubRepositories: { integrationId, primary, additional: [second, third] },
        repository: expect.objectContaining({ branch: 'main' }),
      }),
      expect.anything(),
      expect.objectContaining({ billingOrigin: 'agent-manager', includeInitialMessage: false })
    );
    expect(mocks.loadEnvironmentForSession).not.toHaveBeenCalled();
  });

  it('keeps an empty selection on the original organization path', async () => {
    await expect(
      appRouter
        .createCaller(context)
        .createHostedWorkspace({ ...orgCreate, additionalRepositoryIds: [] })
    ).resolves.toEqual({ workspaceId, cloudAgentSessionId, kiloSessionId });
    expect(resolve).not.toHaveBeenCalled();
    expect(mocks.createSessionWithLedger.mock.calls[0]?.[0]).not.toHaveProperty(
      'hostedGitHubRepositories'
    );
  });

  it.each([{ ids: [0] }, { ids: [1.5] }, { ids: [2, 2] }, { ids: [2, 3, 4, 5, 6, 7] }])(
    'rejects invalid, duplicate or unbounded IDs before repository lookup ($ids)',
    async ({ ids }) => {
      await expect(
        appRouter
          .createCaller(context)
          .createHostedWorkspace({ ...orgCreate, additionalRepositoryIds: ids })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(resolve).not.toHaveBeenCalled();
      expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
    }
  );

  it('does not try to resolve a personal or unpinned selection', async () => {
    await expect(
      appRouter.createCaller(context).createHostedWorkspace({
        ...emptyCreate,
        additionalRepositoryIds: [2],
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'hosted_workspace_repository_scope_required',
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
  });

  it.each([
    ['access_denied', 'FORBIDDEN', 'hosted_workspace_repository_access_denied'],
    ['repository_unavailable', 'NOT_FOUND', 'hosted_workspace_repository_unavailable'],
    [
      'temporarily_unavailable',
      'SERVICE_UNAVAILABLE',
      'hosted_workspace_repository_catalog_unavailable',
    ],
  ])('rejects %s without partial registration', async (reason, code, message) => {
    resolve.mockResolvedValue({ success: false, reason });
    await expect(
      appRouter.createCaller(context).createHostedWorkspace({
        ...orgCreate,
        additionalRepositoryIds: [2],
      })
    ).rejects.toMatchObject({ code, message });
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
  });

  it('fails closed when the deployed broker cannot resolve the selection', async () => {
    resolve.mockRejectedValue(new Error('internal broker detail'));
    await expect(
      appRouter.createCaller(context).createHostedWorkspace({
        ...orgCreate,
        additionalRepositoryIds: [2],
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'hosted_workspace_repository_catalog_unavailable',
    });
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
  });

  it('rejects selecting the primary repository by its stable ID', async () => {
    resolve.mockResolvedValue({ success: true, primary, additional: [primary] });
    await expect(
      appRouter.createCaller(context).createHostedWorkspace({
        ...orgCreate,
        additionalRepositoryIds: [primary.id],
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'hosted_workspace_repository_duplicate',
    });
    expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
  });

  it.each(['Kilo-Org/CLOUD', 'Kilo-Org/.git'])(
    'rejects an unsafe or colliding checkout directory (%s)',
    async fullName => {
      resolve.mockResolvedValue({ success: true, primary, additional: [{ id: 2, fullName }] });
      await expect(
        appRouter.createCaller(context).createHostedWorkspace({
          ...orgCreate,
          additionalRepositoryIds: [2],
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'hosted_workspace_repository_path_conflict',
      });
      expect(mocks.createSessionWithLedger).not.toHaveBeenCalled();
    }
  );
});

const RECONCILE_READY_ROW = {
  id: 'ledger-row-1',
  kilo_user_id: 'usr_test',
  domain: 'session',
  operation_key: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  intent: 'delete_workspace_session',
  organization_id: null,
  resource_key: workspaceId,
  taxonomy: 'safe-retry',
  status: 'reconcile_pending',
  outcome_code: null,
  canonical_result: { cloudAgentSessionId, kiloSessionId, workspaceId },
  provider_ref: null,
  created_at: '2026-10-27T10:00:00.000Z',
  updated_at: '2026-10-27T10:00:00.000Z',
  lease_expires_at: '2026-10-27T10:00:00.000Z',
  expires_at: '2026-10-28T10:00:00.000Z',
};

function reconcileRetryContext(deleteHostedWorkspaceSession: Mock, deleteSession: Mock) {
  return {
    userId: 'usr_test',
    authToken: 'test-token',
    request: { headers: new Headers() } as unknown as Request,
    env: {
      SESSION_INGEST: { deleteHostedWorkspaceSession },
      SANDBOX_SESSION: { idFromName: (name: string) => name, get: () => ({ deleteSession }) },
    },
  } as unknown as TRPCContext;
}

describe('deleteHostedWorkspaceSession retry after the ownership row is gone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const results = [[{ organizationId: null, deletionStartedAt: null }], []];
    mocks.getPgDb.mockReturnValue({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({ limit: vi.fn(async () => results.shift() ?? []) })),
        })),
      })),
    } as unknown as WorkerDb);
  });

  it('claims the reconcile lease and settles instead of reporting a permanent conflict', async () => {
    mocks.getOperation.mockResolvedValue(RECONCILE_READY_ROW);
    mocks.admitOperation.mockResolvedValue({
      admission: 'duplicate_reconcile_pending',
      row: RECONCILE_READY_ROW,
    });
    mocks.settleOperation.mockResolvedValue({ settled: true, row: RECONCILE_READY_ROW });
    const deleteHostedWorkspaceSession = vi.fn().mockResolvedValue({ deleted: true });
    const deleteSession = vi.fn().mockResolvedValue({ success: true });

    const caller = appRouter.createCaller(
      reconcileRetryContext(deleteHostedWorkspaceSession, deleteSession)
    );
    const result = await caller.deleteHostedWorkspaceSession({
      workspaceId: workspaceId as `worktree_${string}`,
      sessionId: cloudAgentSessionId as `workspace_${string}`,
      operationKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });

    expect(result).toEqual({
      success: true,
      workspaceId,
      sessionId: cloudAgentSessionId,
      cleanup: 'complete',
    });
    expect(mocks.admitOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operationKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
    );
    expect(deleteHostedWorkspaceSession).toHaveBeenCalledWith({
      kiloUserId: 'usr_test',
      workspaceId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
    });
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(mocks.settleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rowId: 'ledger-row-1', status: 'completed' })
    );
    expect(mocks.markReconcilePending).not.toHaveBeenCalled();
  });

  it('returns pending and keeps the reconcile ledger claimable when teardown still fails', async () => {
    mocks.getOperation.mockResolvedValue(RECONCILE_READY_ROW);
    mocks.admitOperation.mockResolvedValue({
      admission: 'duplicate_reconcile_pending',
      row: RECONCILE_READY_ROW,
    });
    mocks.markReconcilePending.mockResolvedValue({ settled: false });
    const deleteHostedWorkspaceSession = vi.fn().mockResolvedValue({ deleted: true });
    const deleteSession = vi.fn().mockRejectedValue(new Error('session DO unavailable'));

    const caller = appRouter.createCaller(
      reconcileRetryContext(deleteHostedWorkspaceSession, deleteSession)
    );
    await expect(
      caller.deleteHostedWorkspaceSession({
        workspaceId: workspaceId as `worktree_${string}`,
        sessionId: cloudAgentSessionId as `workspace_${string}`,
        operationKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      })
    ).resolves.toEqual({
      success: true,
      workspaceId,
      sessionId: cloudAgentSessionId,
      cleanup: 'pending',
    });
    expect(mocks.markReconcilePending).toHaveBeenCalledWith(expect.anything(), {
      rowId: 'ledger-row-1',
    });
    expect(mocks.settleOperation).not.toHaveBeenCalled();
  });
});

const LIVE_SESSION_ROW = {
  sessionId: kiloSessionId,
  cloudAgentSessionId,
  organizationId: null,
  worktreeId: workspaceId,
  parentSessionId: null,
};

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DELETE_KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const LIVE_LEDGER_ROW = {
  id: 'ledger-live',
  kilo_user_id: 'usr_test',
  domain: 'session',
  operation_key: DELETE_KEY,
  intent: 'delete_workspace_session',
  organization_id: null,
  resource_key: workspaceId,
  taxonomy: 'safe-retry',
  status: 'admitted',
  outcome_code: null,
  canonical_result: null,
  provider_ref: null,
  created_at: '2026-10-27T10:00:00.000Z',
  updated_at: '2026-10-27T10:00:00.000Z',
  lease_expires_at: '2026-10-27T10:00:00.000Z',
  expires_at: '2026-10-28T10:00:00.000Z',
};

/** One DB double whose `limit()` calls resolve the supplied result rows in order. */
function sequenceDb(...results: unknown[][]): WorkerDb {
  const limit = vi.fn(async () => results.shift() ?? []);
  const where = vi.fn(() => ({
    limit,
    for: vi.fn(() => ({ limit })),
  }));
  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where,
        innerJoin: vi.fn(() => ({ where })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({ returning: vi.fn(async () => [{ id: 'claim' }]) })),
      })),
    })),
    transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(db)),
    execute: vi.fn(async () => ({ rows: results.shift() ?? [] })),
  };
  return db as unknown as WorkerDb;
}

function liveDeleteContext(
  ingest: Mock,
  deleteSession: Mock,
  scoped?: {
    preparePersonalSessionDeletion: Mock;
    deletePersonalSessionIfCurrent: Mock;
  }
): TRPCContext {
  return {
    userId: 'usr_test',
    authToken: 'test-token',
    ...(scoped === undefined
      ? {}
      : { utsHostedWorkspaceDeleteUserId: 'usr_test', authToken: undefined }),
    request: { headers: new Headers() } as unknown as Request,
    env: {
      SESSION_INGEST: { deleteHostedWorkspaceSession: ingest },
      SANDBOX_SESSION: {
        idFromName: (name: string) => name,
        get: () => ({ deleteSession, ...scoped }),
      },
    },
  } as unknown as TRPCContext;
}

const liveDeleteInput = {
  workspaceId: workspaceId as `worktree_${string}`,
  sessionId: cloudAgentSessionId as `workspace_${string}`,
  operationKey: DELETE_KEY,
};

describe('deleteHostedWorkspaceSession partial-failure recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getOperation.mockResolvedValue(null);
    mocks.requireCurrentSessionAccess.mockResolvedValue({
      kiloSessionId,
      organizationId: null,
    });
    mocks.markReconcilePending.mockResolvedValue({ settled: false });
    mocks.recordOperationProgress.mockResolvedValue({ recorded: true });
    mocks.admitOperation.mockResolvedValue({
      admission: 'admitted',
      row: LIVE_LEDGER_ROW,
    });
  });

  it.each([null, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'])(
    'refuses signed legacy deletion of a same-owner workspace in tenant %s before reading its deletion ledger',
    async organizationId => {
      mocks.getPgDb.mockReturnValue(sequenceDb([{ organizationId, deletionStartedAt: null }]));
      const ingest = vi.fn();
      const deleteSession = vi.fn();
      const caller = appRouter.createCaller({
        ...liveDeleteContext(ingest, deleteSession),
        legacyTokenOrganizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      });

      await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(mocks.getOperation).not.toHaveBeenCalled();
      expect(mocks.admitOperation).not.toHaveBeenCalled();
      expect(ingest).not.toHaveBeenCalled();
      expect(deleteSession).not.toHaveBeenCalled();
    }
  );

  it('replays the recorded generation without the workspace or ownership row', async () => {
    const generation = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const stored = {
      ...RECONCILE_READY_ROW,
      canonical_result: { cloudAgentSessionId, kiloSessionId, generation },
    };
    mocks.getOperation.mockResolvedValue(stored);
    mocks.getPgDb.mockReturnValue(sequenceDb([stored]));
    mocks.settleOperation.mockResolvedValue({ settled: true, row: stored });
    const ingest = vi.fn().mockResolvedValue({ deleted: false });
    const legacy = vi.fn();
    const scoped = {
      preparePersonalSessionDeletion: vi.fn(),
      deletePersonalSessionIfCurrent: vi.fn().mockResolvedValue(true),
    };
    const caller = appRouter.createCaller(liveDeleteContext(ingest, legacy, scoped));
    await expect(
      caller.deleteHostedWorkspaceSession({ ...liveDeleteInput, kiloSessionId })
    ).resolves.toMatchObject({ cleanup: 'complete' });
    expect(ingest).toHaveBeenCalledWith({
      kiloUserId: 'usr_test',
      workspaceId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
      requirePersonalSubtree: true,
    });
    expect(scoped.deletePersonalSessionIfCurrent).toHaveBeenCalledWith({
      generation,
      ownerId: 'usr_test',
      kiloSessionId,
      cloudAgentSessionId,
      workspaceId,
    });
    expect(scoped.preparePersonalSessionDeletion).not.toHaveBeenCalled();
    expect(mocks.admitOperation).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('refuses to tear down a different incarnation found when locking the recorded row', async () => {
    const stored = {
      ...RECONCILE_READY_ROW,
      canonical_result: { cloudAgentSessionId, kiloSessionId, generation: null },
    };
    mocks.getOperation.mockResolvedValue(stored);
    mocks.getPgDb.mockReturnValue(
      sequenceDb([
        {
          ...stored,
          canonical_result: {
            ...stored.canonical_result,
            generation: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          },
        },
      ])
    );
    const ingest = vi.fn();
    const scoped = {
      preparePersonalSessionDeletion: vi.fn(),
      deletePersonalSessionIfCurrent: vi.fn(),
    };
    const caller = appRouter.createCaller(liveDeleteContext(ingest, vi.fn(), scoped));
    await expect(
      caller.deleteHostedWorkspaceSession({ ...liveDeleteInput, kiloSessionId })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mocks.admitOperation).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
    expect(scoped.deletePersonalSessionIfCurrent).not.toHaveBeenCalled();
  });

  it('refuses a scoped organization workspace before writing a journal or contacting a runtime', async () => {
    mocks.getPgDb.mockReturnValue(
      sequenceDb([{ organizationId: ORG_ID, deletionStartedAt: null }])
    );
    const ingest = vi.fn();
    const scoped = {
      preparePersonalSessionDeletion: vi.fn(),
      deletePersonalSessionIfCurrent: vi.fn(),
    };
    const caller = appRouter.createCaller(liveDeleteContext(ingest, vi.fn(), scoped));
    await expect(
      caller.deleteHostedWorkspaceSession({ ...liveDeleteInput, kiloSessionId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.admitOperation).not.toHaveBeenCalled();
    expect(scoped.preparePersonalSessionDeletion).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
  });

  it.each([
    ['session_delete_retry', 'CONFLICT'],
    ['workspace_requires_root_session', 'CONFLICT'],
  ])(
    'can retry the hosted intent after %s and fence the absent runtime',
    async (initialError, expectedCode) => {
      const workspace = [{ organizationId: null, deletionStartedAt: null }];
      mocks.getPgDb.mockReturnValue(sequenceDb(workspace, [LIVE_SESSION_ROW]));
      const receipt = {
        generation: null,
        ownerId: 'usr_test',
        cloudAgentSessionId,
        kiloSessionId,
        workspaceId,
      };
      const scoped = {
        preparePersonalSessionDeletion: vi.fn().mockResolvedValue({ kind: 'absent', receipt }),
        deletePersonalSessionIfCurrent: vi.fn().mockResolvedValue(true),
      };
      const ingest = vi
        .fn()
        .mockRejectedValueOnce(new Error(initialError))
        .mockResolvedValue({ deleted: true });
      const caller = appRouter.createCaller(liveDeleteContext(ingest, vi.fn(), scoped));
      const input = { ...liveDeleteInput, kiloSessionId };
      await expect(caller.deleteHostedWorkspaceSession(input)).rejects.toMatchObject({
        code: expectedCode,
      });
      expect(mocks.markReconcilePending).toHaveBeenCalledOnce();
      expect(scoped.deletePersonalSessionIfCurrent).not.toHaveBeenCalled();
      expect(mocks.settleOperation).not.toHaveBeenCalled();

      const row = {
        ...LIVE_LEDGER_ROW,
        canonical_result: { cloudAgentSessionId, kiloSessionId, generation: null },
      };
      mocks.getOperation.mockResolvedValue(row);
      mocks.getPgDb.mockReturnValue(sequenceDb([row]));
      mocks.settleOperation.mockResolvedValue({ settled: true, row });
      await expect(caller.deleteHostedWorkspaceSession(input)).resolves.toMatchObject({
        cleanup: 'complete',
      });
      expect(scoped.deletePersonalSessionIfCurrent).toHaveBeenCalledExactlyOnceWith(receipt);
    }
  );

  it('keeps an ingest failure retryable and marks the ledger for reconciliation', async () => {
    mocks.getPgDb.mockReturnValue(
      sequenceDb([{ organizationId: null, deletionStartedAt: null }], [LIVE_SESSION_ROW])
    );
    const ingest = vi.fn().mockRejectedValue(new Error('session ingest unavailable'));
    const deleteSession = vi.fn();
    const caller = appRouter.createCaller(liveDeleteContext(ingest, deleteSession));

    await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'session_deletion_unavailable',
    });
    expect(mocks.markReconcilePending).toHaveBeenCalledWith(expect.anything(), {
      rowId: 'ledger-live',
    });
    expect(deleteSession).not.toHaveBeenCalled();
    expect(mocks.settleOperation).not.toHaveBeenCalled();
  });

  it('runs runtime teardown when the committed hosted tombstone is still pending', async () => {
    mocks.getPgDb.mockReturnValue(
      sequenceDb([{ organizationId: null, deletionStartedAt: null }], [LIVE_SESSION_ROW])
    );
    const ingest = vi.fn().mockResolvedValue({
      success: true,
      sessionId: cloudAgentSessionId,
      deletedSessionIds: [],
      hostedCleanupPending: true,
    });
    const deleteSession = vi.fn().mockResolvedValue({ success: true });
    const caller = appRouter.createCaller(liveDeleteContext(ingest, deleteSession));

    await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).resolves.toEqual({
      success: true,
      workspaceId,
      sessionId: cloudAgentSessionId,
      cleanup: 'pending',
    });
    expect(deleteSession).toHaveBeenCalledOnce();
    expect(mocks.markReconcilePending).not.toHaveBeenCalled();
    // Runtime teardown succeeded, so the Cloud Agent operation still settles; only Session
    // Ingest's hosted tombstone remains pending.
    expect(mocks.settleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rowId: 'ledger-live', status: 'completed' })
    );
  });

  it('does not reach runtime teardown when the ingest delete rolled back', async () => {
    mocks.getPgDb.mockReturnValue(
      sequenceDb([{ organizationId: null, deletionStartedAt: null }], [LIVE_SESSION_ROW])
    );
    const ingest = vi.fn().mockRejectedValue(new Error('session_delete_retry'));
    const deleteSession = vi.fn();
    const caller = appRouter.createCaller(liveDeleteContext(ingest, deleteSession));

    await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'session_delete_retry',
    });
    expect(deleteSession).not.toHaveBeenCalled();
    expect(mocks.markReconcilePending).toHaveBeenCalledWith(expect.anything(), {
      rowId: 'ledger-live',
    });
    expect(mocks.settleOperation).not.toHaveBeenCalled();
  });

  it('reports logical deletion success with pending cleanup after the ingest row is gone', async () => {
    mocks.getPgDb.mockReturnValue(
      sequenceDb([{ organizationId: null, deletionStartedAt: null }], [LIVE_SESSION_ROW])
    );
    const ingest = vi.fn().mockResolvedValue({ deleted: true });
    const deleteSession = vi
      .fn()
      .mockRejectedValue(new Error('session DO unavailable token=do-not-log'));
    const caller = appRouter.createCaller(liveDeleteContext(ingest, deleteSession));

    await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).resolves.toEqual({
      success: true,
      workspaceId,
      sessionId: cloudAgentSessionId,
      cleanup: 'pending',
    });
    expect(ingest).toHaveBeenCalledWith({
      kiloUserId: 'usr_test',
      workspaceId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
    });
    expect(mocks.markReconcilePending).toHaveBeenCalledWith(expect.anything(), {
      rowId: 'ledger-live',
    });
    expect(mocks.settleOperation).not.toHaveBeenCalled();
    const diagnostic = mocks.diagnostic.mock.calls.find(
      ([event, fields]) =>
        event === 'hosted_session_deletion' && fields.phase === 'teardown_pending'
    );
    expect(diagnostic?.[1]).toMatchObject({ errorClass: 'Error' });
    expect(JSON.stringify(diagnostic?.[1])).not.toContain('do-not-log');
  });

  it('settles a fully completed live deletion with complete cleanup', async () => {
    mocks.getPgDb.mockReturnValue(
      sequenceDb([{ organizationId: null, deletionStartedAt: null }], [LIVE_SESSION_ROW])
    );
    mocks.settleOperation.mockResolvedValue({ settled: true, row: LIVE_LEDGER_ROW });
    const ingest = vi.fn().mockResolvedValue({ deleted: true });
    const deleteSession = vi.fn().mockResolvedValue({ success: true });
    const caller = appRouter.createCaller(liveDeleteContext(ingest, deleteSession));

    await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).resolves.toEqual({
      success: true,
      workspaceId,
      sessionId: cloudAgentSessionId,
      cleanup: 'complete',
    });
    expect(mocks.recordOperationProgress).toHaveBeenCalledWith(expect.anything(), 'ledger-live', {
      cloudAgentSessionId,
      kiloSessionId,
    });
    expect(mocks.markReconcilePending).not.toHaveBeenCalled();
    expect(mocks.settleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rowId: 'ledger-live', status: 'completed' })
    );
  });

  it('does not turn a forbidden teardown failure into pending cleanup', async () => {
    mocks.getPgDb.mockReturnValue(
      sequenceDb([{ organizationId: null, deletionStartedAt: null }], [LIVE_SESSION_ROW])
    );
    const ingest = vi.fn().mockResolvedValue({ deleted: true });
    const deleteSession = vi
      .fn()
      .mockRejectedValue(new Error('worktree_access_denied token=do-not-log'));
    const caller = appRouter.createCaller(liveDeleteContext(ingest, deleteSession));

    await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Session access denied',
    });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(mocks.markReconcilePending).toHaveBeenCalledWith(expect.anything(), {
      rowId: 'ledger-live',
    });
    expect(mocks.settleOperation).not.toHaveBeenCalled();
    const diagnostic = mocks.diagnostic.mock.calls.find(
      ([event, fields]) => event === 'hosted_session_deletion' && fields.phase === 'teardown_failed'
    );
    expect(diagnostic?.[1]).toMatchObject({
      errorClass: 'Error',
      errorCode: 'worktree_access_denied',
    });
    expect(JSON.stringify(diagnostic?.[1])).not.toContain('do-not-log');
  });

  it('rejects a root delete once the caller left the owning organization', async () => {
    mocks.getPgDb.mockReturnValue(
      sequenceDb([{ organizationId: ORG_ID, deletionStartedAt: null }], [])
    );
    const caller = appRouter.createCaller(liveDeleteContext(vi.fn(), vi.fn()));

    await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You do not have access to this organization',
    });
    expect(mocks.admitOperation).not.toHaveBeenCalled();
  });

  it('refuses an admission stored in another organization scope without any effect', async () => {
    mocks.getPgDb.mockReturnValue(
      sequenceDb([{ organizationId: null, deletionStartedAt: null }], [LIVE_SESSION_ROW])
    );
    mocks.admitOperation.mockResolvedValue({ admission: 'organization_mismatch' });
    const ingest = vi.fn();
    const deleteSession = vi.fn();
    const caller = appRouter.createCaller(liveDeleteContext(ingest, deleteSession));

    await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'operation_key_reuse_mismatch',
    });

    expect(ingest).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
    expect(mocks.recordOperationProgress).not.toHaveBeenCalled();
    expect(mocks.settleOperation).not.toHaveBeenCalled();
  });

  describe('when the Cloud session now hosts a replacement Kilo session', () => {
    const replacement = { ...LIVE_SESSION_ROW, sessionId: 'ses_99999999999999999999999999' };
    const generationless = {
      ...LIVE_LEDGER_ROW,
      status: 'reconcile_pending',
      canonical_result: { cloudAgentSessionId, kiloSessionId },
    };

    it('refuses the generationless journal replay before any teardown', async () => {
      mocks.getPgDb.mockReturnValue(
        sequenceDb([{ organizationId: null, deletionStartedAt: null }], [replacement])
      );
      mocks.admitOperation.mockResolvedValue({
        admission: 'duplicate_reconcile_pending',
        row: generationless,
      });
      const ingest = vi.fn();
      const deleteSession = vi.fn();
      const caller = appRouter.createCaller(liveDeleteContext(ingest, deleteSession));

      await expect(caller.deleteHostedWorkspaceSession(liveDeleteInput)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'workspace_identity_conflict',
      });
      expect(ingest).not.toHaveBeenCalled();
      expect(deleteSession).not.toHaveBeenCalled();
      expect(mocks.settleOperation).not.toHaveBeenCalled();
    });

    it('refuses to resume the recorded Kilo session the caller names', async () => {
      mocks.getPgDb.mockReturnValue(
        sequenceDb([{ organizationId: null, deletionStartedAt: null }], [replacement])
      );
      mocks.getOperation.mockResolvedValue(generationless);
      const ingest = vi.fn();
      const deleteSession = vi.fn();
      const caller = appRouter.createCaller(liveDeleteContext(ingest, deleteSession));

      await expect(
        caller.deleteHostedWorkspaceSession({ ...liveDeleteInput, kiloSessionId })
      ).rejects.toMatchObject({ code: 'CONFLICT', message: 'workspace_identity_conflict' });
      expect(mocks.admitOperation).not.toHaveBeenCalled();
      expect(ingest).not.toHaveBeenCalled();
      expect(deleteSession).not.toHaveBeenCalled();
    });
  });
});

describe('createHostedWorkspaceSession organization authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects a sibling create once the caller left the owning organization', async () => {
    mocks.getPgDb.mockReturnValue(sequenceDb([]));
    const caller = appRouter.createCaller({
      userId: 'usr_test',
      authToken: 'test-token',
      request: { headers: new Headers() } as unknown as Request,
      env: {},
    } as unknown as TRPCContext);

    await expect(
      caller.createHostedWorkspaceSession({
        workspaceId: workspaceId as `worktree_${string}`,
        operationKey: DELETE_KEY,
        clientProvenance: 'agent-manager',
        message: { prompt: 'Second chat' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4' },
        kilocodeOrganizationId: ORG_ID,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You do not have access to this organization',
    });
    expect(mocks.admitOperation).not.toHaveBeenCalled();
  });
});
