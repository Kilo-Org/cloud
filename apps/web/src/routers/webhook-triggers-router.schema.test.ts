import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import type { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import {
  external_side_effect_outbox,
  organization_audit_logs,
  type User,
} from '@kilocode/db/schema';
import { webhookTriggerErasureOutboxId } from '@kilocode/db/external-side-effect-outbox';
import type { CloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import type * as OrganizationsUtilsModule from '@kilocode/web-shared/routers/organizations/utils';
import type { adminWebhookTriggersRouter as AdminWebhookTriggersRouter } from './admin-webhook-triggers-router';
import type { getWebhookRequestLogs } from '@/lib/webhook-request-logs';
import { webhookTriggerModeSchema } from '@/lib/webhook-trigger-validation';
import type { generateCloudAgentWorkflowToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { verifyKiloTokenForResource } from '@kilocode/worker-utils/kilo-token-policy';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import jwt from 'jsonwebtoken';
import type {
  createWorkerTrigger as createWorkerTriggerType,
  getWorkerTrigger as getWorkerTriggerType,
  getOrgWorkerTriggerExecutionUserIds as getOrgWorkerTriggerExecutionUserIdsType,
  updateWorkerTrigger as updateWorkerTriggerType,
  deleteWorkerTrigger as deleteWorkerTriggerType,
  invokeWorkerScheduledTrigger as invokeWorkerScheduledTriggerType,
  listWorkerRequests as listWorkerRequestsType,
  listWorkerRequestSummaries as listWorkerRequestSummariesType,
  getWorkerRequestDetails as getWorkerRequestDetailsType,
  TriggerConfigResponse,
} from '@/lib/webhook-agent/webhook-agent-client';
import type { invalidateCloudAgentSessionIdCache as InvalidateCloudAgentSessionIdCacheType } from '@/lib/webhook-session-resolution';
import type {
  WebhookTriggerCreateInput as WebhookTriggerCreateInputType,
  WebhookTriggerUpdateInput as WebhookTriggerUpdateInputType,
  webhookTriggersRouter as webhookTriggersRouterType,
} from './webhook-triggers-router';
import {
  CLOUDFLARE_SANDBOX_SMALL_NATIVE_ALLOCATION,
  getSandboxAllocationRequest,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import { encodeWebhookTriggerCursor } from '@kilocode/app-shared/utils';
import { sha256Hex } from '@kilocode/worker-utils/sha256';

const mockEnsureOrganizationAccess =
  jest.fn<typeof OrganizationsUtilsModule.ensureOrganizationAccess>();
const mockGetWebhookRequestLogs = jest.fn<typeof getWebhookRequestLogs>();
jest.mock('@/lib/webhook-request-logs', () => ({
  getWebhookRequestLogs: mockGetWebhookRequestLogs,
}));
const mockGetSandboxSelectionOptions =
  jest.fn<CloudAgentNextClient['getSandboxSelectionOptions']>();

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: () => ({
    getSandboxSelectionOptions: mockGetSandboxSelectionOptions,
  }),
}));

const mockScopedOrganizationQuery =
  jest.fn<
    (
      ctx: object,
      target: object,
      unavailable: () => TRPCError
    ) => Promise<(procedure: string, input: object) => Promise<unknown>>
  >();
jest.mock('@/lib/cloud-agent-next/scoped-browser-read', () => ({
  createScopedOrganizationQuery: mockScopedOrganizationQuery,
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateCloudAgentWorkflowToken: jest.fn(async () => 'test-cloud-agent-token'),
  TOKEN_EXPIRY: { oneHour: 3600 },
}));
jest.mock('@/lib/auth/cloud-agent-workflow-user', () => ({
  prepareCloudAgentWorkflowUser: (user: User) => Promise.resolve(user),
}));

const mockCreateWorkerTrigger = jest.fn<typeof createWorkerTriggerType>();
const mockGetWorkerTrigger = jest.fn<typeof getWorkerTriggerType>();
const mockGetOrgWorkerTriggerExecutionUserIds =
  jest.fn<typeof getOrgWorkerTriggerExecutionUserIdsType>();
const mockUpdateWorkerTrigger = jest.fn<typeof updateWorkerTriggerType>();
const mockDeleteWorkerTrigger = jest.fn<typeof deleteWorkerTriggerType>();
const mockInvokeWorkerScheduledTrigger = jest.fn<typeof invokeWorkerScheduledTriggerType>();
const mockListWorkerRequests = jest.fn<typeof listWorkerRequestsType>();
const mockListWorkerRequestSummaries = jest.fn<typeof listWorkerRequestSummariesType>();
const mockGetWorkerRequestDetails = jest.fn<typeof getWorkerRequestDetailsType>();
const mockIsWebhookAgentConfigured = jest.fn(() => true);
const mockDbInsert = jest.fn();
const mockDbInsertValues = jest.fn();
const mockDbInsertOnConflictDoUpdate = jest.fn();
const mockDbUpdate = jest.fn();
const mockDbUpdateSet = jest.fn();
const mockDbDelete = jest.fn();
const mockSelectKilocodeUser = jest.fn<() => Promise<Array<Record<string, unknown>>>>();
const mockSelectOutboxMarker = jest.fn<() => Promise<Array<Record<string, unknown>>>>();
const mockFindAdmin = jest.fn<() => Promise<Partial<User> | undefined>>();
const mockSelectWhere = jest.fn<(condition?: SQL) => Promise<Array<Record<string, unknown>>>>();
const mockSelectLimit = jest.fn<(limit?: number) => void>();
const mockSelectOrderBy = jest.fn<(...order: unknown[]) => void>();
const mockSelectV1Sessions = jest.fn<() => Promise<Array<Record<string, unknown>>>>(() =>
  Promise.resolve([])
);
const mockSelectV2Sessions = jest.fn<() => Promise<Array<Record<string, unknown>>>>(() =>
  Promise.resolve([])
);
const mockSelectChat = jest.fn<() => Promise<Array<Record<string, unknown>>>>();
const mockSelectManifest = jest.fn<() => Promise<Array<Record<string, unknown>>>>(() =>
  Promise.resolve([])
);

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const {
    cliSessions,
    cli_sessions_v2,
    cloud_agent_environment_vars,
    cloud_agent_worktrees,
    kilocode_users,
    external_side_effect_outbox,
  } = jest.requireActual('@kilocode/db/schema') as {
    cliSessions: unknown;
    cli_sessions_v2: unknown;
    cloud_agent_environment_vars: unknown;
    cloud_agent_worktrees: unknown;
    kilocode_users: unknown;
    external_side_effect_outbox: unknown;
  };
  const dbMock = {
    query: { kilocode_users: { findFirst: mockFindAdmin } },
    select: () => ({
      from: (table: unknown) => ({
        leftJoin: () => ({ where: () => ({ limit: mockSelectChat }) }),
        where: (condition?: SQL) => {
          let result: Promise<Array<Record<string, unknown>>>;
          if (table === cliSessions) result = mockSelectV1Sessions();
          else if (table === cli_sessions_v2) result = mockSelectV2Sessions();
          else if (table === cloud_agent_worktrees) result = mockSelectManifest();
          else if (table === cloud_agent_environment_vars) result = Promise.resolve([]);
          else if (table === kilocode_users) result = mockSelectKilocodeUser();
          else if (table === external_side_effect_outbox) result = mockSelectOutboxMarker();
          else result = mockSelectWhere(condition);
          const builder = {
            limit: (limit?: number) => {
              mockSelectLimit(limit);
              return result;
            },
            // `orderBy` keeps the chain: the owner/tenant-scoped manifest lookup orders before
            // it limits, and the suite must model that builder shape.
            orderBy: (...order: unknown[]) => {
              mockSelectOrderBy(...order);
              return builder;
            },
            for: () => result,
            then: result.then.bind(result),
          };
          return builder;
        },
      }),
    }),
    insert: mockDbInsert.mockImplementation(() => ({
      values: (values: unknown) => {
        mockDbInsertValues(values);
        return {
          returning: () =>
            Promise.resolve([
              {
                id: '00000000-0000-4000-8000-000000000002',
                created_at: '2026-01-01T00:00:00.000Z',
              },
            ]),
          onConflictDoUpdate: (config: unknown) => {
            mockDbInsertOnConflictDoUpdate(config);
            return Promise.resolve();
          },
        };
      },
    })),
    update: mockDbUpdate.mockImplementation(() => ({
      set: (values: unknown) => {
        mockDbUpdateSet(values);
        return { where: () => Promise.resolve() };
      },
    })),
    delete: mockDbDelete.mockImplementation(() => ({
      where: () => Promise.resolve(),
    })),
  };
  return {
    db: {
      ...dbMock,
      transaction: (callback: (tx: typeof dbMock) => Promise<unknown>) => callback(dbMock),
    },
  };
});

jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  buildInboundUrl: jest.fn(() => 'https://inbound'),
  isWebhookAgentConfigured: mockIsWebhookAgentConfigured,
  webhookTriggersUnavailable: () =>
    new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Webhook triggers are unavailable' }),
  createWorkerTrigger: mockCreateWorkerTrigger,
  getWorkerTrigger: mockGetWorkerTrigger,
  getOrgWorkerTriggerExecutionUserIds: mockGetOrgWorkerTriggerExecutionUserIds,
  updateWorkerTrigger: mockUpdateWorkerTrigger,
  deleteWorkerTrigger: mockDeleteWorkerTrigger,
  invokeWorkerScheduledTrigger: mockInvokeWorkerScheduledTrigger,
  listWorkerRequests: mockListWorkerRequests,
  listWorkerRequestSummaries: mockListWorkerRequestSummaries,
  getWorkerRequestDetails: mockGetWorkerRequestDetails,
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<typeof OrganizationsUtilsModule>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    ensureOrganizationAccess: mockEnsureOrganizationAccess,
  };
});

let createCaller: ReturnType<
  typeof createCallerFactory<typeof webhookTriggersRouterType._def.record>
>;
let WebhookTriggerCreateInput: typeof WebhookTriggerCreateInputType;
let WebhookTriggerUpdateInput: typeof WebhookTriggerUpdateInputType;
let webhookTriggersRouter: typeof webhookTriggersRouterType;
let createAdminCaller: ReturnType<
  typeof createCallerFactory<typeof AdminWebhookTriggersRouter._def.record>
>;
let invalidateCloudAgentSessionIdCache: typeof InvalidateCloudAgentSessionIdCacheType;

const user = {
  id: 'user-1',
  is_admin: false,
  web_session_pepper: null,
  api_token_pepper: 'api-token-pepper',
} as User;
const creatorSecret = 'creator-secret-0123456789';
const createInput = {
  triggerId: 'trigger-id',
  githubRepo: 'owner/repo',
  mode: 'code' as const,
  model: 'model',
  profileId: '00000000-0000-4000-8000-000000000001',
  promptTemplate: 'Run task',
};
const triggerConfig: TriggerConfigResponse = {
  triggerId: 'trigger-id',
  namespace: 'user/user-1',
  userId: 'user-1',
  orgId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  targetType: 'cloud_agent',
  githubRepo: 'owner/repo',
  mode: 'code',
  model: 'model',
  promptTemplate: 'Run task',
  webhookAuthConfigured: false,
  activationMode: 'webhook',
};

beforeAll(async () => {
  mockSelectKilocodeUser.mockResolvedValue([
    { web_session_pepper: null, api_token_pepper: 'api-token-pepper' },
  ]);
  mockSelectOutboxMarker.mockResolvedValue([]);
  // `jest` comes from '@jest/globals', so the `jest.mock` calls above are not
  // hoisted. Loading tRPC init here, after them, makes the staff admission read
  // the current row through the mocked database rather than the real one.
  const { createCallerFactory } = await import('@kilocode/web-shared/lib/trpc/init');
  ({ invalidateCloudAgentSessionIdCache } = await import('@/lib/webhook-session-resolution'));
  const router = await import('./webhook-triggers-router');
  webhookTriggersRouter = router.webhookTriggersRouter;
  createCaller = createCallerFactory(router.webhookTriggersRouter);
  WebhookTriggerCreateInput = router.WebhookTriggerCreateInput;
  WebhookTriggerUpdateInput = router.WebhookTriggerUpdateInput;
  const adminRouter = await import('./admin-webhook-triggers-router');
  createAdminCaller = createCallerFactory(adminRouter.adminWebhookTriggersRouter);
});

/**
 * A staff caller signed in through a browser session whose pepper matches the
 * primary row, the only provenance the staff admission accepts.
 */
function createAdminSessionCaller() {
  return createAdminCaller({
    user: { ...user, is_admin: true },
    credential: 'session',
    authViaToken: false,
    webSessionId: 'test-web-session',
    webSessionPepper: null,
  });
}

describe('existing Cloud Agent chat targets', () => {
  const chatId = 'workspace_00000000-0000-4000-8000-000000000003';
  const input = {
    triggerId: 'trigger-id',
    targetType: 'cloud_agent_chat',
    cloudAgentSessionId: chatId,
    mode: 'code',
    model: 'model',
    promptTemplate: 'Run task',
  } as const;
  const chat = {
    userId: user.id,
    organizationId: null,
    worktreeId: 'worktree-1',
    workspaceOwner: user.id,
    workspaceOrganization: null,
    deletionStartedAt: null,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateWorkerTrigger.mockResolvedValue({
      success: true,
      inboundUrl: 'https://inbound',
      config: triggerConfig,
    });
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: {
        ...triggerConfig,
        targetType: input.targetType,
        githubRepo: null,
        cloudAgentSessionId: chatId,
      },
    });
    mockSelectWhere.mockResolvedValue([
      {
        id: 'registry-id',
        target_type: input.targetType,
        cloud_agent_session_id: chatId,
        activation_mode: 'webhook',
      },
    ]);
  });

  it.each([
    ['missing chat', []],
    ['different owner', [{ ...chat, userId: 'other-user' }]],
    ['different scope', [{ ...chat, organizationId: 'different-scope' }]],
    ['missing workspace', [{ ...chat, worktreeId: null }]],
    ['workspace deletion in progress', [{ ...chat, deletionStartedAt: new Date().toISOString() }]],
  ])('rejects an invalid target without disclosing the reason: %s', async (_label, rows) => {
    mockSelectChat.mockResolvedValue(rows);
    const caller = createCaller({ user });
    const error = {
      code: 'NOT_FOUND',
      message: 'Cloud Agent chat not found or not accessible',
    };
    await expect(caller.create(input)).rejects.toMatchObject(error);
    await expect(
      caller.update({ triggerId: input.triggerId, model: 'other-model' })
    ).rejects.toMatchObject(error);
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('creates a trigger without workspace settings', async () => {
    mockSelectChat.mockResolvedValue([chat]);
    await createCaller({ user }).create(input);
    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      input.triggerId,
      expect.objectContaining({
        targetType: input.targetType,
        cloudAgentSessionId: chatId,
        githubRepo: undefined,
        profileId: undefined,
      })
    );
  });

  it('can disable a trigger without checking its missing target chat', async () => {
    mockSelectChat.mockResolvedValue([]);
    mockUpdateWorkerTrigger.mockResolvedValue({ success: true, config: triggerConfig });

    await createCaller({ user }).update({ triggerId: input.triggerId, isActive: false });

    expect(mockSelectChat).not.toHaveBeenCalled();
    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      input.triggerId,
      expect.objectContaining({ isActive: false })
    );
    expect(mockDbUpdate).toHaveBeenCalled();
  });

  it.each([{ isActive: true }, { isActive: false, variant: null }])(
    'still validates the target for update %j',
    async patch => {
      mockSelectChat.mockResolvedValue([]);
      await expect(
        createCaller({ user }).update({ triggerId: input.triggerId, ...patch })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
      expect(mockDbUpdate).not.toHaveBeenCalled();
    }
  );

  it('rejects bot-run organization triggers and workspace settings', () => {
    expect(
      WebhookTriggerCreateInput.safeParse({
        ...input,
        organizationId: '00000000-0000-4000-8000-000000000004',
      }).error?.issues
    ).toEqual(expect.arrayContaining([expect.objectContaining({ path: ['runAsCreator'] })]));
    expect(
      WebhookTriggerCreateInput.safeParse({ ...input, githubRepo: 'owner/repo' }).success
    ).toBe(false);
  });
});

