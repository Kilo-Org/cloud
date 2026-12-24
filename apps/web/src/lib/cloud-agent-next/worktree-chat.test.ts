import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import { TRPCClientError } from '@trpc/client';
import { cloud_agent_worktrees } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { CreateWorktreeChatInput, CreateWorktreeChatOutput } from './cloud-agent-client';
import type { createWorktreeChat as CreateWorktreeChat } from './worktree-chat';

const UUID = '12345678-1234-4234-9234-123456789abc';
const ORGANIZATION_ID = '9a283301-b75d-4375-a1ba-e319a02e18b7';
const SOURCE_KILO_SESSION_ID = 'ses_12345678901234567890123456';
const SOURCE_WORKSPACE_ID = `workspace_${UUID}` as const;
const WORKTREE_ID = `worktree_${UUID}` as const;

type SourceSession = {
  kiloSessionId: string;
  cloudAgentSessionId: string | null;
  worktreeId: string | null;
};

const mockLimit = jest.fn<(limit: number) => Promise<SourceSession[]>>();
const mockWhere = jest.fn((condition: SQL | undefined) => ({ limit: mockLimit, condition }));
/** The workspace-manifest reads answer no workspace by default, so the legacy source query runs. */
const mockManifestLimit = jest.fn(async (_limit: number) => [] as unknown[]);
const mockSelect = jest.fn(() => ({
  from: (table?: unknown) => {
    const workspaceRead = table === cloud_agent_worktrees;
    return {
      where: (condition: SQL | undefined) => {
        if (workspaceRead) return { limit: mockManifestLimit };
        return mockWhere(condition);
      },
    };
  },
}));
const mockWorkerCreateWorktreeChat =
  jest.fn<(input: CreateWorktreeChatInput) => Promise<CreateWorktreeChatOutput>>();
const mockCreateCloudAgentNextClient = jest.fn(
  (_token: string, _options?: Record<string, unknown>) => ({
    createWorktreeChat: mockWorkerCreateWorktreeChat,
  })
);
const mockCreateControlTokenForRequest = jest.fn(
  async (_user: unknown, _resource: string, _options?: Record<string, unknown>) => ({
    token: 'cloud-agent-token',
  })
);
const mockMintWorkspaceBrowserAdmission = jest.fn(
  async (_ctx: unknown, _scope: string, _organizationId?: string) => ({
    origin: 'https://worker.test',
    token: 'uts-browser-admission',
  })
);

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: mockSelect },
}));

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: mockCreateControlTokenForRequest,
}));

jest.mock('./cloud-agent-client', () => ({
  createCloudAgentNextClient: mockCreateCloudAgentNextClient,
}));

jest.mock('./workspace-browser-admission', () => ({
  mintWorkspaceBrowserAdmission: mockMintWorkspaceBrowserAdmission,
}));

let createWorktreeChat: typeof CreateWorktreeChat;

function compileCondition(condition: SQL | undefined) {
  if (!condition) {
    throw new Error('Expected a SQL condition');
  }

  return new PgDialect().sqlToQuery(condition);
}

beforeAll(async () => {
  ({ createWorktreeChat } = await import('./worktree-chat'));
});

