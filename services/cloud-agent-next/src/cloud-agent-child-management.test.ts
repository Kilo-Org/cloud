import { TRPCError } from '@trpc/server';
import { CLOUD_AGENT_SELF_TARGET_ERROR_CODE } from '@kilocode/app-shared/cloud-agent-error';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import type * as CloudAgentAuthorityModule from '@kilocode/worker-utils/cloud-agent-authority';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertCloudAgentChildTarget,
  assertCloudAgentManagementRequest,
  listCloudAgentChildSessions,
} from './cloud-agent-child-management.js';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from './cloud-agent-authority.js';
import { logger } from './logger.js';

const {
  cloudAgentAuthorityProceduresMock,
  cloudAgentAuthorityProcedureKindMock,
  validateCloudAgentAuthorityRequestMock,
  getSandboxSessionStubMock,
  requireCurrentSessionAccessMock,
  resolveCurrentSessionsAccessMock,
} = vi.hoisted(() => ({
  cloudAgentAuthorityProceduresMock: vi.fn(),
  cloudAgentAuthorityProcedureKindMock: vi.fn(),
  validateCloudAgentAuthorityRequestMock: vi.fn(),
  getSandboxSessionStubMock: vi.fn(),
  requireCurrentSessionAccessMock: vi.fn(),
  resolveCurrentSessionsAccessMock: vi.fn(),
}));

vi.mock('@kilocode/worker-utils/cloud-agent-authority', async importOriginal => ({
  ...(await importOriginal<typeof CloudAgentAuthorityModule>()),
  cloudAgentAuthorityProcedures: cloudAgentAuthorityProceduresMock,
  cloudAgentAuthorityProcedureKind: cloudAgentAuthorityProcedureKindMock,
  validateCloudAgentAuthorityRequest: validateCloudAgentAuthorityRequestMock,
}));

vi.mock('./sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: getSandboxSessionStubMock,
}));

// The workspace and its chats share one fake namespace keyed by session id.
vi.mock('./control-plane/workspace/workspace-stub.js', () => ({
  getWorkspaceStub: getSandboxSessionStubMock,
}));

vi.mock('./session-access.js', () => ({
  requireCurrentSessionAccess: requireCurrentSessionAccessMock,
  resolveCurrentSessionsAccess: resolveCurrentSessionsAccessMock,
}));

const USER_ID = 'user_1';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PARENT_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHILD_ID = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WORKTREE_ID = 'worktree_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SETUP_RUN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SETUP_ENVIRONMENT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

function authority(overrides: Partial<CloudAgentAuthority> = {}): CloudAgentAuthority {
  return {
    version: 1,
    ownerId: USER_ID,
    parentSessionId: PARENT_ID,
    organizationId: null,
    authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  };
}

function managementRequest(
  input: Omit<Parameters<typeof assertCloudAgentManagementRequest>[0], 'userId' | 'authToken'> & {
    userId?: string;
    authToken?: string;
  }
) {
  return assertCloudAgentManagementRequest({
    userId: USER_ID,
    authToken: 'management-token',
    ...input,
  });
}

type Stub = {
  assertAuthority: ReturnType<typeof vi.fn>;
  assertStackTarget: ReturnType<typeof vi.fn>;
  getMetadata: ReturnType<typeof vi.fn>;
  listChildren: ReturnType<typeof vi.fn>;
  recordVerifiedChildren: ReturnType<typeof vi.fn>;
};

function stub(overrides: Partial<Stub> = {}): Stub {
  return {
    assertAuthority: vi.fn().mockResolvedValue(undefined),
    assertStackTarget: vi.fn().mockResolvedValue(undefined),
    getMetadata: vi.fn().mockResolvedValue(null),
    listChildren: vi.fn().mockResolvedValue({ sessions: [] }),
    recordVerifiedChildren: vi.fn().mockResolvedValue({ success: true }),
    ...overrides,
  };
}

function metadata(overrides: Record<string, unknown> = {}) {
  return {
    identity: { sessionId: CHILD_ID, userId: USER_ID, orgId: null },
    parentCloudAgentSessionId: PARENT_ID,
    initialMessage: { id: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn' },
    workspace: { worktreeId: WORKTREE_ID },
    ...overrides,
  };
}

function mockDirectChild(metadataValue: unknown = metadata()): Stub {
  const child = stub({ getMetadata: vi.fn().mockResolvedValue(metadataValue) });
  getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
    sessionId === PARENT_ID ? stub() : child
  );
  return child;
}