describe('webhook trigger variant inputs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: '2026-01-01 00:00:00.123456+00',
      },
    ]);
    mockCreateWorkerTrigger.mockResolvedValue({
      success: true,
      inboundUrl: 'https://inbound',
      config: triggerConfig,
    });
    mockGetWorkerTrigger.mockResolvedValue({ found: true, config: triggerConfig });
    mockUpdateWorkerTrigger.mockResolvedValue({ success: true, config: triggerConfig });
    mockInvokeWorkerScheduledTrigger.mockResolvedValue({
      success: true,
      requestId: '00000000-0000-4000-8000-000000000005',
    });
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetSandboxSelectionOptions.mockResolvedValue({ enabled: false, options: [] });
    mockFindAdmin.mockResolvedValue({
      id: user.id,
      is_admin: true,
      can_view_sessions: true,
      blocked_reason: null,
      web_session_pepper: null,
    });
  });

  it('authorizes personal request logs before reading the worker', async () => {
    mockGetWebhookRequestLogs.mockResolvedValue({
      logs: [],
      transcript: null,
      processStatus: 'captured',
      logsReady: false,
    });
    await createCaller({ user }).getRequestLogs({
      triggerId: 'trigger-id',
      requestId: '00000000-0000-4000-8000-000000000005',
    });
    expect(mockGetWebhookRequestLogs).toHaveBeenCalledWith(
      user.id,
      undefined,
      'trigger-id',
      '00000000-0000-4000-8000-000000000005'
    );
  });

  it('forwards the optional request log cursor', async () => {
    mockGetWebhookRequestLogs.mockResolvedValue({
      logs: [],
      transcript: null,
      processStatus: 'captured',
      logsReady: true,
      nextCursor: 'k1:cursor',
    });
    await createCaller({ user }).getRequestLogs({
      triggerId: 'trigger-id',
      requestId: '00000000-0000-4000-8000-000000000005',
      cursor: 'k1:cursor',
    });
    expect(mockGetWebhookRequestLogs).toHaveBeenCalledWith(
      user.id,
      undefined,
      'trigger-id',
      '00000000-0000-4000-8000-000000000005',
      { cursor: 'k1:cursor' }
    );
  });

  it('forwards errorsOnly for personal request logs', async () => {
    mockGetWebhookRequestLogs.mockResolvedValue({
      logs: [],
      transcript: null,
      processStatus: 'captured',
      logsReady: true,
      nextCursor: 'k2:cursor',
    });
    await createCaller({ user }).getRequestLogs({
      triggerId: 'trigger-id',
      requestId: '00000000-0000-4000-8000-000000000005',
      cursor: 'k2:cursor',
      errorsOnly: true,
    });
    expect(mockGetWebhookRequestLogs).toHaveBeenCalledWith(
      user.id,
      undefined,
      'trigger-id',
      '00000000-0000-4000-8000-000000000005',
      { cursor: 'k2:cursor', errorsOnly: true }
    );
  });

  it('requires admin session viewing permission for request logs', async () => {
    mockFindAdmin.mockResolvedValue({
      id: user.id,
      is_admin: true,
      can_view_sessions: false,
      blocked_reason: null,
      web_session_pepper: null,
    });
    await expect(
      createAdminSessionCaller().getRequestLogs({
        scope: 'user',
        userId: 'target',
        triggerId: 'trigger-id',
        requestId: '00000000-0000-4000-8000-000000000005',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Session viewing access required' });
    expect(mockSelectWhere).not.toHaveBeenCalled();
    expect(mockGetWebhookRequestLogs).not.toHaveBeenCalled();
  });

  it('uses the selected personal admin scope rather than the admin owner', async () => {
    await createAdminSessionCaller().getRequestLogs({
      scope: 'user',
      userId: 'target',
      triggerId: 'trigger-id',
      requestId: '00000000-0000-4000-8000-000000000005',
    });
    expect(mockGetWebhookRequestLogs).toHaveBeenCalledWith(
      'target',
      undefined,
      'trigger-id',
      '00000000-0000-4000-8000-000000000005'
    );
  });

  it('uses the selected organization admin scope', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    await createAdminSessionCaller().getRequestLogs({
      scope: 'organization',
      organizationId,
      triggerId: 'trigger-id',
      requestId: '00000000-0000-4000-8000-000000000005',
    });
    expect(mockGetWebhookRequestLogs).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      '00000000-0000-4000-8000-000000000005'
    );
  });

  it('forwards errorsOnly for admin request logs', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    await createAdminSessionCaller().getRequestLogs({
      scope: 'organization',
      organizationId,
      triggerId: 'trigger-id',
      requestId: '00000000-0000-4000-8000-000000000005',
      errorsOnly: true,
    });
    expect(mockGetWebhookRequestLogs).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      '00000000-0000-4000-8000-000000000005',
      { errorsOnly: true }
    );
  });

  it('rejects an admin trigger outside the selected scope before reading logs', async () => {
    mockSelectWhere.mockResolvedValue([]);
    await expect(
      createAdminSessionCaller().getRequestLogs({
        scope: 'user',
        userId: 'target',
        triggerId: 'trigger-id',
        requestId: '00000000-0000-4000-8000-000000000005',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockGetWebhookRequestLogs).not.toHaveBeenCalled();
  });

  it('denies request logs when the trigger is not owned', async () => {
    mockSelectWhere.mockResolvedValue([]);
    await expect(
      createCaller({ user }).getRequestLogs({
        triggerId: 'trigger-id',
        requestId: '00000000-0000-4000-8000-000000000005',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockGetWebhookRequestLogs).not.toHaveBeenCalled();
  });

  it('checks organization access before retrieving request logs', async () => {
    mockEnsureOrganizationAccess.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
    await expect(
      createCaller({ user }).getRequestLogs({
        triggerId: 'trigger-id',
        requestId: '00000000-0000-4000-8000-000000000005',
        organizationId: '00000000-0000-4000-8000-000000000001',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockSelectWhere).not.toHaveBeenCalled();
    expect(mockGetWebhookRequestLogs).not.toHaveBeenCalled();
  });

  it('allows the creator to read request logs for a runAsCreator org trigger', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: user.id },
    });
    mockGetWebhookRequestLogs.mockResolvedValue({
      logs: [],
      transcript: null,
      processStatus: 'captured',
      logsReady: false,
    });
    await createCaller({ user }).getRequestLogs({
      triggerId: 'trigger-id',
      requestId: '00000000-0000-4000-8000-000000000005',
      organizationId,
    });
    expect(mockGetWebhookRequestLogs).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      '00000000-0000-4000-8000-000000000005',
      { executionUserId: user.id }
    );
  });

  it('rejects non-creators reading request logs for a runAsCreator org trigger', async () => {
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: 'another-user' },
    });
    await expect(
      createCaller({ user }).getRequestLogs({
        triggerId: 'trigger-id',
        requestId: '00000000-0000-4000-8000-000000000005',
        organizationId: '00000000-0000-4000-8000-000000000001',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the creator can view logs for a trigger that runs as its creator',
    });
    expect(mockGetWebhookRequestLogs).not.toHaveBeenCalled();
  });

  it('allows org members to read bot-run trigger request logs without a user filter', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: null },
    });
    mockGetWebhookRequestLogs.mockResolvedValue({
      logs: [],
      transcript: null,
      processStatus: 'captured',
      logsReady: false,
    });
    await createCaller({ user }).getRequestLogs({
      triggerId: 'trigger-id',
      requestId: '00000000-0000-4000-8000-000000000005',
      organizationId,
    });
    expect(mockGetWebhookRequestLogs).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      '00000000-0000-4000-8000-000000000005'
    );
  });

  it('fails closed when the worker cannot resolve the trigger execution identity', async () => {
    mockGetWorkerTrigger.mockResolvedValue({ found: 'error', error: 'boom', status: 500 });
    await expect(
      createCaller({ user }).getRequestLogs({
        triggerId: 'trigger-id',
        requestId: '00000000-0000-4000-8000-000000000005',
        organizationId: '00000000-0000-4000-8000-000000000001',
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(mockGetWebhookRequestLogs).not.toHaveBeenCalled();
  });

  it('keeps orphaned trigger records for investigation when the worker trigger is missing', async () => {
    mockGetWorkerTrigger.mockResolvedValue({ found: false });
    await expect(
      createCaller({ user }).getRequestLogs({
        triggerId: 'trigger-id',
        requestId: '00000000-0000-4000-8000-000000000005',
        organizationId: '00000000-0000-4000-8000-000000000001',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDbDelete).not.toHaveBeenCalled();
    expect(mockGetWebhookRequestLogs).not.toHaveBeenCalled();
  });

  it.each(['architect', 'code', 'ask', 'debug', 'orchestrator', 'plan', 'build'])(
    'preserves built-in mode %s in create and update inputs',
    mode => {
      expect(webhookTriggerModeSchema.parse(mode)).toBe(mode);
      expect(WebhookTriggerCreateInput.parse({ ...createInput, mode }).mode).toBe(mode);
      expect(WebhookTriggerUpdateInput.parse({ triggerId: 'trigger-id', mode }).mode).toBe(mode);
    }
  );

  it('expresses the reserved custom slug in the generated JSON Schema', () => {
    const schema = z.toJSONSchema(webhookTriggerModeSchema);
    expect(schema.pattern).toBeDefined();
    const pattern = new RegExp(schema.pattern ?? '');
    expect(pattern.test('custom')).toBe(false);
    expect(pattern.test('custom-reviewer')).toBe(true);
    expect(pattern.test('plan')).toBe(true);
  });

  it.each(['a', 'reviewer', 'team-reviewer-2', 'a'.repeat(50)])(
    'accepts named custom mode %s without rewriting it',
    mode => {
      expect(webhookTriggerModeSchema.parse(mode)).toBe(mode);
      expect(WebhookTriggerCreateInput.parse({ ...createInput, mode }).mode).toBe(mode);
      expect(WebhookTriggerUpdateInput.parse({ triggerId: 'trigger-id', mode }).mode).toBe(mode);
    }
  );

  it.each([
    '',
    'a'.repeat(51),
    'Reviewer',
    'teamReviewer',
    'team_reviewer',
    'team.reviewer',
    'team/reviewer',
    'team reviewer',
    ' reviewer',
    'reviewer ',
    'reviewer\n',
    '1reviewer',
    '-reviewer',
    'r\u00e9viewer',
    'custom',
    null,
    123,
  ])('rejects malformed or reserved mode %j in create and update inputs', mode => {
    expect(webhookTriggerModeSchema.safeParse(mode).success).toBe(false);
    expect(WebhookTriggerCreateInput.safeParse({ ...createInput, mode }).success).toBe(false);
    expect(WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id', mode }).success).toBe(
      false
    );
  });

  describe.each(['webhook', 'scheduled'] as const)('%s custom agent forwarding', activationMode => {
    it.each([createInput.profileId, undefined, null])(
      'forwards the custom mode and create profile %j to the worker',
      async profileId => {
        await createCaller({ user }).create({
          ...createInput,
          mode: 'team-reviewer-2',
          profileId,
          activationMode,
          ...(activationMode === 'scheduled' ? { cronExpression: '0 9 * * *' } : {}),
        });

        expect(mockCreateWorkerTrigger).toHaveBeenCalledTimes(1);
        expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
          user.id,
          undefined,
          createInput.triggerId,
          expect.objectContaining({ mode: 'team-reviewer-2', profileId, activationMode })
        );
      }
    );

    it.each([createInput.profileId, undefined, null])(
      'forwards the custom mode and update profile %j to the worker',
      async profileId => {
        mockSelectWhere.mockResolvedValue([
          { id: 'trigger-row', activation_mode: activationMode, target_type: 'cloud_agent' },
        ]);

        await createCaller({ user }).update({
          triggerId: createInput.triggerId,
          mode: 'team-reviewer-2',
          profileId,
        });

        expect(mockUpdateWorkerTrigger).toHaveBeenCalledTimes(1);
        expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
          user.id,
          undefined,
          createInput.triggerId,
          expect.objectContaining({ mode: 'team-reviewer-2', profileId })
        );
      }
    );
  });

  it.each(['create', 'update'] as const)(
    'rejects reserved custom mode before %s reaches the worker',
    async operation => {
      const caller = createCaller({ user });
      await expect(caller[operation]({ ...createInput, mode: 'custom' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(mockDbInsert).not.toHaveBeenCalled();
      expect(mockDbUpdate).not.toHaveBeenCalled();
      expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
      expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    }
  );

  it.each(['high', 'High', 'high-2', 'a'.repeat(50)])(
    'accepts valid create variant %s',
    variant => {
      expect(WebhookTriggerCreateInput.safeParse({ ...createInput, variant }).success).toBe(true);
    }
  );

  it.each(['', 'a'.repeat(51)])('rejects invalid create variant %s', variant => {
    expect(WebhookTriggerCreateInput.safeParse({ ...createInput, variant }).success).toBe(false);
  });

  it('accepts set and clear updates while preserving omission', () => {
    expect(WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id' })).toMatchObject({
      success: true,
      data: { triggerId: 'trigger-id' },
    });
    expect(
      WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id', variant: 'high' })
    ).toMatchObject({ success: true, data: { triggerId: 'trigger-id', variant: 'high' } });
    expect(
      WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id', variant: null })
    ).toMatchObject({ success: true, data: { triggerId: 'trigger-id', variant: null } });
  });

  it.each(['', 'a'.repeat(51)])('rejects invalid update variant %s', variant => {
    expect(WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id', variant }).success).toBe(
      false
    );
  });

  it('forwards an omitted create variant', async () => {
    await createCaller({ user }).create(createInput);

    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      'user-1',
      undefined,
      'trigger-id',
      expect.objectContaining({ variant: undefined })
    );
  });

  it('writes nothing when the webhook agent worker is not configured', async () => {
    mockIsWebhookAgentConfigured.mockReturnValueOnce(false);

    await expect(createCaller({ user }).create(createInput)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockDbDelete).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('rejects trigger creation when sign-in credentials were reset before the insert locked', async () => {
    mockSelectKilocodeUser.mockResolvedValueOnce([
      { web_session_pepper: 'rotated-web', api_token_pepper: 'rotated-api' },
    ]);

    await expect(createCaller({ user }).create(createInput)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('rejects trigger creation while the same trigger id is still being removed', async () => {
    mockSelectOutboxMarker.mockResolvedValueOnce([
      {
        payload: {
          userId: user.id,
          personalTriggerIds: [createInput.triggerId],
          organizationTriggers: [],
        },
      },
    ]);

    await expect(createCaller({ user }).create(createInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: `Trigger Name "${createInput.triggerId}" is still being removed`,
    });
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('rejects organization trigger creation while the matching org trigger is still being removed', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    mockSelectOutboxMarker.mockResolvedValueOnce([
      {
        payload: {
          userId: user.id,
          personalTriggerIds: [],
          organizationTriggers: [
            {
              triggerId: createInput.triggerId,
              organizationId,
              deleteTrigger: true,
            },
          ],
        },
      },
    ]);

    await expect(
      createCaller({ user }).create({ ...createInput, organizationId })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: `Trigger Name "${createInput.triggerId}" is still being removed`,
    });
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it.each([
    [
      'deleteTrigger is not true',
      {
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
        deleteTrigger: false,
      },
    ],
    [
      'organizationId differs',
      {
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000009',
        deleteTrigger: true,
      },
    ],
    [
      'triggerId differs',
      {
        triggerId: 'other-trigger',
        organizationId: '00000000-0000-4000-8000-000000000001',
        deleteTrigger: true,
      },
    ],
  ])(
    'creates an organization trigger when the outbox marker does not match: %s',
    async (_label, marker) => {
      const organizationId = '00000000-0000-4000-8000-000000000001';
      mockSelectOutboxMarker.mockResolvedValueOnce([
        {
          payload: {
            userId: user.id,
            personalTriggerIds: [],
            organizationTriggers: [marker],
          },
        },
      ]);

      await createCaller({ user }).create({ ...createInput, organizationId });

      expect(mockDbInsert).toHaveBeenCalledTimes(1);
      expect(mockCreateWorkerTrigger).toHaveBeenCalledTimes(1);
    }
  );

  it('removes the worker trigger when sign-in credentials reset while creation is in flight', async () => {
    mockSelectKilocodeUser
      .mockResolvedValueOnce([{ web_session_pepper: null, api_token_pepper: 'api-token-pepper' }])
      .mockResolvedValueOnce([
        { web_session_pepper: 'rotated-web', api_token_pepper: 'rotated-api' },
      ]);
    mockDeleteWorkerTrigger.mockResolvedValueOnce({ success: true });

    await expect(createCaller({ user }).create(createInput)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockCreateWorkerTrigger).toHaveBeenCalledTimes(1);
    expect(mockDbDelete).toHaveBeenCalledTimes(1);
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      createInput.triggerId,
      { registryRowId: '00000000-0000-4000-8000-000000000002' }
    );
    expect(mockDbInsert).not.toHaveBeenCalledWith(external_side_effect_outbox);
    expect(mockDbInsertOnConflictDoUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['returns a failure', () => mockDeleteWorkerTrigger.mockResolvedValueOnce({ success: false })],
    ['throws', () => mockDeleteWorkerTrigger.mockRejectedValueOnce(new Error('worker down'))],
  ])(
    'enqueues durable erasure for a personal trigger when worker removal %s during a sign-in reset',
    async (_label, configureDelete) => {
      const rowId = '00000000-0000-4000-8000-000000000002';
      mockSelectKilocodeUser
        .mockResolvedValueOnce([{ web_session_pepper: null, api_token_pepper: 'api-token-pepper' }])
        .mockResolvedValueOnce([
          { web_session_pepper: 'rotated-web', api_token_pepper: 'rotated-api' },
        ]);
      configureDelete();

      await expect(createCaller({ user }).create(createInput)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'Sign-in credentials changed during trigger creation',
      });

      expect(mockDbDelete).toHaveBeenCalledTimes(1);
      expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
        user.id,
        undefined,
        createInput.triggerId,
        { registryRowId: rowId }
      );
      expect(mockDbInsert).toHaveBeenCalledWith(external_side_effect_outbox);
      expect(mockDbInsertValues).toHaveBeenCalledWith({
        operation: 'purge_webhook_triggers',
        invitation_id: webhookTriggerErasureOutboxId(user.id),
        payload: {
          userId: user.id,
          personalTriggerIds: [createInput.triggerId],
          personalTriggerRowIds: { [createInput.triggerId]: rowId },
          organizationTriggers: [],
        },
      });
      expect(mockDbInsertOnConflictDoUpdate).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['returns a failure', () => mockDeleteWorkerTrigger.mockResolvedValueOnce({ success: false })],
    ['throws', () => mockDeleteWorkerTrigger.mockRejectedValueOnce(new Error('worker down'))],
  ])(
    'enqueues durable erasure for an organization trigger when worker removal %s during a sign-in reset',
    async (_label, configureDelete) => {
      const organizationId = '00000000-0000-4000-8000-000000000001';
      const rowId = '00000000-0000-4000-8000-000000000002';
      mockSelectKilocodeUser
        .mockResolvedValueOnce([{ web_session_pepper: null, api_token_pepper: 'api-token-pepper' }])
        .mockResolvedValueOnce([
          { web_session_pepper: 'rotated-web', api_token_pepper: 'rotated-api' },
        ]);
      configureDelete();

      await expect(
        createCaller({ user }).create({ ...createInput, organizationId })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'Sign-in credentials changed during trigger creation',
      });

      expect(mockDbDelete).toHaveBeenCalledTimes(1);
      expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
        undefined,
        organizationId,
        createInput.triggerId,
        { registryRowId: rowId }
      );
      expect(mockDbInsert).toHaveBeenCalledWith(external_side_effect_outbox);
      expect(mockDbInsertValues).toHaveBeenCalledWith({
        operation: 'purge_webhook_triggers',
        invitation_id: webhookTriggerErasureOutboxId(user.id),
        payload: {
          userId: user.id,
          personalTriggerIds: [],
          organizationTriggers: [
            {
              triggerId: createInput.triggerId,
              organizationId,
              rowId,
              deleteTrigger: true,
            },
          ],
        },
      });
      expect(mockDbInsertOnConflictDoUpdate).toHaveBeenCalledTimes(1);
    }
  );

  it('invokes nothing when the webhook agent worker is not configured', async () => {
    mockIsWebhookAgentConfigured.mockReturnValueOnce(false);

    await expect(createCaller({ user }).invoke({ triggerId: 'trigger-id' })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(mockInvokeWorkerScheduledTrigger).not.toHaveBeenCalled();
  });

  it('keeps bot execution as the default for organization triggers', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    await createCaller({ user }).create({ ...createInput, organizationId });
    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      expect.objectContaining({ executionUserId: undefined })
    );
  });

  it('permits owners, admins, and members to write organization triggers', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    await createCaller({ user }).create({ ...createInput, organizationId });
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), organizationId, [
      'owner',
      'admin',
      'member',
    ]);
  });

  it('derives creator execution identity from the authenticated user, not input', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    const forgedInput = {
      ...createInput,
      organizationId,
      runAsCreator: true,
      executionUserId: 'another-user',
      webhookAuth: { header: 'x-secret', secret: creatorSecret },
    };
    await createCaller({ user }).create(forgedInput);
    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      expect.objectContaining({ executionUserId: user.id })
    );
  });

  it('requires organization scope and authentication for creator webhooks', () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    expect(
      WebhookTriggerCreateInput.safeParse({ ...createInput, runAsCreator: true }).success
    ).toBe(false);
    expect(
      WebhookTriggerCreateInput.safeParse({ ...createInput, organizationId, runAsCreator: true })
        .success
    ).toBe(false);
    expect(
      WebhookTriggerCreateInput.safeParse({
        ...createInput,
        organizationId,
        runAsCreator: true,
        activationMode: 'scheduled',
        cronExpression: '0 9 * * *',
      }).success
    ).toBe(true);
    expect(
      WebhookTriggerCreateInput.safeParse({
        triggerId: 'trigger-id',
        promptTemplate: 'Run task',
        targetType: 'kiloclaw_chat',
        kiloclawInstanceId: organizationId,
        organizationId,
        runAsCreator: true,
        webhookAuth: { header: 'x-secret', secret: creatorSecret },
      }).success
    ).toBe(false);
  });

  it('requires a strong shared secret for every authenticated webhook', () => {
    const input = {
      ...createInput,
      organizationId: '00000000-0000-4000-8000-000000000001',
      runAsCreator: true,
    };
    const weak = WebhookTriggerCreateInput.safeParse({
      ...input,
      webhookAuth: { header: 'x-secret', secret: `  ${'a'.repeat(15)}  ` },
    });
    expect(weak.success).toBe(false);
    expect(weak.error?.issues[0]?.path).toEqual(['webhookAuth', 'secret']);
    expect(
      WebhookTriggerCreateInput.safeParse({
        ...input,
        webhookAuth: { header: 'x-secret', secret: 'a'.repeat(16) },
      }).success
    ).toBe(true);
    expect(
      WebhookTriggerCreateInput.safeParse({
        ...createInput,
        webhookAuth: { header: 'x-secret', secret: 'short' },
      }).success
    ).toBe(false);
  });

  it('rejects a weak replacement secret on a creator-run trigger before updating', async () => {
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: user.id },
    });
    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
        webhookAuth: { secret: 'short' },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('rejects a weak replacement secret on a personal trigger before updating', async () => {
    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        webhookAuth: { secret: 'short' },
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('at least 16 characters'),
    });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('cleans up the PostgreSQL record when the worker no longer has an organization trigger', async () => {
    mockGetWorkerTrigger.mockResolvedValue({ found: false });
    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
        promptTemplate: 'Changed prompt',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDbDelete).toHaveBeenCalledTimes(1);
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('rejects inherited or admin-only access for creator execution before inserting a trigger', async () => {
    mockSelectWhere.mockResolvedValue([]);
    await expect(
      createCaller({ user }).create({
        ...createInput,
        organizationId: '00000000-0000-4000-8000-000000000001',
        runAsCreator: true,
        webhookAuth: { header: 'x-secret', secret: creatorSecret },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('rejects editing another members creator-run trigger before changing configuration', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: 'another-user' },
    });
    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
        promptTemplate: 'Changed prompt',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['owner', { promptTemplate: 'Changed prompt' }],
    ['admin', { promptTemplate: 'Changed prompt' }],
    ['owner', { isActive: true }],
    ['admin', { isActive: true }],
    ['owner', { webhookAuth: { secret: creatorSecret } }],
    ['admin', { cronExpression: '0 9 * * *' }],
  ] as const)(
    'rejects an organization %s changing configuration on another members creator-run trigger: %j',
    async (role, patch) => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      mockGetWorkerTrigger.mockResolvedValue({
        found: true,
        config: { ...triggerConfig, executionUserId: 'another-user' },
      });
      await expect(
        createCaller({ user }).update({
          triggerId: 'trigger-id',
          organizationId: '00000000-0000-4000-8000-000000000001',
          ...patch,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
      expect(mockDbUpdate).not.toHaveBeenCalled();
      expect(mockDbInsert).not.toHaveBeenCalled();
    }
  );

  it.each(['owner', 'admin'] as const)(
    'allows an organization %s to deactivate another members creator-run trigger with an audit log',
    async role => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      mockGetWorkerTrigger.mockResolvedValue({
        found: true,
        config: { ...triggerConfig, executionUserId: 'another-user' },
      });
      await createCaller({ user }).update({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
        isActive: false,
      });
      expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
        undefined,
        '00000000-0000-4000-8000-000000000001',
        'trigger-id',
        expect.objectContaining({ isActive: false })
      );
      expect(mockDbUpdate).toHaveBeenCalledTimes(1);
      expect(mockDbInsert).toHaveBeenCalledWith(organization_audit_logs);
    }
  );

  it('rejects a member deactivating another members creator-run trigger', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: 'another-user' },
    });
    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
        isActive: false,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
  });

  it.each(['owner', 'admin', 'member'] as const)(
    'allows an organization %s to edit a bot-run trigger',
    async role => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      mockGetWorkerTrigger.mockResolvedValue({
        found: true,
        config: { ...triggerConfig, executionUserId: null },
      });
      await createCaller({ user }).update({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
        promptTemplate: 'Changed prompt',
      });
      expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
        undefined,
        '00000000-0000-4000-8000-000000000001',
        'trigger-id',
        expect.objectContaining({ promptTemplate: 'Changed prompt' })
      );
    }
  );

  it.each([
    ['member', 'another-user', false, 'creator_run', false],
    ['billing_manager', 'another-user', false, 'creator_run', false],
    ['admin', 'another-user', false, 'creator_run', false],
    ['owner', 'another-user', false, 'creator_run', false],
    ['member', user.id, true, null, true],
    ['billing_manager', null, false, 'role', false],
  ] as const)(
    'reports edit and run permissions for a %s viewing a trigger that runs as %s',
    async (role, executionUserId, canEdit, canEditReason, canRun) => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      mockGetWorkerTrigger.mockResolvedValue({
        found: true,
        config: { ...triggerConfig, executionUserId },
      });
      await expect(
        createCaller({ user }).get({
          triggerId: 'trigger-id',
          organizationId: '00000000-0000-4000-8000-000000000001',
        })
      ).resolves.toMatchObject({ canEdit, canEditReason, canRun });
    }
  );

  it('keeps child members editable when they also inherit a billing manager role', async () => {
    mockEnsureOrganizationAccess.mockImplementation(async (_ctx, _organizationId, roles) =>
      roles?.includes('member') ? 'member' : 'billing_manager'
    );
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: user.id },
    });

    await expect(
      createCaller({ user }).get({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
      })
    ).resolves.toMatchObject({ canEdit: true, canEditReason: null, canRun: true });
  });

  it('preserves read-only access when a billing manager has no write role', async () => {
    mockEnsureOrganizationAccess
      .mockRejectedValueOnce(new TRPCError({ code: 'UNAUTHORIZED' }))
      .mockResolvedValueOnce('billing_manager');

    await expect(
      createCaller({ user }).get({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
      })
    ).resolves.toMatchObject({ canEdit: false, canEditReason: 'role', canRun: false });
    expect(mockEnsureOrganizationAccess.mock.calls.map(call => call[2])).toEqual([
      ['owner', 'admin', 'member'],
      undefined,
    ]);
  });

  it('does not fall back to read access after an unexpected authorization failure', async () => {
    mockEnsureOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR' })
    );

    await expect(
      createCaller({ user }).get({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
  });

  it('allows the creator to edit without changing execution identity', async () => {
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: user.id, webhookAuthConfigured: true },
    });
    const organizationId = '00000000-0000-4000-8000-000000000001';
    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      organizationId,
      promptTemplate: 'Changed prompt',
    });
    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      expect.objectContaining({ promptTemplate: 'Changed prompt' })
    );
    expect(mockUpdateWorkerTrigger.mock.calls[0][3]).not.toHaveProperty('executionUserId');
    expect(mockDbInsert).not.toHaveBeenCalled();
  });

  it('fails closed when the worker execution identity cannot be read', async () => {
    mockGetWorkerTrigger.mockResolvedValue({ found: 'error', error: 'Unavailable', status: 503 });
    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000001',
        isActive: false,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('forwards a configured create variant', async () => {
    await createCaller({ user }).create({ ...createInput, variant: 'high' });

    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      'user-1',
      undefined,
      'trigger-id',
      expect.objectContaining({ variant: 'high' })
    );
  });

  it('forwards an omitted update variant', async () => {
    await createCaller({ user }).update({ triggerId: 'trigger-id', isActive: false });

    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      'user-1',
      undefined,
      'trigger-id',
      expect.objectContaining({ variant: undefined })
    );
  });

  it('forwards a variant-only update', async () => {
    await createCaller({ user }).update({ triggerId: 'trigger-id', variant: 'high' });

    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      'user-1',
      undefined,
      'trigger-id',
      expect.objectContaining({ variant: 'high' })
    );
  });

  it('forwards an explicit null update variant', async () => {
    await createCaller({ user }).update({ triggerId: 'trigger-id', variant: null });

    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      'user-1',
      undefined,
      'trigger-id',
      expect.objectContaining({ variant: null })
    );
  });

  it('returns the registry updatedAt timestamp from get as UTC ISO', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: '2026-01-01 00:00:00.123456+00',
      },
    ]);

    await expect(createCaller({ user }).get({ triggerId: 'trigger-id' })).resolves.toMatchObject({
      updatedAt: '2026-01-01T00:00:00.123456Z',
    });
  });

  it('returns get updatedAt in UTC when the session timezone is not UTC', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: '2026-01-01 00:00:00.123456-05',
      },
    ]);

    await expect(createCaller({ user }).get({ triggerId: 'trigger-id' })).resolves.toMatchObject({
      updatedAt: '2026-01-01T05:00:00.123456Z',
    });
  });

  it('rejects a stale updatedAt precondition before updating', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: '2026-01-01T00:00:00.123456Z',
      },
    ]);

    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        promptTemplate: 'Updated prompt',
        expectedUpdatedAt: '2026-01-01T00:00:00.000000Z',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
  });

  it('rejects a stale active-state precondition before updating', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: '2026-01-01T00:00:00.123456Z',
      },
    ]);

    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        promptTemplate: 'Updated prompt',
        expectedUpdatedAt: '2026-01-01T00:00:00.123456Z',
        expectedIsActive: false,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
  });

  it('rejects a sub-millisecond updatedAt mismatch before updating', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: '2026-01-01 00:00:00.123456+00',
      },
    ]);

    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        promptTemplate: 'Updated prompt',
        expectedUpdatedAt: '2026-01-01T00:00:00.123789Z',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
  });

  it('accepts matching preconditions and omits them from the worker update', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: '2026-01-01 00:00:00.123456+00',
      },
    ]);

    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      promptTemplate: 'Updated prompt',
      expectedUpdatedAt: '2026-01-01T00:00:00.123456Z',
      expectedIsActive: true,
    });

    expect(mockUpdateWorkerTrigger).toHaveBeenCalledTimes(1);
    const workerUpdate = mockUpdateWorkerTrigger.mock.calls[0][3];
    expect(workerUpdate).toEqual(expect.objectContaining({ promptTemplate: 'Updated prompt' }));
    expect(workerUpdate).not.toHaveProperty('expectedUpdatedAt');
    expect(workerUpdate).not.toHaveProperty('expectedIsActive');
  });

  it('accepts a matching precondition from a non-UTC session timezone', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: '2026-01-01 00:00:00.123456-05',
      },
    ]);

    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      promptTemplate: 'Updated prompt',
      expectedUpdatedAt: '2026-01-01T05:00:00.123456Z',
    });

    expect(mockUpdateWorkerTrigger).toHaveBeenCalledTimes(1);
  });

  it('keeps a preconditioned deactivation eligible as a deactivation-only update', async () => {
    const updatedAt = '2026-01-01T00:00:00.123456Z';
    const organizationId = '00000000-0000-4000-8000-000000000001';
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: 'another-user', isActive: true },
    });
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: updatedAt,
      },
    ]);

    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      organizationId,
      isActive: false,
      expectedUpdatedAt: updatedAt,
      expectedIsActive: true,
    });

    expect(mockUpdateWorkerTrigger).toHaveBeenCalledTimes(1);
    const workerUpdate = mockUpdateWorkerTrigger.mock.calls[0][3];
    expect(workerUpdate).toEqual(expect.objectContaining({ isActive: false }));
    expect(workerUpdate).not.toHaveProperty('expectedUpdatedAt');
    expect(workerUpdate).not.toHaveProperty('expectedIsActive');
    expect(mockDbInsert).toHaveBeenCalledWith(organization_audit_logs);
  });

  it.each(sandboxAllocationSchema.options)(
    'accepts create sandbox allocation %s',
    sandboxAllocation => {
      expect(
        WebhookTriggerCreateInput.safeParse({ ...createInput, sandboxAllocation }).success
      ).toBe(true);
    }
  );

  it.each(['standard', '', null])(
    'rejects invalid create sandbox allocation %s',
    sandboxAllocation => {
      expect(
        WebhookTriggerCreateInput.safeParse({ ...createInput, sandboxAllocation }).success
      ).toBe(false);
    }
  );

  it('rejects sandbox allocation for KiloClaw creates', () => {
    expect(
      WebhookTriggerCreateInput.safeParse({
        triggerId: 'trigger-id',
        targetType: 'kiloclaw_chat',
        kiloclawInstanceId: '00000000-0000-4000-8000-000000000004',
        promptTemplate: 'Run task',
        sandboxAllocation: 'isolated-standard',
      }).success
    ).toBe(false);
  });

  it.each(sandboxAllocationSchema.options)(
    'accepts update sandbox allocation %s',
    sandboxAllocation => {
      expect(
        WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id', sandboxAllocation }).success
      ).toBe(true);
    }
  );

  it('accepts clearing an update sandbox allocation', () => {
    expect(
      WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id', sandboxAllocation: null })
        .success
    ).toBe(true);
  });

  it.each(['standard', 'isolated', ''])(
    'rejects invalid update sandbox allocation %s',
    sandboxAllocation => {
      expect(
        WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id', sandboxAllocation }).success
      ).toBe(false);
    }
  );

  it.each(['owner', 'admin', 'member'] as const)(
    'uses Worker organization capabilities for an organization %s',
    async role => {
      const organizationId = '00000000-0000-4000-8000-000000000003';
      const disabledCapabilities = { enabled: false, options: [] };
      const enabledCapabilities = { enabled: true, options: [] };
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      mockGetSandboxSelectionOptions.mockResolvedValueOnce(disabledCapabilities);
      await expect(createCaller({ user }).capabilities({ organizationId })).resolves.toEqual({
        canSetSandboxAllocation: false,
        sandboxSelection: disabledCapabilities,
      });
      mockGetSandboxSelectionOptions.mockResolvedValueOnce(enabledCapabilities);
      await expect(createCaller({ user }).capabilities({ organizationId })).resolves.toEqual({
        canSetSandboxAllocation: true,
        sandboxSelection: enabledCapabilities,
      });
      expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), organizationId);
      expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({
        kilocodeOrganizationId: organizationId,
      });
    }
  );

  describe('with the scoped organization issuer selected', () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    const scopedBrowser = { user, scopedUtsBrowserSession: true as const };
    let restoreEnv: () => void;

    beforeEach(() => {
      restoreEnv = jest.replaceProperty(process, 'env', {
        ...process.env,
      }).restore;
      mockSelectWhere.mockResolvedValue([{ id: organizationId }]);
    });
    afterEach(() => restoreEnv());

    it.each([
      ['a legacy browser session', { user, credential: 'session' as const, webSessionId: 's' }],
      ['an unscoped UTS browser session', { user, browserSessionFamily: 'uts' as const }],
      [
        'an authenticated bearer',
        {
          user,
          authViaToken: true,
          headersList: new Headers({ authorization: 'Bearer synthetic' }),
        },
      ],
    ])('keeps the previous capabilities read for %s', async (_, ctx) => {
      mockGetSandboxSelectionOptions.mockResolvedValueOnce({ enabled: true, options: [] });
      await expect(createCaller(ctx).capabilities({ organizationId })).resolves.toEqual({
        canSetSandboxAllocation: true,
        sandboxSelection: { enabled: true, options: [] },
      });
      expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({
        kilocodeOrganizationId: organizationId,
      });
      expect(mockScopedOrganizationQuery).not.toHaveBeenCalled();
    });

    it('reads a scoped browser through the organization grant only', async () => {
      const capabilities = { enabled: true, options: [] };
      const query = jest.fn(async (_procedure: string, _input: object): Promise<unknown> => {
        return capabilities;
      });
      mockScopedOrganizationQuery.mockResolvedValueOnce(query);
      await expect(
        createCaller(scopedBrowser).capabilities({ organizationId, githubRepo: 'owner/repo' })
      ).resolves.toEqual({ canSetSandboxAllocation: true, sandboxSelection: capabilities });
      expect(mockScopedOrganizationQuery).toHaveBeenCalledWith(
        expect.objectContaining(scopedBrowser),
        { scope: 'cloud-agent-next:allocation-offers.read', org: organizationId },
        expect.any(Function)
      );
      expect(query.mock.calls).toEqual([
        [
          'getSandboxSelectionOptions',
          {
            kilocodeOrganizationId: organizationId,
            repositoryType: 'github',
            repositoryFullName: 'owner/repo',
          },
        ],
      ]);
      expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    });

    it('never falls back after a scoped refusal, outage, or missing organization', async () => {
      mockScopedOrganizationQuery.mockRejectedValueOnce(
        new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' })
      );
      await expect(
        createCaller(scopedBrowser).capabilities({ organizationId })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      mockScopedOrganizationQuery.mockResolvedValueOnce(async () => {
        throw new Error('synthetic network failure');
      });
      await expect(
        createCaller(scopedBrowser).capabilities({ organizationId })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      mockSelectWhere.mockResolvedValueOnce([]);
      await expect(
        createCaller(scopedBrowser).capabilities({ organizationId })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(mockScopedOrganizationQuery).toHaveBeenCalledTimes(2);
      expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    });
  });

  it('passes repository context through to Worker capabilities', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    const capabilities = {
      enabled: true,
      options: [
        {
          allocation: getSandboxAllocationRequest('aws-ec2-4g'),
          unavailableReason: 'AWS compute is not connected',
        },
      ],
    };
    mockGetSandboxSelectionOptions.mockResolvedValueOnce(capabilities);

    await expect(
      createCaller({ user }).capabilities({ organizationId, githubRepo: 'owner/repo' })
    ).resolves.toEqual({
      canSetSandboxAllocation: true,
      sandboxSelection: capabilities,
    });
    expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({
      kilocodeOrganizationId: organizationId,
      repositoryType: 'github',
      repositoryFullName: 'owner/repo',
    });
  });

  it('keeps personal capabilities disabled when the organization issuer is selected', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
    });
    try {
      await expect(createCaller({ user }).capabilities({})).resolves.toEqual({
        canSetSandboxAllocation: false,
        sandboxSelection: undefined,
      });
      expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
      expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });

  it.each([false, true])('never enables personal selection for is_admin=%s', async is_admin => {
    await expect(createCaller({ user: { ...user, is_admin } }).capabilities({})).resolves.toEqual({
      canSetSandboxAllocation: false,
      sandboxSelection: undefined,
    });
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
  });

  it('checks organization access before requesting Worker capabilities', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockEnsureOrganizationAccess.mockRejectedValueOnce(new TRPCError({ code: 'UNAUTHORIZED' }));
    await expect(createCaller({ user }).capabilities({ organizationId })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
  });

  it('mints a bounded workflow credential for the Worker capability read', async () => {
    const { generateCloudAgentWorkflowToken } = jest.requireMock(
      '@/lib/auth/kilo-token-signing'
    ) as { generateCloudAgentWorkflowToken: jest.Mock };
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetSandboxSelectionOptions.mockResolvedValueOnce({ enabled: true, options: [] });

    await expect(createCaller({ user }).capabilities({ organizationId })).resolves.toEqual({
      canSetSandboxAllocation: true,
      sandboxSelection: { enabled: true, options: [] },
    });
    expect(generateCloudAgentWorkflowToken).toHaveBeenCalledWith(
      user,
      expect.objectContaining({ tokenSource: 'webhook-trigger', expiresIn: 3600 })
    );
  });

  it('issues a credential that verifies under the Worker audience policy', async () => {
    // requireActual bypasses the module mock so the real issuer mints the token
    // this case then pins against the Worker-side policy validator.
    const tokens = jest.requireActual('@/lib/auth/kilo-token-signing') as {
      generateCloudAgentWorkflowToken: typeof generateCloudAgentWorkflowToken;
      TOKEN_EXPIRY: typeof TOKEN_EXPIRY;
    };
    const { verifyKiloTokenForResource: verifyForResource } = jest.requireActual(
      '@kilocode/worker-utils/kilo-token-policy'
    ) as { verifyKiloTokenForResource: typeof verifyKiloTokenForResource };
    const secret = getEnvVariable('NEXTAUTH_SECRET');

    const pepperedUser = { ...user, api_token_pepper: 'webhook-trigger-pepper' } as User;
    const token = await tokens.generateCloudAgentWorkflowToken(pepperedUser, {
      tokenSource: 'webhook-trigger',
      expiresIn: tokens.TOKEN_EXPIRY.oneHour,
    });
    await expect(
      verifyForResource(token, secret, {
        audience: CLOUD_AGENT_NEXT_AUDIENCE,
        mode: 'allow-legacy',
      })
    ).resolves.toMatchObject({
      kiloUserId: user.id,
      tokenSource: 'webhook-trigger',
      runtimeAdmission: { source: 'automation' },
    });
    const claims = jwt.decode(token) as unknown as {
      aud: string;
      tokenPurpose: string;
      credentialExchange: boolean;
      iat: number;
      exp: number;
    };
    expect(claims.aud).toBe(CLOUD_AGENT_NEXT_AUDIENCE);
    expect(claims.tokenPurpose).toBe('internal-service');
    expect(claims.credentialExchange).toBe(false);
    expect(claims.exp - claims.iat).toBe(3600);
  });

  it.each(['webhook', 'scheduled'] as const)(
    'rejects the retired isolated-standard allocation on %s triggers without a picker option',
    async activationMode => {
      const organizationId = '00000000-0000-4000-8000-000000000003';
      mockEnsureOrganizationAccess.mockResolvedValue('member');
      mockGetSandboxSelectionOptions.mockResolvedValue({ enabled: true, options: [] });
      await expect(
        createCaller({ user }).create({
          ...createInput,
          organizationId,
          activationMode,
          ...(activationMode === 'scheduled' ? { cronExpression: '* * * * *' } : {}),
          sandboxAllocation: 'isolated-standard',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
    }
  );

  it.each(['webhook', 'scheduled'] as const)(
    'allows an enrolled organization member to retain the cloudflare-single alias on %s triggers when its native size is offered',
    async activationMode => {
      const sandboxAllocation = 'cloudflare-single';
      const organizationId = '00000000-0000-4000-8000-000000000003';
      mockEnsureOrganizationAccess.mockResolvedValue('member');
      mockGetSandboxSelectionOptions.mockResolvedValue({
        enabled: true,
        options: [
          { allocation: getSandboxAllocationRequest(CLOUDFLARE_SANDBOX_SMALL_NATIVE_ALLOCATION) },
        ],
      });
      await createCaller({ user }).create({
        ...createInput,
        organizationId,
        activationMode,
        ...(activationMode === 'scheduled' ? { cronExpression: '* * * * *' } : {}),
        sandboxAllocation,
      });
      expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
        undefined,
        organizationId,
        'trigger-id',
        expect.objectContaining({ sandboxAllocation })
      );

      mockSelectWhere.mockResolvedValueOnce([
        {
          id: '00000000-0000-4000-8000-000000000002',
          activation_mode: activationMode,
          target_type: 'cloud_agent',
        },
      ]);
      await createCaller({ user }).update({
        triggerId: 'trigger-id',
        organizationId,
        sandboxAllocation,
      });
      expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
        undefined,
        organizationId,
        'trigger-id',
        expect.objectContaining({ sandboxAllocation })
      );
    }
  );

  it('allows a create allocation that the Worker offers for the repository', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockGetSandboxSelectionOptions.mockResolvedValueOnce({
      enabled: true,
      options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g') }],
    });

    await createCaller({ user }).create({
      ...createInput,
      organizationId,
      sandboxAllocation: 'aws-ec2-4g',
    });

    expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({
      kilocodeOrganizationId: organizationId,
      repositoryType: 'github',
      repositoryFullName: 'owner/repo',
    });
    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      expect.objectContaining({ sandboxAllocation: 'aws-ec2-4g' })
    );
  });

  it('uses the stored repository for update allocation capabilities', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockSelectWhere.mockResolvedValueOnce([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        github_repo: 'owner/stored-repo',
      },
    ]);
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: true,
      config: { ...triggerConfig, githubRepo: 'owner/stored-repo' },
    });
    mockGetSandboxSelectionOptions.mockResolvedValueOnce({
      enabled: true,
      options: [{ allocation: getSandboxAllocationRequest('aws-ec2-8g') }],
    });

    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      organizationId,
      sandboxAllocation: 'aws-ec2-8g',
    });

    expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({
      kilocodeOrganizationId: organizationId,
      repositoryType: 'github',
      repositoryFullName: 'owner/stored-repo',
    });
    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      expect.objectContaining({ sandboxAllocation: 'aws-ec2-8g' })
    );
  });

  it.each([
    { unavailableReason: 'AWS compute is not connected' },
    { repositoryUnavailableReason: 'This allocation does not support the repository' },
  ])('rejects an unavailable allocation option %j before writes', async reasons => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockGetSandboxSelectionOptions.mockResolvedValueOnce({
      enabled: true,
      options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g'), ...reasons }],
    });

    await expect(
      createCaller({ user }).create({
        ...createInput,
        organizationId,
        sandboxAllocation: 'aws-ec2-4g',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: Object.values(reasons)[0],
    });
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it.each(['cloudflare-shared', 'vercel-small'] as const)(
    'rejects an allocation the Worker does not offer before writes: %s',
    async sandboxAllocation => {
      const organizationId = '00000000-0000-4000-8000-000000000003';
      mockGetSandboxSelectionOptions.mockResolvedValueOnce({ enabled: true, options: [] });

      await expect(
        createCaller({ user }).create({
          ...createInput,
          organizationId,
          sandboxAllocation,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockDbInsert).not.toHaveBeenCalled();
      expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
    }
  );

  it('rejects an explicit allocation when the organization does not exist', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockSelectWhere.mockResolvedValueOnce([]);

    await expect(
      createCaller({ user }).create({
        ...createInput,
        organizationId,
        sandboxAllocation: 'cloudflare-shared',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('rejects a personal explicit allocation before requesting capabilities', async () => {
    await expect(
      createCaller({ user }).create({
        ...createInput,
        sandboxAllocation: 'cloudflare-shared',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it.each([
    { activationMode: 'webhook', organizationId: undefined },
    { activationMode: 'scheduled', organizationId: '00000000-0000-4000-8000-000000000003' },
  ] as const)(
    'allows a non-admin to clear and preserve omission for $activationMode triggers',
    async ({ activationMode, organizationId }) => {
      mockSelectWhere.mockResolvedValueOnce([
        {
          id: '00000000-0000-4000-8000-000000000002',
          activation_mode: activationMode,
          target_type: 'cloud_agent',
        },
      ]);
      await createCaller({ user }).update({
        triggerId: 'trigger-id',
        ...(organizationId ? { organizationId } : {}),
        sandboxAllocation: null,
      });
      expect(mockUpdateWorkerTrigger).toHaveBeenLastCalledWith(
        organizationId ? undefined : 'user-1',
        organizationId,
        'trigger-id',
        expect.objectContaining({ sandboxAllocation: null })
      );

      await createCaller({ user }).update({
        triggerId: 'trigger-id',
        ...(organizationId ? { organizationId } : {}),
        isActive: false,
      });
      expect(mockUpdateWorkerTrigger).toHaveBeenLastCalledWith(
        organizationId ? undefined : 'user-1',
        organizationId,
        'trigger-id',
        expect.objectContaining({ sandboxAllocation: undefined })
      );
      expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    }
  );

  it.each([
    { activationMode: 'webhook', is_admin: false },
    { activationMode: 'webhook', is_admin: true },
    { activationMode: 'scheduled', is_admin: false },
    { activationMode: 'scheduled', is_admin: true },
  ] as const)(
    'rejects unenrolled Dedicated Standard $activationMode triggers for is_admin=$is_admin before writes',
    async ({ activationMode, is_admin }) => {
      const caller = createCaller({ user: { ...user, is_admin } });
      for (const organizationId of [undefined, '00000000-0000-4000-8000-000000000003']) {
        await expect(
          caller.create({
            ...createInput,
            organizationId,
            activationMode,
            ...(activationMode === 'scheduled' ? { cronExpression: '* * * * *' } : {}),
            sandboxAllocation: 'isolated-standard',
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          caller.update({
            triggerId: 'trigger-id',
            organizationId,
            sandboxAllocation: 'isolated-standard',
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }
      expect(mockDbInsert).not.toHaveBeenCalled();
      expect(mockDbUpdate).not.toHaveBeenCalled();
      expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
      expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    }
  );

  it('fails closed before writes when Worker capabilities are unavailable', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockGetSandboxSelectionOptions.mockRejectedValue(new Error('Capabilities unavailable'));
    const caller = createCaller({ user });
    await expect(
      caller.create({ ...createInput, organizationId, sandboxAllocation: 'isolated-standard' })
    ).rejects.toThrow('Capabilities unavailable');
    await expect(
      caller.update({
        triggerId: 'trigger-id',
        organizationId,
        sandboxAllocation: 'isolated-standard',
      })
    ).rejects.toThrow('Capabilities unavailable');
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });

  it.each([null, 'isolated-standard'] as const)(
    'rejects stored KiloClaw allocation update %s even with a forged cloud-agent target',
    async sandboxAllocation => {
      mockSelectWhere.mockResolvedValueOnce([
        {
          id: '00000000-0000-4000-8000-000000000002',
          activation_mode: 'webhook',
          target_type: 'kiloclaw_chat',
        },
      ]);
      mockGetWorkerTrigger.mockResolvedValueOnce({
        found: true,
        config: { ...triggerConfig, targetType: 'kiloclaw_chat' },
      });
      const forgedInput = { triggerId: 'trigger-id', sandboxAllocation, targetType: 'cloud_agent' };
      await expect(
        createCaller({ user: { ...user, is_admin: true } }).update(forgedInput)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    }
  );

  it('returns not found for an unknown trigger before contacting the worker', async () => {
    mockSelectWhere.mockResolvedValueOnce([]);
    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        sandboxAllocation: 'isolated-standard',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('projects authoritative worker config into the PostgreSQL registry row on create and update', async () => {
    const projected = {
      ...triggerConfig,
      githubRepo: 'worker/repo',
      isActive: false,
      profileId: null,
      cronExpression: null,
      cronTimezone: 'UTC',
    };
    const expectedProjection = {
      target_type: 'cloud_agent',
      cloud_agent_session_id: null,
      kiloclaw_instance_id: null,
      activation_mode: 'webhook',
      cron_expression: null,
      cron_timezone: 'UTC',
      github_repo: 'worker/repo',
      is_active: false,
      profile_id: null,
      updated_at: expect.any(String),
    };
    mockCreateWorkerTrigger.mockResolvedValueOnce({
      success: true,
      inboundUrl: 'https://inbound',
      config: projected,
    });
    await createCaller({ user }).create(createInput);
    expect(mockDbUpdateSet).toHaveBeenLastCalledWith(expect.objectContaining(expectedProjection));

    mockGetWorkerTrigger.mockResolvedValueOnce({ found: true, config: triggerConfig });
    mockUpdateWorkerTrigger.mockResolvedValueOnce({ success: true, config: projected });
    await createCaller({ user }).update({ triggerId: 'trigger-id', promptTemplate: 'Updated' });
    expect(mockDbUpdateSet).toHaveBeenLastCalledWith(expect.objectContaining(expectedProjection));
  });

  it('cleans up and returns NOT_FOUND when a create fallback read confirms the worker trigger is missing', async () => {
    mockCreateWorkerTrigger.mockResolvedValueOnce({ success: true, inboundUrl: 'https://inbound' });
    mockGetWorkerTrigger.mockResolvedValueOnce({ found: false });

    await expect(createCaller({ user }).create(createInput)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(mockDbDelete).toHaveBeenCalledTimes(1);
  });

  it('cleans up and returns NOT_FOUND when an update fallback read confirms the worker trigger is missing', async () => {
    mockGetWorkerTrigger
      .mockResolvedValueOnce({ found: true, config: triggerConfig })
      .mockResolvedValueOnce({ found: false });
    mockUpdateWorkerTrigger.mockResolvedValueOnce({ success: true });

    await expect(
      createCaller({ user }).update({ triggerId: 'trigger-id', promptTemplate: 'Updated' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDbDelete).toHaveBeenCalledTimes(1);
  });

  it('validates updates against live worker config rather than the PostgreSQL projection', async () => {
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: true,
      config: { ...triggerConfig, targetType: 'kiloclaw_chat' },
    });
    await expect(
      createCaller({ user }).update({
        triggerId: 'trigger-id',
        sandboxAllocation: 'isolated-standard',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });
});

describe('webhook trigger environment selection', () => {
  const organizationId = '00000000-0000-4000-8000-000000000003';
  const environmentId = '00000000-0000-4000-8000-000000000006';
  const triggerRow = {
    id: '00000000-0000-4000-8000-000000000002',
    activation_mode: 'webhook',
    target_type: 'cloud_agent' as const,
    github_repo: 'owner/repo',
  };

  function environmentRow(repoFullName = 'owner/repo') {
    return {
      id: environmentId,
      name: 'Trigger environment',
      platform: 'github',
      repo_full_name: repoFullName,
      gitlab_clone_url: null,
      bitbucket_workspace_uuid: null,
      bitbucket_repository_uuid: null,
      repositories: null,
      commands: [],
      start_commands: [],
      configuration_revision: 1,
      sandbox_allocation: null,
      egress_mode: null,
      egress_allowlist: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
  }

  async function environmentQueries() {
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    return mockSelectWhere.mock.calls
      .map(([condition]) => condition)
      .filter((condition): condition is SQL => condition !== undefined)
      .map(condition => dialect.sqlToQuery(condition))
      .filter(query => query.sql.includes('cloud_agent_environments'));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([triggerRow]);
    mockCreateWorkerTrigger.mockResolvedValue({
      success: true,
      inboundUrl: 'https://inbound',
      config: triggerConfig,
    });
    mockGetWorkerTrigger.mockResolvedValue({ found: true, config: triggerConfig });
    mockUpdateWorkerTrigger.mockResolvedValue({ success: true, config: triggerConfig });
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetSandboxSelectionOptions.mockResolvedValue({ enabled: false, options: [] });
  });

  it('accepts nullable UUID environment IDs and rejects malformed values', () => {
    for (const value of [environmentId, null]) {
      expect(
        WebhookTriggerCreateInput.safeParse({ ...createInput, environmentId: value }).success
      ).toBe(true);
      expect(
        WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id', environmentId: value })
          .success
      ).toBe(true);
    }
    expect(
      WebhookTriggerCreateInput.safeParse({ ...createInput, environmentId: 'invalid' }).success
    ).toBe(false);
    expect(
      WebhookTriggerUpdateInput.safeParse({ triggerId: 'trigger-id', environmentId: 'invalid' })
        .success
    ).toBe(false);
  });

  it.each(['cloud_agent_chat', 'kiloclaw_chat'] as const)(
    'rejects skip-if-running on create and update for %s',
    async targetType => {
      const target =
        targetType === 'cloud_agent_chat'
          ? ({
              targetType,
              cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000003',
            } as const)
          : { targetType, kiloclawInstanceId: '00000000-0000-4000-8000-000000000004' };
      const caller = createCaller({ user });
      await expect(
        caller.create({
          triggerId: 'trigger-id',
          mode: 'code',
          model: 'model',
          promptTemplate: 'Run task',
          ...target,
          skipIfRunning: true,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('new Cloud Agent run'),
      });
      expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();

      mockSelectWhere.mockResolvedValue([{ ...triggerRow, target_type: targetType }]);
      mockGetWorkerTrigger.mockResolvedValue({
        found: true,
        config: { ...triggerConfig, targetType },
      });
      await expect(
        caller.update({ triggerId: 'trigger-id', skipIfRunning: true })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('new Cloud Agent run'),
      });
      expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    }
  );

  it('rejects a configured environment for KiloClaw Chat creates', () => {
    const result = WebhookTriggerCreateInput.safeParse({
      triggerId: 'trigger-id',
      targetType: 'kiloclaw_chat',
      kiloclawInstanceId: environmentId,
      promptTemplate: 'Run task',
      environmentId,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['environmentId']);
    expect(
      WebhookTriggerCreateInput.safeParse({
        triggerId: 'trigger-id',
        targetType: 'kiloclaw_chat',
        kiloclawInstanceId: environmentId,
        promptTemplate: 'Run task',
        environmentId: null,
      }).success
    ).toBe(true);
  });

  it('validates personal environment ownership and the selected repository before creating', async () => {
    mockSelectWhere.mockResolvedValue([environmentRow()]);

    await createCaller({ user }).create({
      ...createInput,
      profileId: undefined,
      environmentId,
    });

    const [environmentQuery] = await environmentQueries();
    expect(environmentQuery?.sql).toContain('owned_by_user_id');
    expect(environmentQuery?.params).toContain(user.id);
    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ environmentId })
    );
  });

  it('retains organization environment ownership when creating a creator-run trigger', async () => {
    mockSelectWhere.mockResolvedValue([environmentRow()]);

    await createCaller({ user }).create({
      ...createInput,
      profileId: undefined,
      organizationId,
      runAsCreator: true,
      environmentId,
      webhookAuth: { header: 'x-secret', secret: creatorSecret },
    });

    const [environmentQuery] = await environmentQueries();
    expect(environmentQuery?.sql).toContain('owned_by_organization_id');
    expect(environmentQuery?.params).toContain(organizationId);
    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      expect.objectContaining({ environmentId, executionUserId: user.id })
    );
  });

  it('accepts a V2 environment that contains the selected repository', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        ...environmentRow(),
        platform: null,
        repo_full_name: null,
        repositories: [{ platform: 'github', repoFullName: 'owner/repo' }],
      },
    ]);

    await createCaller({ user }).create({
      ...createInput,
      profileId: undefined,
      environmentId,
    });

    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ environmentId })
    );
  });

  it('rejects an environment owned elsewhere', async () => {
    mockSelectWhere.mockResolvedValue([]);

    await expect(
      createCaller({ user }).create({ ...createInput, profileId: undefined, environmentId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('rejects an environment that does not contain the selected repository', async () => {
    mockSelectWhere.mockResolvedValue([environmentRow('owner/other')]);

    await expect(
      createCaller({ user }).create({ ...createInput, profileId: undefined, environmentId })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Environment does not include the selected repository',
    });
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('validates and forwards an environment update using the stored repository', async () => {
    mockSelectWhere.mockResolvedValue([environmentRow()]);
    mockSelectWhere.mockResolvedValueOnce([triggerRow]);

    await createCaller({ user }).update({ triggerId: 'trigger-id', environmentId });

    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ environmentId })
    );
  });

  it('retains organization environment ownership when updating a creator-run trigger', async () => {
    mockSelectWhere.mockResolvedValue([environmentRow()]);
    mockSelectWhere.mockResolvedValueOnce([triggerRow]);
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: user.id, webhookAuthConfigured: true },
    });

    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      organizationId,
      environmentId,
    });

    const [environmentQuery] = await environmentQueries();
    expect(environmentQuery?.sql).toContain('owned_by_organization_id');
    expect(environmentQuery?.params).toContain(organizationId);
  });

  it('forwards environment clearing and preserves omission on update', async () => {
    await createCaller({ user }).update({ triggerId: 'trigger-id', environmentId: null });
    expect(mockUpdateWorkerTrigger).toHaveBeenLastCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ environmentId: null })
    );

    await createCaller({ user }).update({ triggerId: 'trigger-id', promptTemplate: 'Updated' });
    expect(mockUpdateWorkerTrigger).toHaveBeenLastCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ environmentId: undefined })
    );
  });

  it('rejects an environment that omits the stored repository on update', async () => {
    mockSelectWhere.mockResolvedValue([environmentRow('owner/other')]);
    mockSelectWhere.mockResolvedValueOnce([triggerRow]);

    await expect(
      createCaller({ user }).update({ triggerId: 'trigger-id', environmentId })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Environment does not include the selected repository',
    });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('accepts a null environment update for stored KiloClaw Chat triggers', async () => {
    mockSelectWhere.mockResolvedValue([{ ...triggerRow, target_type: 'kiloclaw_chat' }]);

    await createCaller({ user }).update({ triggerId: 'trigger-id', environmentId: null });

    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ environmentId: null })
    );
  });

  it('rejects an environment selection for stored KiloClaw Chat triggers', async () => {
    mockSelectWhere.mockResolvedValue([{ ...triggerRow, target_type: 'kiloclaw_chat' }]);
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, targetType: 'kiloclaw_chat' },
    });

    await expect(
      createCaller({ user }).update({ triggerId: 'trigger-id', environmentId })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });
});