describe('createWorktreeChat', () => {
  const user = { id: 'oauth/github|owner', is_admin: false } as User;
  const result = {
    kiloSessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
    cloudAgentSessionId: SOURCE_WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    replayed: false,
  } satisfies CreateWorktreeChatOutput;

  beforeEach(() => {
    jest.clearAllMocks();
    mockLimit.mockResolvedValue([
      {
        kiloSessionId: SOURCE_KILO_SESSION_ID,
        cloudAgentSessionId: SOURCE_WORKSPACE_ID,
        worktreeId: WORKTREE_ID,
      },
    ]);
    mockWorkerCreateWorktreeChat.mockResolvedValue(result);
  });

  it('authorizes exact personal ownership, preserves arbitrary user IDs, and sends trusted browser provenance', async () => {
    await expect(
      createWorktreeChat({
        user,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).resolves.toEqual(result);

    const where = compileCondition(mockWhere.mock.calls.at(-1)?.[0]);
    expect(where.sql).toContain('"cli_sessions_v2"."organization_id" is null');
    expect(where.sql).toContain('"cli_sessions_v2"."session_id" =');
    expect(where.sql).not.toContain('jsonb_array_length');
    expect(where.sql).toContain(
      '"cloud_agent_worktrees"."worktree_id" = "cli_sessions_v2"."cloud_agent_worktree_id"'
    );
    expect(where.sql).toContain('"cloud_agent_worktrees"."deletion_started_at" is not null');
    expect(where.params).toContain(SOURCE_KILO_SESSION_ID);
    expect(where.params).toContain(user.id);
    expect(mockWorkerCreateWorktreeChat).toHaveBeenCalledWith({
      sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
      sourceCloudAgentSessionId: SOURCE_WORKSPACE_ID,
      operationKey: UUID,
      clientProvenance: 'browser',
    });
  });

  it('authorizes a manifest member without reading the legacy session row', async () => {
    mockManifestLimit.mockResolvedValueOnce([
      {
        worktreeId: WORKTREE_ID,
        gitUrl: null,
        gitBranch: null,
        baseBranch: null,
        baseSha: null,
        sessionManifest: [
          {
            sessionId: SOURCE_KILO_SESSION_ID,
            cloudAgentSessionId: SOURCE_WORKSPACE_ID,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
    ]);

    await expect(
      createWorktreeChat({
        user,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).resolves.toEqual(result);

    expect(mockLimit).not.toHaveBeenCalled();
    expect(mockWorkerCreateWorktreeChat).toHaveBeenCalledWith({
      sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
      sourceCloudAgentSessionId: SOURCE_WORKSPACE_ID,
      operationKey: UUID,
      clientProvenance: 'browser',
    });
  });

  it('requires the owner and current membership in the exact organization', async () => {
    await expect(
      createWorktreeChat({
        user,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
        organizationId: ORGANIZATION_ID,
      })
    ).resolves.toEqual(result);

    const where = compileCondition(mockWhere.mock.calls.at(-1)?.[0]);
    expect(where.sql).toContain('"cli_sessions_v2"."organization_id" =');
    expect(where.sql).toContain('"active_member_membership"."organization_id"');
    expect(where.params).toContain(SOURCE_KILO_SESSION_ID);
    expect(where.params).toContain(user.id);
    expect(where.params).toContain(ORGANIZATION_ID);
    expect(mockWorkerCreateWorktreeChat).toHaveBeenCalledWith({
      sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
      sourceCloudAgentSessionId: SOURCE_WORKSPACE_ID,
      operationKey: UUID,
      kilocodeOrganizationId: ORGANIZATION_ID,
      clientProvenance: 'browser',
    });
  });

  it('retries without the proposed id only when an older Worker rejects that field', async () => {
    const oldInput = z
      .object({
        sourceKiloSessionId: z.string(),
        sourceCloudAgentSessionId: z.string(),
        operationKey: z.uuid(),
        clientProvenance: z.literal('browser'),
      })
      .strict();
    const created: string[] = [];
    mockWorkerCreateWorktreeChat.mockImplementation(async input => {
      const parsed = oldInput.safeParse(input);
      if (!parsed.success) {
        const message = parsed.error.message;
        throw new TRPCClientError(message, {
          result: { error: { code: -32600, message, data: { code: 'BAD_REQUEST' } } },
        });
      }
      created.push(parsed.data.operationKey);
      return result;
    });

    await expect(
      createWorktreeChat({
        user,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
        kiloSessionId: 'ses_0123456789abABCDEFGHIJKLMN',
      })
    ).resolves.toEqual(result);

    expect(created).toEqual([UUID]);
    expect(mockWorkerCreateWorktreeChat).toHaveBeenCalledTimes(2);
    expect(mockWorkerCreateWorktreeChat.mock.calls[1]?.[0]).not.toHaveProperty('kiloSessionId');
  });

  it.each(['BAD_REQUEST', 'SERVICE_UNAVAILABLE'])(
    'does not drop the proposed id after a generic %s failure',
    async code => {
      const message = 'Worktree request failed';
      mockWorkerCreateWorktreeChat.mockRejectedValueOnce(
        new TRPCClientError(message, {
          result: { error: { code: -32000, message, data: { code } } },
        })
      );

      await expect(
        createWorktreeChat({
          user,
          sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
          operationKey: UUID,
          kiloSessionId: 'ses_0123456789abABCDEFGHIJKLMN',
        })
      ).rejects.toMatchObject({ code });
      expect(mockWorkerCreateWorktreeChat).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    {
      description: 'another personal owner',
      userId: 'oauth/github|attacker',
      organizationId: undefined,
    },
    {
      description: 'a same-organization nonowner',
      userId: 'oauth/github|coworker',
      organizationId: ORGANIZATION_ID,
    },
    {
      description: 'the wrong organization context',
      userId: user.id,
      organizationId: '22222222-2222-4222-8222-222222222222',
    },
    {
      description: 'a revoked organization member',
      userId: user.id,
      organizationId: ORGANIZATION_ID,
    },
  ])('denies $description without contacting the Worker', async ({ userId, organizationId }) => {
    mockLimit.mockResolvedValueOnce([]);
    const requestUser = { ...user, id: userId };

    await expect(
      createWorktreeChat({
        user: requestUser,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
        ...(organizationId ? { organizationId } : {}),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const where = compileCondition(mockWhere.mock.calls[0]?.[0]);
    expect(where.params).toContain(userId);
    if (organizationId) {
      expect(where.params).toContain(organizationId);
      expect(where.sql).toContain('"active_member_membership"."organization_id"');
    }
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
    expect(mockWorkerCreateWorktreeChat).not.toHaveBeenCalled();
  });

  it.each([
    { cloudAgentSessionId: null, worktreeId: WORKTREE_ID },
    { cloudAgentSessionId: `agent_${UUID}`, worktreeId: WORKTREE_ID },
    { cloudAgentSessionId: 'workspace_invalid', worktreeId: WORKTREE_ID },
    { cloudAgentSessionId: SOURCE_WORKSPACE_ID, worktreeId: null },
    { cloudAgentSessionId: SOURCE_WORKSPACE_ID, worktreeId: 'worktree_invalid' },
  ])('rejects an ineligible source %j before contacting the Worker', async source => {
    mockLimit.mockResolvedValueOnce([{ kiloSessionId: SOURCE_KILO_SESSION_ID, ...source }]);

    await expect(
      createWorktreeChat({
        user,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mockWorkerCreateWorktreeChat).not.toHaveBeenCalled();
  });

  it('rejects native mobile before querying the source or trusting browser provenance', async () => {
    await expect(
      createWorktreeChat({
        user,
        headersList: new Headers({ 'x-kilo-client': 'mobile' }),
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockWorkerCreateWorktreeChat).not.toHaveBeenCalled();
  });

  it.each([
    ['BAD_REQUEST', 'worktree_source_not_eligible', 'worktree_source_not_eligible'],
    ['FORBIDDEN', 'Session access denied', 'Worktree chat request failed'],
    ['NOT_FOUND', 'Private checkout /srv/secret', 'Worktree chat request failed'],
    ['CONFLICT', 'creation_in_progress', 'creation_in_progress'],
    ['CONFLICT', 'workspace_deleting', 'workspace_deleting'],
    ['CONFLICT', 'operation_key_reuse_mismatch', 'operation_key_reuse_mismatch'],
    ['SERVICE_UNAVAILABLE', 'Bearer sensitive-worker-token', 'Worktree chat request failed'],
    [
      'INTERNAL_SERVER_ERROR',
      'worktree_chat_registration_failed',
      'worktree_chat_registration_failed',
    ],
  ] as const)(
    'preserves safe upstream %s semantics without leaking details',
    async (code, message, expectedMessage) => {
      const error = new TRPCClientError(message, {
        result: {
          error: {
            code: -32000,
            message,
            data: { code },
          },
        },
      });
      mockWorkerCreateWorktreeChat.mockRejectedValueOnce(error);

      await expect(
        createWorktreeChat({
          user,
          sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
          operationKey: UUID,
        })
      ).rejects.toMatchObject({ code, message: expectedMessage });
    }
  );

  it('maps a known upstream HTTP status when no tRPC code is available', async () => {
    const error = new TRPCClientError('internal detail token=private', {
      result: {
        error: {
          code: -32000,
          message: 'internal detail token=private',
          data: { httpStatus: 409 },
        },
      },
    });
    mockWorkerCreateWorktreeChat.mockRejectedValueOnce(error);

    await expect(
      createWorktreeChat({
        user,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'Worktree chat request failed' });
  });

  it('converts ambiguous transport failures into sanitized retryable service errors', async () => {
    mockWorkerCreateWorktreeChat.mockRejectedValueOnce(
      new Error('Worker unavailable Authorization: Bearer private-token')
    );

    await expect(
      createWorktreeChat({
        user,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Worktree chat service is unavailable',
    });
  });
});

describe('createWorktreeChat UTS browser admission', () => {
  const user = { id: 'oauth/github|owner', is_admin: false } as User;
  const result = {
    kiloSessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
    cloudAgentSessionId: SOURCE_WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    replayed: false,
  } satisfies CreateWorktreeChatOutput;
  const browser = {
    scopedUtsBrowserSession: true,
    webSessionId: '8f6b2f2e-8a9a-4c60-9c05-1f6f7a1e6b11',
    utsBrowserSession: {
      handle: 'browser-handle',
      expiresAt: 2_000_000_000,
      generation: 'generation',
      reservationLive: false,
      sso: null,
    },
  } satisfies NonNullable<Parameters<typeof createWorktreeChat>[0]['browser']>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockLimit.mockResolvedValue([
      {
        kiloSessionId: SOURCE_KILO_SESSION_ID,
        cloudAgentSessionId: SOURCE_WORKSPACE_ID,
        worktreeId: WORKTREE_ID,
      },
    ]);
    mockWorkerCreateWorktreeChat.mockResolvedValue(result);
    mockCreateControlTokenForRequest.mockResolvedValue({ token: 'cloud-agent-token' });
    mockMintWorkspaceBrowserAdmission.mockResolvedValue({
      origin: 'https://worker.test',
      token: 'uts-browser-admission',
    });
  });

  it('mints the exact personal worktree-chat scope and no legacy control token', async () => {
    await expect(
      createWorktreeChat({
        user,
        browser,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).resolves.toEqual(result);

    expect(mockMintWorkspaceBrowserAdmission).toHaveBeenCalledWith(
      {
        user,
        headersList: undefined,
        webSessionId: browser.webSessionId,
        utsBrowserSession: browser.utsBrowserSession,
      },
      WORKTREE_CHAT_SCOPE,
      undefined
    );
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('uts-browser-admission', {
      forwardedUtsBearer: true,
    });
  });

  it('binds the organization on the admission and the Worker request', async () => {
    await expect(
      createWorktreeChat({
        user,
        browser,
        organizationId: ORGANIZATION_ID,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).resolves.toEqual(result);

    expect(mockMintWorkspaceBrowserAdmission).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      WORKTREE_CHAT_SCOPE,
      ORGANIZATION_ID
    );
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('uts-browser-admission', {
      forwardedUtsBearer: true,
      worktreeChatOrganizationId: ORGANIZATION_ID,
    });
  });

  it('keeps the previous issuer for a caller that is not a current browser session', async () => {
    await expect(
      createWorktreeChat({
        user,
        browser: {},
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).resolves.toEqual(result);

    expect(mockMintWorkspaceBrowserAdmission).not.toHaveBeenCalled();
    expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(
      user,
      'cloud-agent-next',
      expect.objectContaining({ organizationId: undefined, tokenSource: 'cloud-agent' })
    );
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token', undefined);
  });

  it('never falls back to the legacy mint when the browser admission is refused', async () => {
    const stale = Object.assign(new Error('Browser session is no longer current'), {
      code: 'UNAUTHORIZED',
    });
    mockMintWorkspaceBrowserAdmission.mockRejectedValueOnce(stale);

    await expect(
      createWorktreeChat({
        user,
        browser,
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        operationKey: UUID,
      })
    ).rejects.toBe(stale);

    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
    expect(mockWorkerCreateWorktreeChat).not.toHaveBeenCalled();
  });
});