function expectForbidden(promise: Promise<unknown>): Promise<void> {
  return expect(promise).rejects.toMatchObject({ code: 'FORBIDDEN' });
}

beforeEach(() => {
  vi.clearAllMocks();
  cloudAgentAuthorityProceduresMock.mockReset();
  cloudAgentAuthorityProcedureKindMock.mockReset();
  validateCloudAgentAuthorityRequestMock.mockReset();
  getSandboxSessionStubMock.mockReset();
  requireCurrentSessionAccessMock.mockReset();
  requireCurrentSessionAccessMock.mockResolvedValue({});
  resolveCurrentSessionsAccessMock.mockReset();
  resolveCurrentSessionsAccessMock.mockImplementation(
    async ({ cloudAgentSessionIds }: { cloudAgentSessionIds: readonly string[] }) =>
      new Map(
        cloudAgentSessionIds.map(id => [id, { kiloSessionId: `kilo_${id}`, organizationId: null }])
      )
  );
  cloudAgentAuthorityProceduresMock.mockImplementation((scoped: CloudAgentAuthority) => {
    const prefix =
      scoped.organizationId === null ? 'cloudAgentNext' : 'organizations.cloudAgentNext';
    return [
      `${prefix}.listChildSessions`,
      `${prefix}.getSession`,
      `${prefix}.getMessageResult`,
      `${prefix}.interruptSession`,
      `${prefix}.sendMessage`,
      ...(scoped.environmentSetup === undefined ? [] : [`${prefix}.getEgressAudit`]),
    ];
  });
  cloudAgentAuthorityProcedureKindMock.mockImplementation(
    (procedure: string): 'query' | 'mutation' =>
      procedure.endsWith('.sendMessage') || procedure.endsWith('.interruptSession')
        ? 'mutation'
        : 'query'
  );
});