describe('scheduled trigger invocation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'scheduled',
        target_type: 'cloud_agent',
      },
    ]);
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetWorkerTrigger.mockResolvedValue({ found: true, config: triggerConfig });
    mockInvokeWorkerScheduledTrigger.mockResolvedValue({
      success: true,
      requestId: '00000000-0000-4000-8000-000000000005',
    });
  });

  it('allows only the creator to run a creator-run organization trigger', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: 'another-user' },
    });
    await expect(
      createCaller({ user }).invoke({ triggerId: 'trigger-id', organizationId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockInvokeWorkerScheduledTrigger).not.toHaveBeenCalled();

    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: user.id },
    });
    await expect(
      createCaller({ user }).invoke({ triggerId: 'trigger-id', organizationId })
    ).resolves.toEqual({ requestId: '00000000-0000-4000-8000-000000000005' });
  });

  it('fails closed when the organization trigger execution identity cannot be read', async () => {
    mockGetWorkerTrigger.mockResolvedValue({ found: 'error', error: 'Unavailable', status: 503 });
    await expect(
      createCaller({ user }).invoke({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000003',
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(mockInvokeWorkerScheduledTrigger).not.toHaveBeenCalled();
  });

  it('invokes an owned personal trigger using the authenticated user namespace', async () => {
    await expect(createCaller({ user }).invoke({ triggerId: 'trigger-id' })).resolves.toEqual({
      requestId: '00000000-0000-4000-8000-000000000005',
    });

    expect(mockInvokeWorkerScheduledTrigger).toHaveBeenCalledWith(
      'user-1',
      undefined,
      'trigger-id'
    );
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
  });

  it('allows organization owners, admins, and members to invoke owned organization triggers', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    for (const role of ['owner', 'admin', 'member'] as const) {
      mockEnsureOrganizationAccess.mockResolvedValueOnce(role);
      await createCaller({ user }).invoke({ triggerId: 'trigger-id', organizationId });
    }

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), organizationId, [
      'owner',
      'admin',
      'member',
    ]);
    expect(mockInvokeWorkerScheduledTrigger).toHaveBeenLastCalledWith(
      undefined,
      organizationId,
      'trigger-id'
    );
  });

  it('rejects missing and cross-scope triggers before contacting the worker', async () => {
    mockSelectWhere.mockResolvedValueOnce([]);
    await expect(createCaller({ user }).invoke({ triggerId: 'trigger-id' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    mockSelectWhere.mockResolvedValueOnce([]);
    await expect(
      createCaller({ user }).invoke({
        triggerId: 'trigger-id',
        organizationId: '00000000-0000-4000-8000-000000000003',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockInvokeWorkerScheduledTrigger).not.toHaveBeenCalled();
  });

  it('rejects unauthorized organizations before checking ownership or contacting the worker', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockEnsureOrganizationAccess.mockRejectedValueOnce(new TRPCError({ code: 'UNAUTHORIZED' }));

    await expect(
      createCaller({ user }).invoke({ triggerId: 'trigger-id', organizationId })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockSelectWhere).not.toHaveBeenCalled();
    expect(mockInvokeWorkerScheduledTrigger).not.toHaveBeenCalled();
  });

  it('rejects forged fields without contacting the worker', async () => {
    await expect(
      createCaller({ user }).invoke({
        triggerId: 'trigger-id',
        targetType: 'cloud_agent',
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockInvokeWorkerScheduledTrigger).not.toHaveBeenCalled();
  });

  it.each([
    [404, 'NOT_FOUND'],
    [400, 'BAD_REQUEST'],
    [409, 'CONFLICT'],
    [429, 'TOO_MANY_REQUESTS'],
    [500, 'INTERNAL_SERVER_ERROR'],
    [502, 'INTERNAL_SERVER_ERROR'],
  ])('maps worker status %s to %s', async (status, code) => {
    mockInvokeWorkerScheduledTrigger.mockResolvedValueOnce({
      success: false,
      error: 'untrusted worker detail',
      status,
    });

    await expect(createCaller({ user }).invoke({ triggerId: 'trigger-id' })).rejects.toMatchObject({
      code,
    });
  });

  it('reports a run in progress distinctly from an inactive trigger', async () => {
    mockInvokeWorkerScheduledTrigger.mockResolvedValueOnce({
      success: false,
      error: 'Scheduled trigger invocation failed',
      status: 409,
      runInProgress: true,
    });

    await expect(createCaller({ user }).invoke({ triggerId: 'trigger-id' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'A previous run is still in progress',
    });
  });
});

describe('webhook trigger deletion authorization', () => {
  const organizationId = '00000000-0000-4000-8000-000000000003';
  const dbTriggerRow = {
    id: '00000000-0000-4000-8000-000000000002',
    activation_mode: 'webhook',
    target_type: 'cloud_agent',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([dbTriggerRow]);
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetWorkerTrigger.mockResolvedValue({ found: true, config: triggerConfig });
    mockDeleteWorkerTrigger.mockResolvedValue({ success: true });
  });

  it("rejects a regular member deleting another user's creator-run trigger", async () => {
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: 'another-user' },
    });

    await expect(
      createCaller({ user }).delete({ triggerId: 'trigger-id', organizationId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockDeleteWorkerTrigger).not.toHaveBeenCalled();
    expect(mockDbDelete).not.toHaveBeenCalled();
  });

  it('allows the creator and organization owners/admins to delete a creator-run trigger', async () => {
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: 'another-user' },
    });

    for (const role of ['owner', 'admin'] as const) {
      mockEnsureOrganizationAccess.mockResolvedValueOnce(role);
      await expect(
        createCaller({ user }).delete({ triggerId: 'trigger-id', organizationId })
      ).resolves.toEqual({ success: true });
    }

    mockEnsureOrganizationAccess.mockResolvedValueOnce('member');
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: user.id },
    });
    await expect(
      createCaller({ user }).delete({ triggerId: 'trigger-id', organizationId })
    ).resolves.toEqual({ success: true });

    expect(mockDeleteWorkerTrigger).toHaveBeenCalledTimes(3);
    expect(mockDbDelete).toHaveBeenCalledTimes(3);
  });

  it('allows members to delete bot-run organization triggers and owners to delete personal triggers', async () => {
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: null },
    });

    await expect(
      createCaller({ user }).delete({ triggerId: 'trigger-id', organizationId })
    ).resolves.toEqual({ success: true });
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(undefined, organizationId, 'trigger-id');

    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([dbTriggerRow]);
    mockDeleteWorkerTrigger.mockResolvedValue({ success: true });

    await expect(createCaller({ user }).delete({ triggerId: 'trigger-id' })).resolves.toEqual({
      success: true,
    });
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
    expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith('user-1', undefined, 'trigger-id');
    expect(mockDbDelete).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the execution identity lookup errors', async () => {
    mockGetWorkerTrigger.mockResolvedValue({ found: 'error', error: 'Unavailable', status: 503 });

    await expect(
      createCaller({ user }).delete({ triggerId: 'trigger-id', organizationId })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

    expect(mockDeleteWorkerTrigger).not.toHaveBeenCalled();
    expect(mockDbDelete).not.toHaveBeenCalled();
  });

  it('cleans up the orphan database row without calling the worker when the trigger is missing', async () => {
    mockGetWorkerTrigger.mockResolvedValue({ found: false });

    await expect(
      createCaller({ user }).delete({ triggerId: 'trigger-id', organizationId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(mockDeleteWorkerTrigger).not.toHaveBeenCalled();
    expect(mockDbDelete).toHaveBeenCalledTimes(1);
  });
});

describe('webhook trigger request listing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    invalidateCloudAgentSessionIdCache();
    mockSelectV1Sessions.mockReset();
    mockSelectV1Sessions.mockResolvedValue([]);
    mockSelectV2Sessions.mockReset();
    mockSelectV2Sessions.mockResolvedValue([]);
    mockSelectWhere.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000002',
        activation_mode: 'webhook',
        target_type: 'cloud_agent',
        updated_at: '2026-01-01 00:00:00.123456+00',
      },
    ]);
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListWorkerRequests.mockResolvedValue({ success: true, requests: [] });
    mockListWorkerRequestSummaries.mockResolvedValue({ success: true, requests: [] });
  });

  it('returns captured requests for a paused trigger without changing the trigger record', async () => {
    await expect(createCaller({ user }).listRequests({ triggerId: 'trigger-id' })).resolves.toEqual(
      []
    );

    expect(mockListWorkerRequests).toHaveBeenCalledWith('user-1', undefined, 'trigger-id', 50);
    expect(mockDbDelete).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
  });

  it("refuses an organization member the captured requests of another user's trigger", async () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: { ...triggerConfig, executionUserId: 'another-user' },
    });
    await expect(
      createCaller({ user }).listRequests({ triggerId: 'trigger-id', organizationId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockListWorkerRequests).not.toHaveBeenCalled();

    for (const executionUserId of [user.id, null]) {
      mockGetWorkerTrigger.mockResolvedValue({
        found: true,
        config: { ...triggerConfig, executionUserId },
      });
      await expect(
        createCaller({ user }).listRequests({ triggerId: 'trigger-id', organizationId })
      ).resolves.toEqual([]);
    }
  });

  it('does not delete the PostgreSQL record when the worker reports a missing trigger', async () => {
    mockListWorkerRequests.mockResolvedValueOnce({
      success: false,
      error: 'Trigger not found',
      status: 404,
      isNotFound: true,
    });

    await expect(
      createCaller({ user }).listRequests({ triggerId: 'trigger-id' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(mockDbDelete).not.toHaveBeenCalled();
  });

  const capturedRequest = (cloudAgentSessionId: string) => ({
    id: crypto.randomUUID(),
    timestamp: '2026-01-01T00:00:00.000Z',
    method: 'POST',
    path: '/',
    queryString: null,
    headers: {},
    body: '',
    contentType: null,
    sourceIp: null,
    startedAt: null,
    completedAt: null,
    processStatus: 'success' as const,
    cloudAgentSessionId,
    errorMessage: null,
    triggerSource: 'webhook' as const,
  });

  it('resolves session ids from cli_sessions_v2 only by default', async () => {
    const bothId = crypto.randomUUID();
    const v1OnlyId = crypto.randomUUID();
    const v2SessionId = 'ses_2f0aa1c1c1c1c1c1c1c1c1c1c1';
    mockListWorkerRequests.mockResolvedValueOnce({
      success: true,
      requests: [capturedRequest(bothId), capturedRequest(v1OnlyId)],
    });
    mockSelectV2Sessions.mockResolvedValueOnce([
      { cloudAgentSessionId: bothId, sessionId: v2SessionId },
    ]);
    mockSelectV1Sessions.mockResolvedValueOnce([
      { cloudAgentSessionId: bothId, sessionId: crypto.randomUUID() },
      { cloudAgentSessionId: v1OnlyId, sessionId: crypto.randomUUID() },
    ]);

    const requests = await createCaller({ user }).listRequests({ triggerId: 'trigger-id' });

    expect(requests.map(r => r.kiloSessionId)).toEqual([v2SessionId, null]);
    expect(mockSelectV2Sessions).toHaveBeenCalledTimes(1);
    expect(mockSelectV1Sessions).not.toHaveBeenCalled();
  });

  it('resolves legacy v1 session ids when includeLegacySessionIds is set', async () => {
    const bothId = crypto.randomUUID();
    const v1OnlyId = crypto.randomUUID();
    const unresolvedId = crypto.randomUUID();
    const v1SessionIdForBoth = crypto.randomUUID();
    const v1SessionIdOnly = crypto.randomUUID();
    mockListWorkerRequests.mockResolvedValueOnce({
      success: true,
      requests: [capturedRequest(bothId), capturedRequest(v1OnlyId), capturedRequest(unresolvedId)],
    });
    mockSelectV1Sessions.mockResolvedValueOnce([
      { cloudAgentSessionId: bothId, sessionId: v1SessionIdForBoth },
      { cloudAgentSessionId: v1OnlyId, sessionId: v1SessionIdOnly },
    ]);
    mockSelectV2Sessions.mockResolvedValueOnce([]);

    const requests = await createCaller({ user }).listRequests({
      triggerId: 'trigger-id',
      includeLegacySessionIds: true,
    });

    expect(requests.map(r => r.kiloSessionId)).toEqual([v1SessionIdForBoth, v1SessionIdOnly, null]);
    expect(mockSelectV1Sessions).toHaveBeenCalledTimes(1);
    expect(mockSelectV2Sessions).toHaveBeenCalledTimes(1);
  });

  it('projects request summaries without raw headers, body, or request metadata', async () => {
    const cloudAgentSessionId = crypto.randomUUID();
    const sessionId = 'ses_2f0aa1c1c1c1c1c1c1c1c1c1c1';
    const request = {
      ...capturedRequest(cloudAgentSessionId),
      id: crypto.randomUUID(),
      queryString: 'signature=query-secret',
      headers: { authorization: 'header-secret', 'x-github-event': 'push' },
      body: JSON.stringify({ token: 'body-secret' }),
      contentType: 'application/json',
      sourceIp: '198.51.100.7',
    };
    mockListWorkerRequestSummaries.mockResolvedValueOnce({
      success: true,
      requests: [request],
    });
    mockSelectV2Sessions.mockResolvedValueOnce([{ cloudAgentSessionId, sessionId }]);

    const summaries = await createCaller({ user }).listRequestSummaries({
      triggerId: 'trigger-id',
    });

    expect(mockListWorkerRequestSummaries).toHaveBeenCalledWith(
      'user-1',
      undefined,
      'trigger-id',
      50
    );
    expect(mockListWorkerRequests).not.toHaveBeenCalled();
    expect(summaries).toEqual([
      {
        id: request.id,
        timestamp: request.timestamp,
        method: request.method,
        path: request.path,
        startedAt: null,
        completedAt: null,
        processStatus: 'success',
        cloudAgentSessionId,
        kiloSessionId: sessionId,
        errorMessage: null,
        triggerSource: 'webhook',
      },
    ]);
    const serialized = JSON.stringify(summaries);
    expect(serialized).not.toContain('header-secret');
    expect(serialized).not.toContain('body-secret');
    expect(serialized).not.toContain('query-secret');
    expect(serialized).not.toContain('198.51.100.7');
  });

  it('deduplicates and caches positive session resolutions without caching misses', async () => {
    const resolvedId = crypto.randomUUID();
    const pendingId = crypto.randomUUID();
    const sessionId = 'ses_2f0aa1c1c1c1c1c1c1c1c1c1c1';
    mockListWorkerRequests.mockResolvedValue({
      success: true,
      requests: [
        capturedRequest(resolvedId),
        capturedRequest(resolvedId),
        capturedRequest(pendingId),
      ],
    });
    mockSelectV2Sessions
      .mockResolvedValueOnce([{ cloudAgentSessionId: resolvedId, sessionId }])
      .mockResolvedValueOnce([{ cloudAgentSessionId: pendingId, sessionId: 'ses_pending' }]);

    const first = await createCaller({ user }).listRequests({ triggerId: 'trigger-id' });
    expect(first.map(r => r.kiloSessionId)).toEqual([sessionId, sessionId, null]);
    expect(mockSelectV2Sessions).toHaveBeenCalledTimes(1);

    const second = await createCaller({ user }).listRequests({ triggerId: 'trigger-id' });
    expect(second.map(r => r.kiloSessionId)).toEqual([sessionId, sessionId, 'ses_pending']);
    expect(mockSelectV2Sessions).toHaveBeenCalledTimes(2);
  });

  it('loads a single request with headers and body on demand', async () => {
    const requestId = '00000000-0000-4000-8000-000000000009';
    const workerRequest = {
      ...capturedRequest(crypto.randomUUID()),
      id: requestId,
      headers: { authorization: 'header-secret' },
      body: '{"token":"body-secret"}',
    };
    mockGetWorkerRequestDetails.mockResolvedValueOnce({
      success: true,
      data: workerRequest,
      status: 200,
    });

    const details = await createCaller({ user }).getRequestDetails({
      triggerId: 'trigger-id',
      requestId,
    });

    expect(details).toEqual({ ...workerRequest, kiloSessionId: null });
    expect(mockGetWorkerRequestDetails).toHaveBeenCalledWith(
      'user-1',
      undefined,
      'trigger-id',
      requestId
    );
  });
});

describe('optional profiles and body validation', () => {
  const organizationId = '00000000-0000-4000-8000-000000000003';
  const bodySchema = {
    type: 'object' as const,
    properties: { event: { type: 'string' as const, enum: ['issue.opened', 'issue.closed'] } },
  };
  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([
      { id: 'trigger-row', activation_mode: 'webhook', target_type: 'cloud_agent' },
    ]);
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockCreateWorkerTrigger.mockResolvedValue({
      success: true,
      inboundUrl: 'https://inbound',
      config: triggerConfig,
    });
    mockGetWorkerTrigger.mockResolvedValue({ found: true, config: triggerConfig });
    mockUpdateWorkerTrigger.mockResolvedValue({ success: true, config: triggerConfig });
  });

  it.each([
    {},
    { organizationId },
    {
      organizationId,
      runAsCreator: true,
      webhookAuth: { header: 'x-secret', secret: creatorSecret },
    },
  ])('creates without an explicit profile: %j', async scope => {
    const input = { ...createInput, profileId: undefined, ...scope };
    expect(WebhookTriggerCreateInput.safeParse(input).success).toBe(true);
    await createCaller({ user }).create(input);
    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      scope.organizationId ? undefined : user.id,
      scope.organizationId,
      input.triggerId,
      expect.objectContaining({ profileId: undefined })
    );
  });

  it('preserves omitted profiles and forwards explicit null clearing', async () => {
    await createCaller({ user }).update({ triggerId: 'trigger-id', promptTemplate: 'Updated' });
    expect(mockUpdateWorkerTrigger).toHaveBeenLastCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ profileId: undefined })
    );
    await createCaller({ user }).update({ triggerId: 'trigger-id', profileId: null });
    expect(mockUpdateWorkerTrigger).toHaveBeenLastCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ profileId: null })
    );
    expect(mockSelectWhere).toHaveBeenCalledTimes(2);
  });

  it('preserves a saved creator profile when no new profile is selected', async () => {
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: {
        ...triggerConfig,
        executionUserId: user.id,
        profileId: createInput.profileId,
        webhookAuthConfigured: true,
      },
    });
    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      organizationId,
      promptTemplate: 'Updated',
    });
    expect(mockSelectWhere).toHaveBeenCalledTimes(1);
    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      undefined,
      organizationId,
      'trigger-id',
      expect.objectContaining({ profileId: undefined })
    );
  });

  it.each([false, true])(
    'scopes create profile ownership to the execution identity (creator=%s)',
    async creator => {
      await createCaller({ user }).create({
        ...createInput,
        organizationId,
        runAsCreator: creator,
        ...(creator ? { webhookAuth: { header: 'x-secret', secret: creatorSecret } } : {}),
      });
      const calls = mockSelectWhere.mock.calls;
      const query = calls[calls.length - 1]?.[0];
      const { PgDialect } = await import('drizzle-orm/pg-core');
      if (!query) throw new Error('Expected profile ownership condition');
      const rendered = new PgDialect().sqlToQuery(query);
      expect(rendered.sql).toContain(creator ? 'owned_by_user_id' : 'owned_by_organization_id');
      expect(rendered.params).toContain(creator ? user.id : organizationId);
    }
  );

  it.each([false, true])(
    'scopes updated profile ownership using saved execution identity (creator=%s)',
    async creator => {
      mockGetWorkerTrigger.mockResolvedValue({
        found: true,
        config: {
          ...triggerConfig,
          executionUserId: creator ? user.id : null,
          webhookAuthConfigured: creator,
        },
      });
      await createCaller({ user }).update({
        triggerId: 'trigger-id',
        organizationId,
        profileId: createInput.profileId,
      });
      const query = mockSelectWhere.mock.calls[1]?.[0];
      const { PgDialect } = await import('drizzle-orm/pg-core');
      if (!query) throw new Error('Expected profile ownership condition');
      const rendered = new PgDialect().sqlToQuery(query);
      expect(rendered.sql).toContain(creator ? 'owned_by_user_id' : 'owned_by_organization_id');
      expect(rendered.params).toContain(creator ? user.id : organizationId);
    }
  );

  it('rejects an inaccessible profile before worker mutation', async () => {
    mockSelectWhere
      .mockResolvedValueOnce([
        { id: 'trigger-row', activation_mode: 'webhook', target_type: 'cloud_agent' },
      ])
      .mockResolvedValueOnce([]);
    await expect(
      createCaller({ user }).update({ triggerId: 'trigger-id', profileId: createInput.profileId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
  });

  it('passes validated schema configuration and null clearing to the worker', async () => {
    await createCaller({ user }).create({ ...createInput, profileId: undefined, bodySchema });
    expect(mockCreateWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ bodySchema })
    );
    await createCaller({ user }).update({ triggerId: 'trigger-id', bodySchema: null });
    expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
      user.id,
      undefined,
      'trigger-id',
      expect.objectContaining({ bodySchema: null })
    );
  });

  it.each(['scheduled', 'kiloclaw_chat'])(
    'rejects schema configuration on %s triggers',
    async unsupported => {
      mockGetWorkerTrigger.mockResolvedValue({
        found: true,
        config: {
          ...triggerConfig,
          activationMode: unsupported === 'scheduled' ? 'scheduled' : 'webhook',
          targetType: unsupported === 'kiloclaw_chat' ? 'kiloclaw_chat' : 'cloud_agent',
        },
      });
      mockSelectWhere.mockResolvedValue([
        {
          id: 'trigger-row',
          activation_mode: unsupported === 'scheduled' ? 'scheduled' : 'webhook',
          target_type: unsupported === 'kiloclaw_chat' ? 'kiloclaw_chat' : 'cloud_agent',
        },
      ]);
      await expect(
        createCaller({ user }).update({ triggerId: 'trigger-id', bodySchema })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    }
  );
});

describe('webhook trigger list editability', () => {
  const organizationId = '00000000-0000-4000-8000-000000000003';
  const listRow = {
    id: '00000000-0000-4000-8000-000000000002',
    triggerId: 'trigger-id',
    targetType: 'cloud_agent',
    githubRepo: 'owner/repo',
    kiloclawInstanceId: null,
    isActive: true,
    activationMode: 'webhook',
    cronExpression: null,
    cronTimezone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([listRow]);
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({
      supported: true,
      executionUserIds: new Map([['trigger-id', null]]),
    });
    mockGetWorkerTrigger.mockResolvedValue({ found: true, config: triggerConfig });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('marks personal rows writable without any worker request', async () => {
    const rows = await createCaller({ user }).list({ withEditability: true });

    expect(rows).toEqual([
      expect.objectContaining({ canEdit: true, canEditReason: null, canRun: true }),
    ]);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).not.toHaveBeenCalled();
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
  });

  it('performs no worker request for empty organization lists', async () => {
    mockSelectWhere.mockResolvedValue([]);

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(rows).toEqual([]);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).not.toHaveBeenCalled();
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
  });

  it('performs no worker request for organization lists of only KiloClaw Chat triggers', async () => {
    mockSelectWhere.mockResolvedValue([{ ...listRow, targetType: 'kiloclaw_chat' }]);

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(rows).toEqual([
      expect.objectContaining({ canEdit: true, canEditReason: null, canRun: true }),
    ]);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).not.toHaveBeenCalled();
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
  });

  it('reads execution identities for multiple rows in one batched worker lookup', async () => {
    mockSelectWhere.mockResolvedValue([
      listRow,
      { ...listRow, id: '00000000-0000-4000-8000-000000000004', triggerId: 'other-trigger' },
    ]);
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({
      supported: true,
      executionUserIds: new Map([
        ['trigger-id', null],
        ['other-trigger', 'another-user'],
      ]),
    });

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(mockGetOrgWorkerTriggerExecutionUserIds).toHaveBeenCalledTimes(1);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).toHaveBeenCalledWith(organizationId, [
      'trigger-id',
      'other-trigger',
    ]);
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ canEdit: true, canEditReason: null, canRun: true });
    expect(rows[1]).toMatchObject({ canEdit: false, canEditReason: 'creator_run', canRun: false });
  });

  it('falls back to per-trigger worker reads for workers without the batch endpoint', async () => {
    mockSelectWhere.mockResolvedValue([
      listRow,
      { ...listRow, id: '00000000-0000-4000-8000-000000000004', triggerId: 'other-trigger' },
    ]);
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({ supported: false });
    mockGetWorkerTrigger
      .mockResolvedValueOnce({ found: true, config: { ...triggerConfig, executionUserId: null } })
      .mockResolvedValueOnce({
        found: true,
        config: { ...triggerConfig, executionUserId: 'another-user' },
      });

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(mockGetOrgWorkerTriggerExecutionUserIds).toHaveBeenCalledTimes(1);
    expect(mockGetWorkerTrigger).toHaveBeenCalledTimes(2);
    expect(rows[0]).toMatchObject({ canEdit: true, canEditReason: null, canRun: true });
    expect(rows[1]).toMatchObject({ canEdit: false, canEditReason: 'creator_run', canRun: false });
  });

  it('marks a personal row writable without reading the worker', async () => {
    const rows = await createCaller({ user }).list({});

    expect(rows).toEqual([
      expect.objectContaining({ canEdit: true, canEditReason: null, canRun: true }),
    ]);
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
  });

  it('reports unknown editability when the caller does not ask for it', async () => {
    const rows = await createCaller({ user }).list({ organizationId });

    expect(rows).toEqual([
      expect.objectContaining({ canEdit: null, canEditReason: null, canRun: null }),
    ]);
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
  });

  it("refuses another member's run-as-creator trigger and names the reason", async () => {
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({
      supported: true,
      executionUserIds: new Map([['trigger-id', 'another-user']]),
    });

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(rows).toEqual([
      expect.objectContaining({ canEdit: false, canEditReason: 'creator_run', canRun: false }),
    ]);
  });

  it('refuses owners and admins writing another members run-as-creator trigger', async () => {
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({
      supported: true,
      executionUserIds: new Map([['trigger-id', 'another-user']]),
    });
    for (const role of ['owner', 'admin'] as const) {
      mockEnsureOrganizationAccess.mockResolvedValueOnce(role);
      const rows = await createCaller({ user }).list({ organizationId, withEditability: true });
      expect(rows[0]).toMatchObject({
        canEdit: false,
        canEditReason: 'creator_run',
        canRun: false,
      });
    }
  });

  it('allows the creator to write their run-as-creator trigger', async () => {
    mockEnsureOrganizationAccess.mockResolvedValueOnce('member');
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({
      supported: true,
      executionUserIds: new Map([['trigger-id', user.id]]),
    });
    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });
    expect(rows[0]).toMatchObject({ canEdit: true, canEditReason: null, canRun: true });
  });

  it('refuses every row for a role outside the write roles', async () => {
    mockEnsureOrganizationAccess
      .mockRejectedValueOnce(new TRPCError({ code: 'UNAUTHORIZED' }))
      .mockResolvedValueOnce('billing_manager');

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(rows[0]).toMatchObject({ canEdit: false, canEditReason: 'role', canRun: false });
    expect(mockEnsureOrganizationAccess.mock.calls.map(call => call[2])).toEqual([
      ['owner', 'admin', 'member'],
      undefined,
    ]);
  });

  it('keeps child members writable when they also inherit a billing manager role', async () => {
    mockEnsureOrganizationAccess.mockImplementation(async (_ctx, _organizationId, roles) =>
      roles?.includes('member') ? 'member' : 'billing_manager'
    );

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(rows[0]).toMatchObject({ canEdit: true, canEditReason: null, canRun: true });
    expect(mockEnsureOrganizationAccess.mock.calls.map(call => call[2])).toEqual([
      ['owner', 'admin', 'member'],
    ]);
  });

  it('keeps a role-permitted row writable when the worker batch request fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockGetOrgWorkerTriggerExecutionUserIds.mockRejectedValue(new Error('fetch failed'));

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(rows[0]).toMatchObject({ canEdit: true, canEditReason: null, canRun: true });
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
  });

  it("keeps the rest of the list when one row's worker identity is missing", async () => {
    mockSelectWhere.mockResolvedValue([
      listRow,
      { ...listRow, id: '00000000-0000-4000-8000-000000000004', triggerId: 'other-trigger' },
    ]);
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({
      supported: true,
      executionUserIds: new Map([
        ['trigger-id', null],
        ['other-trigger', 'another-user'],
      ]),
    });

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ canEdit: true, canEditReason: null, canRun: true });
    expect(rows[1]).toMatchObject({ canEdit: false, canEditReason: 'creator_run', canRun: false });
  });

  it("keeps the rest of the list when a fallback row's worker read rejects", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSelectWhere.mockResolvedValue([
      listRow,
      { ...listRow, id: '00000000-0000-4000-8000-000000000004', triggerId: 'other-trigger' },
    ]);
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({ supported: false });
    mockGetWorkerTrigger.mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValueOnce({
      found: true,
      config: { ...triggerConfig, executionUserId: 'another-user' },
    });

    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ canEdit: true, canEditReason: null, canRun: true });
    expect(rows[1]).toMatchObject({ canEdit: false, canEditReason: 'creator_run', canRun: false });
  });
});