describe('assertCloudAgentManagementRequest', () => {
  it.each([null, ORG_ID])(
    'permits the setup parent audit in organization %s',
    async organizationId => {
      const shared = await vi.importActual<typeof CloudAgentAuthorityModule>(
        '@kilocode/worker-utils/cloud-agent-authority'
      );
      cloudAgentAuthorityProceduresMock.mockImplementation(shared.cloudAgentAuthorityProcedures);
      cloudAgentAuthorityProcedureKindMock.mockImplementation(
        shared.cloudAgentAuthorityProcedureKind
      );
      validateCloudAgentAuthorityRequestMock.mockImplementation(
        shared.validateCloudAgentAuthorityRequest
      );
      const scoped = authority({
        organizationId,
        environmentSetup: { runId: SETUP_RUN_ID, environmentId: SETUP_ENVIRONMENT_ID },
      });
      const parent = stub();
      getSandboxSessionStubMock.mockReturnValue(parent);
      await expect(
        managementRequest({
          env: {} as never,
          authority: scoped,
          path: 'getEgressAudit',
          rawInput: {
            cloudAgentSessionId: PARENT_ID,
            ...(organizationId === null ? {} : { organizationId }),
          },
        })
      ).resolves.toBeUndefined();
      expect(parent.assertAuthority).toHaveBeenCalledWith(scoped);
      expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    }
  );

  it('rejects a revoked setup parent audit before allowing self access', async () => {
    getSandboxSessionStubMock.mockReturnValue(
      stub({
        assertAuthority: vi
          .fn()
          .mockRejectedValue(new Error('Cloud Agent parent authority denied')),
      })
    );
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority({
          environmentSetup: { runId: SETUP_RUN_ID, environmentId: SETUP_ENVIRONMENT_ID },
        }),
        path: 'getEgressAudit',
        rawInput: { cloudAgentSessionId: PARENT_ID },
      })
    );
  });

  it('leaves listChildSessions parent authority validation to the listing call', async () => {
    const parent = stub();
    getSandboxSessionStubMock.mockReturnValue(parent);
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'listChildSessions',
        rawInput: { limit: 20 },
      })
    ).resolves.toBeUndefined();
    expect(parent.assertAuthority).not.toHaveBeenCalled();
    expect(getSandboxSessionStubMock).not.toHaveBeenCalled();
  });

  it('rejects a context user that does not match the authority owner', async () => {
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        userId: 'other-user',
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    );
    expect(getSandboxSessionStubMock).not.toHaveBeenCalled();
  });

  it('rejects a missing authenticated token', async () => {
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        authToken: undefined,
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    );
    expect(getSandboxSessionStubMock).not.toHaveBeenCalled();
  });

  it.each([
    ['updateSession', 'query'],
    ['sendMessage', 'mutation'],
    ['health', 'query'],
  ] as const)('rejects a non-management Worker path (%s)', async (path, kind) => {
    cloudAgentAuthorityProcedureKindMock.mockReturnValue(kind);
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path,
        rawInput: {},
      })
    );
    expect(getSandboxSessionStubMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown procedure denied by the shared contract before parent access', async () => {
    cloudAgentAuthorityProceduresMock.mockReturnValue([]);
    validateCloudAgentAuthorityRequestMock.mockImplementation(() => {
      throw new Error('unknown procedure');
    });
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    );
    expect(getSandboxSessionStubMock).not.toHaveBeenCalled();
  });

  it('rejects unknown input fields before parent access', async () => {
    validateCloudAgentAuthorityRequestMock.mockImplementation(() => {
      throw new Error('unexpected field');
    });
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID, extra: true },
      })
    );
    expect(getSandboxSessionStubMock).not.toHaveBeenCalled();
  });

  it('rejects non-canonical target IDs before child verification', async () => {
    mockDirectChild();
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: 'not-a-session' },
      })
    );
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
  });

  it('rejects a non-canonical expected worktree ID before child verification', async () => {
    mockDirectChild();
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getMessageResult',
        rawInput: {
          cloudAgentSessionId: CHILD_ID,
          messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          expectedWorktreeId: 'not-a-worktree',
        },
      })
    );
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', () => Promise.reject(new Error('Cloud Agent parent authority denied'))],
    ['revoked', () => Promise.reject(new Error('Cloud Agent parent authority denied'))],
    ['expired', () => Promise.reject(new Error('Cloud Agent parent authority denied'))],
    ['replaced', () => Promise.reject(new Error('Cloud Agent parent authority denied'))],
  ])('rejects a %s parent authority', async (_name, reject) => {
    const parent = stub({ assertAuthority: vi.fn(reject) });
    mockDirectChild();
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID
        ? parent
        : stub({ getMetadata: vi.fn().mockResolvedValue(metadata()) })
    );
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    );
  });

  it('maps a transient parent lookup failure to SERVICE_UNAVAILABLE', async () => {
    const parent = stub({
      assertAuthority: vi.fn().mockRejectedValue(new Error('network down')),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID ? parent : stub()
    );
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('rejects the parent session as its own target', async () => {
    mockDirectChild();
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: PARENT_ID },
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Cloud Agent target cannot be the parent session',
      cause: { error: CLOUD_AGENT_SELF_TARGET_ERROR_CODE, retryable: false },
    });
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
  });

  it('rejects a target the current user cannot access', async () => {
    mockDirectChild();
    requireCurrentSessionAccessMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'No access' })
    );
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    );
  });

  it.each([
    [
      'foreign owner',
      metadata({ identity: { sessionId: CHILD_ID, userId: 'other', orgId: null } }),
    ],
    [
      'foreign org',
      metadata({ identity: { sessionId: CHILD_ID, userId: USER_ID, orgId: ORG_ID } }),
    ],
    ['unrelated or sibling', metadata({ parentCloudAgentSessionId: PARENT_ID.replace('a', 'd') })],
    ['missing lineage', metadata({ parentCloudAgentSessionId: undefined })],
    [
      'self identity',
      metadata({ identity: { sessionId: PARENT_ID, userId: USER_ID, orgId: null } }),
    ],
  ])('rejects a %s target', async (_name, childMetadata) => {
    mockDirectChild(childMetadata);
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    );
  });

  it('rejects a target whose current worktree does not match the expected worktree', async () => {
    mockDirectChild();
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getMessageResult',
        rawInput: {
          cloudAgentSessionId: CHILD_ID,
          messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          expectedWorktreeId: 'worktree_dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        },
      })
    );
  });

  it('accepts a direct child and pins organization procedures to the exact organization', async () => {
    mockDirectChild(
      metadata({ identity: { sessionId: CHILD_ID, userId: USER_ID, orgId: ORG_ID } })
    );
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority({ organizationId: ORG_ID }),
        path: 'sendMessageV2',
        rawInput: {
          cloudAgentSessionId: CHILD_ID,
          messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          payload: { type: 'prompt', prompt: 'follow up', mode: 'code', model: 'test/model' },
          organizationId: ORG_ID,
        },
      })
    ).resolves.toMatchObject({
      kiloUserId: USER_ID,
      cloudAgentSessionId: CHILD_ID,
      organizationId: ORG_ID,
    });
    expect(validateCloudAgentAuthorityRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG_ID }),
      'organizations.cloudAgentNext.sendMessage',
      expect.objectContaining({ cloudAgentSessionId: CHILD_ID })
    );
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ expectedOrganizationId: ORG_ID })
    );
  });

  it('accepts a lineage-valid child that is absent from the durable registry', async () => {
    mockDirectChild();
    await expect(
      assertCloudAgentChildTarget({
        env: {} as never,
        authority: authority(),
        childSessionId: CHILD_ID,
      })
    ).resolves.toMatchObject({ parentCloudAgentSessionId: PARENT_ID });
    expect(getSandboxSessionStubMock).toHaveBeenCalledWith(expect.anything(), USER_ID, CHILD_ID);
  });

  it('permits the egress audit for a direct child under a setup claim', async () => {
    mockDirectChild();
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority({
          environmentSetup: { runId: SETUP_RUN_ID, environmentId: SETUP_ENVIRONMENT_ID },
        }),
        path: 'getEgressAudit',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    ).resolves.toMatchObject({ kiloUserId: USER_ID, cloudAgentSessionId: CHILD_ID });
    expect(validateCloudAgentAuthorityRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentSetup: { runId: SETUP_RUN_ID, environmentId: SETUP_ENVIRONMENT_ID },
      }),
      'cloudAgentNext.getEgressAudit',
      expect.objectContaining({ cloudAgentSessionId: CHILD_ID })
    );
  });

  it('rejects the egress audit without a setup claim', async () => {
    mockDirectChild();
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getEgressAudit',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    );
    expect(getSandboxSessionStubMock).not.toHaveBeenCalled();
  });

  it('starts parent authority, session access, and child metadata reads concurrently', async () => {
    const parentAuthority = Promise.withResolvers<void>();
    const sessionAccess = Promise.withResolvers<Record<string, unknown>>();
    const childMetadata = Promise.withResolvers<unknown>();
    const parent = stub({ assertAuthority: vi.fn(() => parentAuthority.promise) });
    const child = stub({ getMetadata: vi.fn(() => childMetadata.promise) });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID ? parent : child
    );
    requireCurrentSessionAccessMock.mockImplementation(() => sessionAccess.promise);

    const request = managementRequest({
      env: {} as never,
      authority: authority(),
      path: 'getSession',
      rawInput: { cloudAgentSessionId: CHILD_ID },
    });
    await Promise.resolve();
    expect(parent.assertAuthority).toHaveBeenCalledTimes(1);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1);
    expect(child.getMetadata).toHaveBeenCalledTimes(1);

    parentAuthority.resolve();
    sessionAccess.resolve({ kiloSessionId: 'kilo_child', organizationId: null });
    childMetadata.resolve(metadata());
    await expect(request).resolves.toEqual({
      kiloSessionId: 'kilo_child',
      organizationId: null,
      kiloUserId: USER_ID,
      cloudAgentSessionId: CHILD_ID,
      sessionMetadata: metadata(),
    });
  });

  it('preserves parent authority error precedence over session access and metadata errors', async () => {
    const parent = stub({
      assertAuthority: vi.fn().mockRejectedValue(new Error('network down')),
    });
    const child = stub({
      getMetadata: vi.fn().mockRejectedValue(new Error('Durable Object unavailable')),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID ? parent : child
    );
    requireCurrentSessionAccessMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'No access' })
    );
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('preserves session access error precedence over child metadata errors', async () => {
    mockDirectChild();
    requireCurrentSessionAccessMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'No access' })
    );
    const child = stub({
      getMetadata: vi.fn().mockRejectedValue(new Error('Durable Object unavailable')),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID ? stub() : child
    );
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'No access' });
  });

  it('runs stack target authority once without a duplicate parent assertAuthority RPC', async () => {
    const workspace = stub();
    const child = stub({ getMetadata: vi.fn().mockResolvedValue(metadata()) });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID ? workspace : child
    );
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: {
          cloudAgentSessionId: CHILD_ID,
          stackOnWorktreeId: WORKTREE_ID,
        },
      })
    ).resolves.toMatchObject({ kiloUserId: USER_ID, cloudAgentSessionId: CHILD_ID });
    expect(workspace.assertAuthority).not.toHaveBeenCalled();
    expect(workspace.assertStackTarget).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ parentSessionId: PARENT_ID }),
      WORKTREE_ID
    );
  });

  it('maps a transient stack target failure to SERVICE_UNAVAILABLE', async () => {
    const workspace = stub({
      assertStackTarget: vi.fn().mockRejectedValue(new Error('Durable Object unavailable')),
    });
    const child = stub({ getMetadata: vi.fn().mockResolvedValue(metadata()) });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID ? workspace : child
    );
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: {
          cloudAgentSessionId: CHILD_ID,
          stackOnWorktreeId: WORKTREE_ID,
        },
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('rejects a revoked parent authority on a stack target with FORBIDDEN', async () => {
    const workspace = stub({
      assertStackTarget: vi.fn().mockRejectedValue(new Error(CLOUD_AGENT_PARENT_AUTHORITY_DENIED)),
    });
    const child = stub({ getMetadata: vi.fn().mockResolvedValue(metadata()) });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID ? workspace : child
    );
    await expect(
      managementRequest({
        env: {} as never,
        authority: authority(),
        path: 'getSession',
        rawInput: {
          cloudAgentSessionId: CHILD_ID,
          stackOnWorktreeId: WORKTREE_ID,
        },
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
    });
  });

  it('rejects the egress audit for a session that is not a direct child', async () => {
    mockDirectChild(metadata({ parentCloudAgentSessionId: undefined }));
    await expectForbidden(
      managementRequest({
        env: {} as never,
        authority: authority({
          environmentSetup: { runId: SETUP_RUN_ID, environmentId: SETUP_ENVIRONMENT_ID },
        }),
        path: 'getEgressAudit',
        rawInput: { cloudAgentSessionId: CHILD_ID },
      })
    );
  });
});