describe('webhook trigger list pagination', () => {
  const organizationId = '00000000-0000-4000-8000-000000000003';
  const cursorId = '00000000-0000-4000-8000-000000000010';
  const cursorTimestamp = '2026-01-01 00:00:00.123456+00';
  const cursor = encodeWebhookTriggerCursor({ createdAt: cursorTimestamp, id: cursorId });
  const cursorDate = new Date('2026-01-01T00:00:00.000Z');
  const listRow = {
    id: '00000000-0000-4000-8000-000000000002',
    triggerId: 'trigger-id',
    targetType: 'cloud_agent',
    githubRepo: 'owner/repo',
    kiloclawInstanceId: null,
    isActive: true,
    activationMode: 'webhook',
    cronExpression: null,
    cronTimezone: null,
    createdAt: cursorDate,
    updatedAt: cursorDate,
  };
  const nextRow = {
    ...listRow,
    id: '00000000-0000-4000-8000-000000000011',
    triggerId: 'next-trigger',
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([listRow]);
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({
      supported: true,
      executionUserIds: new Map([
        ['trigger-id', null],
        ['next-trigger', null],
      ]),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects limits and malformed cursors', async () => {
    const caller = createCaller({ user });
    await expect(caller.list({ limit: 0 })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(caller.list({ limit: 101 })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(caller.list({ cursor: 'not-a-cursor' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(caller.list({ cursor: `${cursorTimestamp}|not-a-uuid` })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockSelectWhere).not.toHaveBeenCalled();
  });

  it('keeps unpaginated callers on one owner-scoped select ordered by (created_at, id)', async () => {
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    const rows = await createCaller({ user }).list({ organizationId, withEditability: true });

    expect(rows).toEqual([expect.objectContaining({ triggerId: 'trigger-id' })]);
    expect(mockSelectWhere).toHaveBeenCalledTimes(1);
    expect(mockSelectLimit).not.toHaveBeenCalled();
    const where = dialect.sqlToQuery(mockSelectWhere.mock.calls[0]?.[0] as SQL);
    expect(where.sql).toContain('"organization_id" =');
    expect(where.params).toContain(organizationId);
    expect(
      mockSelectOrderBy.mock.calls.flatMap(args =>
        args.map(arg => dialect.sqlToQuery(arg as SQL).sql)
      )
    ).toEqual([
      '"cloud_agent_webhook_triggers"."created_at" asc',
      '"cloud_agent_webhook_triggers"."id" asc',
    ]);
  });

  it('limits the selected page and resolves editability only for returned rows', async () => {
    mockSelectWhere.mockResolvedValueOnce([nextRow]);
    const rows = await createCaller({ user }).list({
      organizationId,
      withEditability: true,
      limit: 25,
    });

    expect(rows).toEqual([expect.objectContaining({ triggerId: 'next-trigger' })]);
    expect(mockSelectWhere).toHaveBeenCalledTimes(1);
    expect(mockSelectLimit).toHaveBeenCalledTimes(1);
    expect(mockSelectLimit).toHaveBeenCalledWith(25);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).toHaveBeenCalledWith(organizationId, [
      'next-trigger',
    ]);
  });

  it('compares the immutable cursor keyset with owner scope and full timestamp precision', async () => {
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    mockSelectWhere.mockResolvedValueOnce([nextRow]);
    const rows = await createCaller({ user }).list({
      organizationId,
      withEditability: true,
      cursor,
      limit: 25,
    });

    expect(rows).toEqual([expect.objectContaining({ triggerId: 'next-trigger' })]);
    expect(mockSelectWhere).toHaveBeenCalledTimes(1);
    expect(mockSelectLimit).toHaveBeenCalledWith(25);
    const page = dialect.sqlToQuery(mockSelectWhere.mock.calls[0]?.[0] as SQL);
    // The cursor is a self-contained keyset snapshot, so no anchor subquery or
    // dependence on the anchor row still existing remains. Both tuple columns
    // and both decoded values are asserted so a single-column regression fails.
    expect(page.sql).not.toMatch(/\bselect\b/i);
    const tieBreak =
      /"cloud_agent_webhook_triggers"\."created_at",\s*"cloud_agent_webhook_triggers"\."id"\)\s*>\s*\(\$\d+::timestamptz,\s*\$\d+::uuid\)/;
    expect(page.sql).toMatch(tieBreak);
    expect(page.sql).toContain('"organization_id" =');
    expect(page.params).toEqual(
      expect.arrayContaining([organizationId, cursorTimestamp, cursorId])
    );
    expect(page.params.some(param => param instanceof Date)).toBe(false);
    expect(mockGetOrgWorkerTriggerExecutionUserIds).toHaveBeenCalledWith(organizationId, [
      'next-trigger',
    ]);
  });

  it('scopes a personal cursor comparison to the caller', async () => {
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    mockSelectWhere.mockResolvedValueOnce([nextRow]);
    const rows = await createCaller({ user }).list({ cursor, limit: 25 });

    expect(rows).toEqual([expect.objectContaining({ triggerId: 'next-trigger' })]);
    expect(mockSelectWhere).toHaveBeenCalledTimes(1);
    expect(mockSelectLimit).toHaveBeenCalledWith(25);
    const page = dialect.sqlToQuery(mockSelectWhere.mock.calls[0]?.[0] as SQL);
    expect(page.sql).not.toMatch(/\bselect\b/i);
    expect(page.sql).toMatch(
      /"cloud_agent_webhook_triggers"\."created_at",\s*"cloud_agent_webhook_triggers"\."id"\)\s*>\s*\(\$\d+::timestamptz,\s*\$\d+::uuid\)/
    );
    expect(page.sql).toContain('"user_id" =');
    expect(page.sql).toContain('"organization_id" is null');
    expect(page.params).toEqual(expect.arrayContaining([user.id, cursorTimestamp, cursorId]));
    expect(mockGetOrgWorkerTriggerExecutionUserIds).not.toHaveBeenCalled();
  });

  it('orders and compares newest-first when the caller requests descending pages', async () => {
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    mockSelectWhere.mockResolvedValueOnce([nextRow]);

    await createCaller({ user }).list({
      organizationId,
      withEditability: true,
      order: 'desc',
      cursor,
      limit: 25,
    });

    const page = dialect.sqlToQuery(mockSelectWhere.mock.calls[0]?.[0] as SQL);
    expect(page.sql).toMatch(
      /"cloud_agent_webhook_triggers"\."created_at",\s*"cloud_agent_webhook_triggers"\."id"\)\s*<\s*\(\$\d+::timestamptz,\s*\$\d+::uuid\)/
    );
    expect(
      mockSelectOrderBy.mock.calls.flatMap(args =>
        args.map(arg => dialect.sqlToQuery(arg as SQL).sql)
      )
    ).toEqual([
      '"cloud_agent_webhook_triggers"."created_at" desc',
      '"cloud_agent_webhook_triggers"."id" desc',
    ]);
  });
});

describe('webhookTriggersRouter signed organization scope', () => {
  const organizationId = '00000000-0000-4000-8000-000000000003';
  const otherOrganizationId = '00000000-0000-4000-8000-000000000004';
  const requestId = '00000000-0000-4000-8000-000000000005';

  type CredentialScope = {
    signedOrganizationId?: string;
    utsSignedOrganizationId?: string;
    utsPersonalScopeOnly?: true;
  };

  const cases: Array<{
    name: keyof typeof webhookTriggersRouterType._def.procedures;
    input: object;
    organizationInput: object;
  }> = [
    { name: 'listChatTargets', input: {}, organizationInput: { organizationId } },
    { name: 'capabilities', input: {}, organizationInput: { organizationId } },
    { name: 'list', input: {}, organizationInput: { organizationId } },
    {
      name: 'get',
      input: { triggerId: 'trigger-id' },
      organizationInput: { triggerId: 'trigger-id', organizationId },
    },
    {
      name: 'create',
      input: createInput,
      organizationInput: { ...createInput, organizationId },
    },
    {
      name: 'update',
      input: { triggerId: 'trigger-id', model: 'other-model' },
      organizationInput: { triggerId: 'trigger-id', model: 'other-model', organizationId },
    },
    {
      name: 'invoke',
      input: { triggerId: 'trigger-id' },
      organizationInput: { triggerId: 'trigger-id', organizationId },
    },
    {
      name: 'delete',
      input: { triggerId: 'trigger-id' },
      organizationInput: { triggerId: 'trigger-id', organizationId },
    },
    {
      name: 'getRequestLogs',
      input: { triggerId: 'trigger-id', requestId },
      organizationInput: { triggerId: 'trigger-id', requestId, organizationId },
    },
    {
      name: 'listRequests',
      input: { triggerId: 'trigger-id' },
      organizationInput: { triggerId: 'trigger-id', organizationId },
    },
    {
      name: 'listRequestSummaries',
      input: { triggerId: 'trigger-id' },
      organizationInput: { triggerId: 'trigger-id', organizationId },
    },
    {
      name: 'getRequestDetails',
      input: { triggerId: 'trigger-id', requestId },
      organizationInput: { triggerId: 'trigger-id', requestId, organizationId },
    },
  ];

  function callerFor(scope: CredentialScope) {
    return createCaller({ user, ...scope });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([]);
    mockEnsureOrganizationAccess.mockResolvedValue('member');
  });

  it('covers every procedure', () => {
    expect(Object.keys(webhookTriggersRouter._def.procedures).sort()).toEqual(
      cases.map(entry => entry.name).sort()
    );
  });

  it('refuses personal namespace access for organization-scoped credentials', async () => {
    for (const entry of cases) {
      for (const scope of [
        { signedOrganizationId: organizationId },
        { utsSignedOrganizationId: organizationId },
      ]) {
        await expect(
          (callerFor(scope) as unknown as Record<string, (input: object) => Promise<unknown>>)[
            entry.name
          ](entry.input)
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }
    }
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockSelectWhere).not.toHaveBeenCalled();
    expect(mockCreateWorkerTrigger).not.toHaveBeenCalled();
    expect(mockGetWorkerTrigger).not.toHaveBeenCalled();
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalled();
    expect(mockInvokeWorkerScheduledTrigger).not.toHaveBeenCalled();
    expect(mockListWorkerRequests).not.toHaveBeenCalled();
    expect(mockGetWebhookRequestLogs).not.toHaveBeenCalled();
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
    expect(mockDbDelete).not.toHaveBeenCalled();
  });

  it('refuses mismatched organizations and organization targets on personal-only credentials', async () => {
    for (const entry of cases) {
      await expect(
        (
          callerFor({ signedOrganizationId: organizationId }) as unknown as Record<
            string,
            (input: object) => Promise<unknown>
          >
        )[entry.name]({ ...entry.organizationInput, organizationId: otherOrganizationId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        (
          callerFor({ utsPersonalScopeOnly: true }) as unknown as Record<
            string,
            (input: object) => Promise<unknown>
          >
        )[entry.name](entry.organizationInput)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockSelectWhere).not.toHaveBeenCalled();
  });

  it('keeps matching organization and personal-only unscoped access', async () => {
    await expect(
      callerFor({ signedOrganizationId: organizationId }).list({ organizationId })
    ).resolves.toEqual([]);
    await expect(callerFor({ utsPersonalScopeOnly: true }).list({})).resolves.toEqual([]);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), organizationId, [
      'owner',
      'admin',
      'member',
    ]);
  });
});

describe('webhook trigger combined capabilities read', () => {
  const organizationId = '00000000-0000-4000-8000-000000000003';
  const dbTriggerRow = {
    id: '00000000-0000-4000-8000-000000000002',
    activation_mode: 'webhook',
    target_type: 'cloud_agent',
    github_repo: 'owner/repo',
    updated_at: '2026-01-01 00:00:00.123456+00',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([dbTriggerRow]);
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetWorkerTrigger.mockResolvedValue({ found: true, config: triggerConfig });
    mockGetSandboxSelectionOptions.mockResolvedValue({ enabled: true, options: [] });
  });

  async function flushUntil(predicate: () => boolean) {
    for (let attempt = 0; attempt < 50 && !predicate(); attempt++) {
      await Promise.resolve();
    }
  }

  it('overlaps capability resolution with the worker trigger read', async () => {
    let resolveWorker: (value: Awaited<ReturnType<typeof mockGetWorkerTrigger>>) => void = () =>
      undefined;
    mockGetWorkerTrigger.mockReturnValue(
      new Promise(resolve => {
        resolveWorker = resolve;
      })
    );
    let resolveCapabilities: (
      value: Awaited<ReturnType<typeof mockGetSandboxSelectionOptions>>
    ) => void = () => undefined;
    mockGetSandboxSelectionOptions.mockReturnValue(
      new Promise(resolve => {
        resolveCapabilities = resolve;
      })
    );

    const pending = createCaller({ user }).get({
      triggerId: 'trigger-id',
      organizationId,
      includeCapabilities: true,
    });
    await flushUntil(() => mockGetSandboxSelectionOptions.mock.calls.length > 0);
    expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({
      kilocodeOrganizationId: organizationId,
      repositoryType: 'github',
      repositoryFullName: 'owner/repo',
    });

    resolveWorker({ found: true, config: triggerConfig });
    resolveCapabilities({ enabled: true, options: [] });
    await expect(pending).resolves.toMatchObject({
      triggerId: 'trigger-id',
      canSetSandboxAllocation: true,
      sandboxSelection: { enabled: true, options: [] },
      capabilitiesError: false,
    });
  });

  it('degrades capability failures without failing the trigger read', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mockGetSandboxSelectionOptions.mockRejectedValueOnce(new Error('worker down'));
      await expect(
        createCaller({ user }).get({
          triggerId: 'trigger-id',
          organizationId,
          includeCapabilities: true,
        })
      ).resolves.toMatchObject({
        triggerId: 'trigger-id',
        canSetSandboxAllocation: false,
        sandboxSelection: undefined,
        capabilitiesError: true,
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it('skips capabilities when the viewer lacks a write role', async () => {
    mockEnsureOrganizationAccess
      .mockRejectedValueOnce(new TRPCError({ code: 'UNAUTHORIZED' }))
      .mockResolvedValueOnce('billing_manager');

    await expect(
      createCaller({ user }).get({
        triggerId: 'trigger-id',
        organizationId,
        includeCapabilities: true,
      })
    ).resolves.toMatchObject({
      canEdit: false,
      canSetSandboxAllocation: false,
      capabilitiesError: false,
    });
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
  });

  it('suppresses capabilities when a write-role viewer cannot edit the trigger', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mockGetWorkerTrigger.mockResolvedValue({
        found: true,
        config: { ...triggerConfig, executionUserId: 'another-user' },
      });
      mockGetSandboxSelectionOptions.mockRejectedValueOnce(new Error('worker down'));
      const result = await createCaller({ user }).get({
        triggerId: 'trigger-id',
        organizationId,
        includeCapabilities: true,
      });
      expect(result).toMatchObject({
        canEdit: false,
        canEditReason: 'creator_run',
        canSetSandboxAllocation: false,
        capabilitiesError: false,
      });
      expect(result.sandboxSelection).toBeUndefined();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('skips capabilities for personal and non-cloud_agent triggers', async () => {
    await createCaller({ user }).get({ triggerId: 'trigger-id', includeCapabilities: true });
    mockSelectWhere.mockResolvedValueOnce([{ ...dbTriggerRow, target_type: 'cloud_agent_chat' }]);
    await createCaller({ user }).get({
      triggerId: 'trigger-id',
      organizationId,
      includeCapabilities: true,
    });
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
  });

  it('keeps the response unchanged when includeCapabilities is omitted', async () => {
    const result = await createCaller({ user }).get({
      triggerId: 'trigger-id',
      organizationId,
      includeCapabilities: false,
    });
    expect(result).not.toHaveProperty('capabilitiesError');
    expect(result).not.toHaveProperty('canSetSandboxAllocation');
    expect(result).not.toHaveProperty('sandboxSelection');
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
  });
});

describe('canonical PostgreSQL trigger configuration', () => {
  const canonicalTriggerRow = {
    id: '00000000-0000-4000-8000-000000000002',
    activation_mode: 'webhook',
    target_type: 'cloud_agent',
    github_repo: 'owner/repo',
    profile_id: createInput.profileId,
    execution_user_id: null,
    is_active: true,
    cloud_agent_session_id: null,
    kiloclaw_instance_id: null,
    mode: 'canonical-mode',
    model: 'canonical-model',
    variant: 'high',
    sandbox_allocation: null,
    environment_id: null,
    prompt_template: 'Canonical prompt',
    body_schema: { type: 'object' },
    auto_commit: false,
    condense_on_complete: true,
    skip_if_running: true,
    webhook_auth_header: 'x-secret',
    webhook_auth_secret_hash: 'existing-hash',
    cron_expression: null,
    cron_timezone: 'UTC',
    updated_at: '2026-01-01 00:00:00.123456+00',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectWhere.mockResolvedValue([canonicalTriggerRow]);
    mockGetWorkerTrigger.mockResolvedValue({ found: true, config: triggerConfig });
    mockCreateWorkerTrigger.mockResolvedValue({
      success: true,
      inboundUrl: 'https://inbound',
      config: {
        ...triggerConfig,
        variant: 'high',
        bodySchema: { type: 'object' },
        autoCommit: false,
        condenseOnComplete: true,
        skipIfRunning: true,
        webhookAuthHeader: 'x-secret',
        webhookAuthConfigured: true,
      },
    });
    mockUpdateWorkerTrigger.mockResolvedValue({ success: true, config: triggerConfig });
  });

  it('persists the full configuration and hashed secret on create without overwriting the hash', async () => {
    await createCaller({ user }).create({
      ...createInput,
      variant: 'high',
      bodySchema: { type: 'object' },
      autoCommit: false,
      condenseOnComplete: true,
      skipIfRunning: true,
      webhookAuth: { header: ' X-Secret ', secret: creatorSecret },
    });

    const expectedHash = await sha256Hex(creatorSecret);
    expect(mockDbInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        execution_user_id: null,
        mode: 'code',
        model: 'model',
        variant: 'high',
        sandbox_allocation: null,
        environment_id: null,
        prompt_template: 'Run task',
        body_schema: { type: 'object' },
        auto_commit: false,
        condense_on_complete: true,
        skip_if_running: true,
        webhook_auth_header: 'x-secret',
        webhook_auth_secret_hash: expectedHash,
      })
    );

    const projection = mockDbUpdateSet.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(projection).toMatchObject({
      prompt_template: 'Run task',
      variant: 'high',
      body_schema: { type: 'object' },
      auto_commit: false,
      condense_on_complete: true,
      skip_if_running: true,
      webhook_auth_header: 'x-secret',
    });
    expect(projection).not.toHaveProperty('webhook_auth_secret_hash');
  });

  it('preserves the stored secret hash on header-only updates and never exposes it', async () => {
    mockUpdateWorkerTrigger.mockResolvedValueOnce({
      success: true,
      config: { ...triggerConfig, webhookAuthHeader: 'x-new-header', webhookAuthConfigured: true },
    });

    const result = await createCaller({ user }).update({
      triggerId: 'trigger-id',
      webhookAuth: { header: 'x-new-header' },
    });

    const projection = mockDbUpdateSet.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(projection).toMatchObject({ webhook_auth_header: 'x-new-header' });
    expect(projection).not.toHaveProperty('webhook_auth_secret_hash');
    expect(result).not.toHaveProperty('webhookAuthSecretHash');

    mockUpdateWorkerTrigger.mockResolvedValueOnce({
      success: true,
      config: {
        ...triggerConfig,
        webhookAuthHeader: 'x-new-header',
        webhookAuthConfigured: false,
      },
    });
    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      webhookAuth: { header: null, secret: null },
    });
    const clearedProjection = mockDbUpdateSet.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(clearedProjection).toHaveProperty('webhook_auth_secret_hash', null);
  });

  it('hashes a replacement secret when an update sets one', async () => {
    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      webhookAuth: { secret: creatorSecret },
    });

    const projection = mockDbUpdateSet.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(projection).toHaveProperty('webhook_auth_secret_hash', await sha256Hex(creatorSecret));
  });

  it('uses the Durable Object config for update fallback reads instead of the canonical overlay', async () => {
    mockGetWorkerTrigger
      .mockResolvedValueOnce({ found: true, config: triggerConfig })
      .mockResolvedValueOnce({
        found: true,
        config: {
          ...triggerConfig,
          promptTemplate: 'Fresh DO prompt',
          configGeneration: 2,
        },
      });
    mockUpdateWorkerTrigger.mockResolvedValueOnce({ success: true });

    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      promptTemplate: 'Updated prompt',
    });

    expect(mockGetWorkerTrigger).toHaveBeenLastCalledWith('user-1', undefined, 'trigger-id', {
      source: 'do',
    });
    const projection = mockDbUpdateSet.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(projection).toMatchObject({
      prompt_template: 'Fresh DO prompt',
      config_generation: 2,
    });
  });

  it('falls back to the worker config when the projected generation is stale', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ ...canonicalTriggerRow, config_generation: 1 }]);
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: true,
      config: {
        ...triggerConfig,
        promptTemplate: 'Fresh DO prompt',
        model: 'fresh-do-model',
        configGeneration: 2,
      },
    });

    const result = await createCaller({ user }).get({ triggerId: 'trigger-id' });

    expect(result).toMatchObject({
      promptTemplate: 'Fresh DO prompt',
      model: 'fresh-do-model',
    });
  });

  it('merges canonical PostgreSQL config with DO schedule fields and hides the secret hash', async () => {
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: true,
      config: {
        ...triggerConfig,
        promptTemplate: 'Stale DO prompt',
        mode: 'stale-do-mode',
        lastScheduledAt: '2026-01-01T00:00:00.000Z',
        nextScheduledAt: '2026-01-02T00:00:00.000Z',
        webhookAuthConfigured: false,
      },
    });

    const result = await createCaller({ user }).get({ triggerId: 'trigger-id' });

    expect(result).toMatchObject({
      promptTemplate: 'Canonical prompt',
      mode: 'canonical-mode',
      model: 'canonical-model',
      variant: 'high',
      bodySchema: { type: 'object' },
      autoCommit: false,
      condenseOnComplete: true,
      skipIfRunning: true,
      webhookAuthHeader: 'x-secret',
      webhookAuthConfigured: true,
      lastScheduledAt: '2026-01-01T00:00:00.000Z',
      nextScheduledAt: '2026-01-02T00:00:00.000Z',
    });
    expect(result).not.toHaveProperty('webhookAuthSecretHash');
  });

  it('falls back to the worker config for legacy rows with a null prompt_template', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      { ...canonicalTriggerRow, prompt_template: null, mode: 'ignored-mode' },
    ]);
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: true,
      config: { ...triggerConfig, promptTemplate: 'Worker prompt', mode: 'worker-mode' },
    });

    const result = await createCaller({ user }).get({ triggerId: 'trigger-id' });

    expect(result).toMatchObject({ promptTemplate: 'Worker prompt', mode: 'worker-mode' });
  });

  it('keeps a legacy row unpromoted when webhook auth is configured but the secret hash is unknown', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      {
        ...canonicalTriggerRow,
        prompt_template: null,
        webhook_auth_header: 'x-secret',
        webhook_auth_secret_hash: null,
      },
    ]);
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: true,
      config: {
        ...triggerConfig,
        model: 'stale-do-model',
        webhookAuthHeader: 'x-secret',
        webhookAuthConfigured: true,
      },
    });
    mockUpdateWorkerTrigger.mockResolvedValueOnce({
      success: true,
      config: {
        ...triggerConfig,
        model: 'updated-model',
        webhookAuthHeader: 'x-secret',
        webhookAuthConfigured: true,
      },
    });

    await createCaller({ user }).update({ triggerId: 'trigger-id', model: 'updated-model' });

    const projection = mockDbUpdateSet.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(projection).toMatchObject({ model: 'updated-model', webhook_auth_header: 'x-secret' });
    expect(projection).not.toHaveProperty('prompt_template');
    expect(projection).not.toHaveProperty('webhook_auth_secret_hash');
  });

  it('promotes a legacy row once an update supplies the missing secret hash', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      {
        ...canonicalTriggerRow,
        prompt_template: null,
        webhook_auth_header: 'x-secret',
        webhook_auth_secret_hash: null,
      },
    ]);
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: true,
      config: {
        ...triggerConfig,
        webhookAuthHeader: 'x-secret',
        webhookAuthConfigured: true,
      },
    });
    mockUpdateWorkerTrigger.mockResolvedValueOnce({
      success: true,
      config: {
        ...triggerConfig,
        webhookAuthHeader: 'x-secret',
        webhookAuthConfigured: true,
      },
    });

    await createCaller({ user }).update({
      triggerId: 'trigger-id',
      webhookAuth: { secret: creatorSecret },
    });

    const projection = mockDbUpdateSet.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(projection).toHaveProperty('prompt_template', 'Run task');
    expect(projection).toHaveProperty('webhook_auth_secret_hash', await sha256Hex(creatorSecret));
  });
});