describe('listCloudAgentChildSessions', () => {
  it('pages a registry hint but filters entries that no longer authorize', async () => {
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: [
          { cloudAgentSessionId: CHILD_ID },
          { cloudAgentSessionId: 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
        ],
        nextCursor: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      }),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID
        ? parent
        : stub({
            getMetadata: vi.fn().mockImplementation(async () =>
              sessionId === CHILD_ID
                ? metadata()
                : metadata({
                    identity: { sessionId: sessionId, userId: USER_ID, orgId: null },
                    parentCloudAgentSessionId: 'workspace_ffffffff-ffff-4fff-8fff-ffffffffffff',
                  })
            ),
          })
    );
    const scoped = authority();
    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: scoped,
        limit: 20,
      })
    ).resolves.toEqual({
      sessions: [
        {
          cloudAgentSessionId: CHILD_ID,
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          worktreeId: WORKTREE_ID,
        },
      ],
      nextCursor: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    });
    expect(parent.listChildren).toHaveBeenCalledWith({ authority: scoped, limit: 20 });
  });

  it('maps a denied parent authority from the listing call to FORBIDDEN', async () => {
    const parent = stub({
      listChildren: vi.fn().mockRejectedValue(new Error('Cloud Agent parent authority denied')),
    });
    getSandboxSessionStubMock.mockReturnValue(parent);
    await expectForbidden(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 20,
      })
    );
  });

  it('maps a transient listing failure to SERVICE_UNAVAILABLE', async () => {
    const parent = stub({
      listChildren: vi.fn().mockRejectedValue(new Error('network down')),
    });
    getSandboxSessionStubMock.mockReturnValue(parent);
    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 20,
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      cause: { error: 'CLOUD_AGENT_PARENT_AUTHORITY_UNAVAILABLE', retryable: true },
    });
  });

  it('propagates a database service outage instead of returning an empty page', async () => {
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: [{ cloudAgentSessionId: CHILD_ID }],
      }),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID ? parent : stub()
    );
    resolveCurrentSessionsAccessMock.mockRejectedValue(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Database unavailable' })
    );
    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 20,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('batches session access and starts every child metadata read concurrently', async () => {
    const secondChildId = 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const secondWorktreeId = 'worktree_dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const access =
      Promise.withResolvers<Map<string, { kiloSessionId: string; organizationId: null }>>();
    const firstMetadata = Promise.withResolvers<unknown>();
    const secondMetadata = Promise.withResolvers<unknown>();
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: [
          { cloudAgentSessionId: CHILD_ID },
          { cloudAgentSessionId: secondChildId },
          { cloudAgentSessionId: CHILD_ID },
        ],
      }),
    });
    const metadataPromises = new Map([
      [CHILD_ID, firstMetadata],
      [secondChildId, secondMetadata],
    ]);
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID
        ? parent
        : stub({
            getMetadata: vi.fn(() => {
              const pending = metadataPromises.get(sessionId);
              if (pending === undefined) throw new Error('unexpected metadata read');
              return pending.promise;
            }),
          })
    );
    resolveCurrentSessionsAccessMock.mockImplementation(() => access.promise);

    const request = listCloudAgentChildSessions({
      env: {} as never,
      authority: authority(),
      limit: 20,
    });
    await Promise.resolve();

    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledTimes(1);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: USER_ID,
        cloudAgentSessionIds: [CHILD_ID, secondChildId],
        expectedOrganizationId: null,
      })
    );
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    expect(getSandboxSessionStubMock).toHaveBeenCalledWith(expect.anything(), USER_ID, CHILD_ID);
    expect(getSandboxSessionStubMock).toHaveBeenCalledWith(
      expect.anything(),
      USER_ID,
      secondChildId
    );
    expect(getSandboxSessionStubMock).toHaveBeenCalledTimes(3);

    access.resolve(
      new Map([
        [CHILD_ID, { kiloSessionId: `kilo_${CHILD_ID}`, organizationId: null }],
        [secondChildId, { kiloSessionId: `kilo_${secondChildId}`, organizationId: null }],
      ])
    );
    firstMetadata.resolve(metadata());
    secondMetadata.resolve(
      metadata({
        identity: { sessionId: secondChildId, userId: USER_ID, orgId: null },
        initialMessage: undefined,
        workspace: { worktreeId: secondWorktreeId },
      })
    );
    await expect(request).resolves.toEqual({
      sessions: [
        {
          cloudAgentSessionId: CHILD_ID,
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          worktreeId: WORKTREE_ID,
        },
        {
          cloudAgentSessionId: secondChildId,
          worktreeId: secondWorktreeId,
        },
        {
          cloudAgentSessionId: CHILD_ID,
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          worktreeId: WORKTREE_ID,
        },
      ],
    });
  });

  it('short-circuits an empty page and parent self-target entries without access or metadata calls', async () => {
    const emptyParent = stub({
      listChildren: vi.fn().mockResolvedValue({ sessions: [], nextCursor: 'cursor_1' }),
    });
    getSandboxSessionStubMock.mockReturnValue(emptyParent);
    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 20,
      })
    ).resolves.toEqual({ sessions: [], nextCursor: 'cursor_1' });
    expect(resolveCurrentSessionsAccessMock).not.toHaveBeenCalled();
    expect(emptyParent.getMetadata).not.toHaveBeenCalled();

    vi.clearAllMocks();
    resolveCurrentSessionsAccessMock.mockResolvedValue(new Map());
    const selfParent = stub({
      listChildren: vi.fn().mockResolvedValue({ sessions: [{ cloudAgentSessionId: PARENT_ID }] }),
    });
    getSandboxSessionStubMock.mockReturnValue(selfParent);
    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 20,
      })
    ).resolves.toEqual({ sessions: [] });
    expect(resolveCurrentSessionsAccessMock).not.toHaveBeenCalled();
    expect(getSandboxSessionStubMock).toHaveBeenCalledTimes(1);
  });

  it('filters inaccessible children even when their metadata RPC rejects', async () => {
    const inaccessibleId = 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: [{ cloudAgentSessionId: CHILD_ID }, { cloudAgentSessionId: inaccessibleId }],
      }),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID
        ? parent
        : stub({
            getMetadata: vi.fn().mockImplementation(async () => {
              if (sessionId === inaccessibleId) throw new Error('Durable Object unavailable');
              return metadata();
            }),
          })
    );
    resolveCurrentSessionsAccessMock.mockResolvedValue(
      new Map([[CHILD_ID, { kiloSessionId: `kilo_${CHILD_ID}`, organizationId: null }]])
    );

    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 20,
      })
    ).resolves.toEqual({
      sessions: [
        {
          cloudAgentSessionId: CHILD_ID,
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          worktreeId: WORKTREE_ID,
        },
      ],
    });
  });

  it('preserves session access error precedence over child metadata failures', async () => {
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: [{ cloudAgentSessionId: CHILD_ID }],
      }),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID
        ? parent
        : stub({
            getMetadata: vi.fn().mockRejectedValue(new Error('Durable Object unavailable')),
          })
    );
    resolveCurrentSessionsAccessMock.mockRejectedValue(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Database unavailable' })
    );
    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 20,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('propagates a child metadata outage instead of returning an empty page', async () => {
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: [{ cloudAgentSessionId: CHILD_ID }],
      }),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID
        ? parent
        : stub({
            getMetadata: vi.fn().mockRejectedValue(new Error('Durable Object unavailable')),
          })
    );
    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 20,
      })
    ).rejects.toThrow('Durable Object unavailable');
  });

  it('skips child metadata RPCs for verified entries while checking live access', async () => {
    const inaccessibleId = 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: [
          {
            cloudAgentSessionId: CHILD_ID,
            initialMessageId: 'msg_verified',
            worktreeId: WORKTREE_ID,
            lineageVerified: true,
          },
          {
            cloudAgentSessionId: inaccessibleId,
            lineageVerified: true,
          },
        ],
      }),
    });
    getSandboxSessionStubMock.mockReturnValue(parent);
    resolveCurrentSessionsAccessMock.mockResolvedValue(
      new Map([[CHILD_ID, { kiloSessionId: `kilo_${CHILD_ID}`, organizationId: null }]])
    );

    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 20,
      })
    ).resolves.toEqual({
      sessions: [
        {
          cloudAgentSessionId: CHILD_ID,
          initialMessageId: 'msg_verified',
          worktreeId: WORKTREE_ID,
        },
      ],
    });
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledExactlyOnceWith({
      env: {} as never,
      kiloUserId: USER_ID,
      cloudAgentSessionIds: [CHILD_ID, inaccessibleId],
      expectedOrganizationId: null,
    });
    expect(getSandboxSessionStubMock).toHaveBeenCalledTimes(1);
    expect(parent.getMetadata).not.toHaveBeenCalled();
    expect(parent.recordVerifiedChildren).not.toHaveBeenCalled();
  });

  it('lists a full verified page with one batched access check and no child metadata RPCs', async () => {
    const ids = Array.from(
      { length: 50 },
      (_, index) =>
        `workspace_${index.toString(16).padStart(8, '0')}-bbbb-4bbb-8bbb-${index
          .toString(16)
          .padStart(12, '0')}`
    );
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: ids.map((cloudAgentSessionId, index) => ({
          cloudAgentSessionId,
          initialMessageId: `msg_${index.toString().padStart(26, '0')}`,
          worktreeId: `worktree_${cloudAgentSessionId.slice('workspace_'.length)}`,
          lineageVerified: true,
        })),
        nextCursor: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      }),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) => {
      if (sessionId === PARENT_ID) return parent;
      throw new Error(`unexpected child stub for ${sessionId}`);
    });
    resolveCurrentSessionsAccessMock.mockResolvedValue(
      new Map(ids.map(id => [id, { kiloSessionId: `kilo_${id}`, organizationId: null }]))
    );

    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: authority(),
        limit: 50,
      })
    ).resolves.toEqual({
      sessions: ids.map(cloudAgentSessionId => ({
        cloudAgentSessionId,
        initialMessageId: `msg_${ids.indexOf(cloudAgentSessionId).toString().padStart(26, '0')}`,
        worktreeId: `worktree_${cloudAgentSessionId.slice('workspace_'.length)}`,
      })),
      nextCursor: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    });
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledExactlyOnceWith({
      env: {} as never,
      kiloUserId: USER_ID,
      cloudAgentSessionIds: ids,
      expectedOrganizationId: null,
    });
    expect(getSandboxSessionStubMock).toHaveBeenCalledTimes(1);
    expect(parent.getMetadata).not.toHaveBeenCalled();
    expect(parent.recordVerifiedChildren).not.toHaveBeenCalled();
  });

  it('persists newly verified accessible children in one batched call', async () => {
    const scoped = authority();
    const secondChildId = 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const inaccessibleId = 'workspace_eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: [
          { cloudAgentSessionId: CHILD_ID },
          { cloudAgentSessionId: secondChildId },
          { cloudAgentSessionId: inaccessibleId },
          { cloudAgentSessionId: CHILD_ID },
        ],
      }),
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) => {
      if (sessionId === PARENT_ID) return parent;
      if (sessionId === inaccessibleId) {
        return stub({
          getMetadata: vi.fn().mockRejectedValue(new Error('inaccessible metadata failure')),
        });
      }
      return stub({
        getMetadata: vi.fn().mockResolvedValue(
          metadata({
            identity: { sessionId, userId: USER_ID, orgId: null },
            ...(sessionId === secondChildId ? { initialMessage: undefined } : {}),
          })
        ),
      });
    });
    resolveCurrentSessionsAccessMock.mockResolvedValue(
      new Map([
        [CHILD_ID, { kiloSessionId: `kilo_${CHILD_ID}`, organizationId: null }],
        [secondChildId, { kiloSessionId: `kilo_${secondChildId}`, organizationId: null }],
      ])
    );

    await expect(
      listCloudAgentChildSessions({
        env: {} as never,
        authority: scoped,
        limit: 20,
      })
    ).resolves.toEqual({
      sessions: [
        {
          cloudAgentSessionId: CHILD_ID,
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          worktreeId: WORKTREE_ID,
        },
        {
          cloudAgentSessionId: secondChildId,
          worktreeId: WORKTREE_ID,
        },
        {
          cloudAgentSessionId: CHILD_ID,
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          worktreeId: WORKTREE_ID,
        },
      ],
    });
    expect(parent.recordVerifiedChildren).toHaveBeenCalledTimes(1);
    expect(parent.recordVerifiedChildren).toHaveBeenCalledWith({
      authority: scoped,
      children: [
        {
          cloudAgentSessionId: CHILD_ID,
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          worktreeId: WORKTREE_ID,
        },
        {
          cloudAgentSessionId: secondChildId,
          worktreeId: WORKTREE_ID,
        },
      ],
    });
  });

  it('returns verified children even when persisting their lineage fails', async () => {
    const parent = stub({
      listChildren: vi.fn().mockResolvedValue({
        sessions: [{ cloudAgentSessionId: CHILD_ID }],
      }),
      recordVerifiedChildren: vi.fn().mockRejectedValue(new Error('Durable Object unavailable')),
    });
    const warn = vi.fn();
    const withFields = vi
      .spyOn(logger, 'withFields')
      .mockReturnValue({ info: vi.fn(), warn } as never);
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID
        ? parent
        : stub({ getMetadata: vi.fn().mockResolvedValue(metadata()) })
    );
    try {
      await expect(
        listCloudAgentChildSessions({
          env: {} as never,
          authority: authority(),
          limit: 20,
        })
      ).resolves.toEqual({
        sessions: [
          {
            cloudAgentSessionId: CHILD_ID,
            initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
            worktreeId: WORKTREE_ID,
          },
        ],
      });
      expect(parent.recordVerifiedChildren).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('Failed to persist verified child lineage');
    } finally {
      withFields.mockRestore();
    }
  });
});
