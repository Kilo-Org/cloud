import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';

import {
  assertCloudAgentManagementRequest,
  type CloudAgentManagementPath,
} from './cloud-agent-child-management.js';

const { getSandboxSessionStubMock, requireCurrentSessionAccessMock } = vi.hoisted(() => ({
  getSandboxSessionStubMock: vi.fn(),
  requireCurrentSessionAccessMock: vi.fn(),
}));

vi.mock('./sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: getSandboxSessionStubMock,
}));

vi.mock('./control-plane/workspace/workspace-stub.js', () => ({
  getWorkspaceStub: getSandboxSessionStubMock,
}));

vi.mock('./session-access.js', () => ({
  requireCurrentSessionAccess: requireCurrentSessionAccessMock,
}));

const USER_ID = 'user_contract';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PARENT_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHILD_ID = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WORKTREE_ID = 'worktree_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MESSAGE_ID = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';

const promptPayload = {
  type: 'prompt' as const,
  prompt: 'follow up',
  mode: 'code' as const,
  model: 'test/model',
};

function authority(
  organizationId: string | null,
  environmentSetup?: CloudAgentAuthority['environmentSetup']
): CloudAgentAuthority {
  return {
    version: 1,
    ownerId: USER_ID,
    parentSessionId: PARENT_ID,
    organizationId,
    authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    ...(environmentSetup === undefined ? {} : { environmentSetup }),
  };
}

function metadata(organizationId: string | null) {
  return {
    identity: { sessionId: CHILD_ID, userId: USER_ID, orgId: organizationId },
    parentCloudAgentSessionId: PARENT_ID,
    workspace: { worktreeId: WORKTREE_ID },
  };
}

function stub(overrides: Record<string, unknown> = {}) {
  return {
    assertAuthority: vi.fn().mockResolvedValue(undefined),
    getMetadata: vi.fn().mockResolvedValue(metadata(null)),
    listChildren: vi.fn().mockResolvedValue({ sessions: [] }),
    ...overrides,
  };
}

function request(scoped: CloudAgentAuthority, path: CloudAgentManagementPath, rawInput: unknown) {
  return assertCloudAgentManagementRequest({
    env: {} as never,
    authority: scoped,
    userId: USER_ID,
    authToken: 'management-token',
    path,
    rawInput,
  });
}

const personalInputs: Record<CloudAgentManagementPath, unknown> = {
  listChildSessions: { limit: 20 },
  getSession: { cloudAgentSessionId: CHILD_ID },
  getMessageResult: {
    cloudAgentSessionId: CHILD_ID,
    messageId: MESSAGE_ID,
    expectedWorktreeId: WORKTREE_ID,
  },
  getEgressAudit: { cloudAgentSessionId: CHILD_ID, limit: 50 },
  interruptSession: { sessionId: CHILD_ID },
  getSessionMessagesPage: { sessionId: CHILD_ID },
  getSessionToolPartDetail: { sessionId: CHILD_ID, messageId: 'message', partId: 'part' },
  getPendingInteractions: { cloudAgentSessionId: CHILD_ID },
  answerQuestion: { sessionId: CHILD_ID, questionId: 'q', answers: [['yes']] },
  rejectQuestion: { sessionId: CHILD_ID, questionId: 'q' },
  listWorkspaceArtifacts: { cloudAgentSessionId: CHILD_ID },
  getWorkspaceArtifactDownloadUrl: { cloudAgentSessionId: CHILD_ID, relativePath: 'report.txt' },
  cancelQueuedMessage: { sessionId: CHILD_ID, messageId: MESSAGE_ID },
  createWorktreeChat: {
    sourceCloudAgentSessionId: CHILD_ID,
    operationKey: 'b3b74aec-101f-401e-95ed-47365f975ccb',
  },
  syncWorktreeBranch: { cloudAgentSessionId: CHILD_ID },
  restackWorktreeBranch: { cloudAgentSessionId: CHILD_ID },
  sendMessageV2: {
    cloudAgentSessionId: CHILD_ID,
    messageId: MESSAGE_ID,
    payload: promptPayload,
    autoCommit: true,
    expectedWorktreeId: WORKTREE_ID,
  },
};

const organizationInputs: Record<CloudAgentManagementPath, unknown> = {
  listChildSessions: { limit: 20, organizationId: ORG_ID },
  getSession: { cloudAgentSessionId: CHILD_ID, organizationId: ORG_ID },
  getMessageResult: {
    cloudAgentSessionId: CHILD_ID,
    messageId: MESSAGE_ID,
    expectedWorktreeId: WORKTREE_ID,
    organizationId: ORG_ID,
  },
  getEgressAudit: { cloudAgentSessionId: CHILD_ID, limit: 50, organizationId: ORG_ID },
  interruptSession: { sessionId: CHILD_ID, organizationId: ORG_ID },
  getSessionMessagesPage: { sessionId: CHILD_ID, organizationId: ORG_ID },
  getSessionToolPartDetail: {
    sessionId: CHILD_ID,
    messageId: 'message',
    partId: 'part',
    organizationId: ORG_ID,
  },
  getPendingInteractions: { cloudAgentSessionId: CHILD_ID, organizationId: ORG_ID },
  answerQuestion: {
    sessionId: CHILD_ID,
    questionId: 'q',
    answers: [['yes']],
    organizationId: ORG_ID,
  },
  rejectQuestion: { sessionId: CHILD_ID, questionId: 'q', organizationId: ORG_ID },
  listWorkspaceArtifacts: { cloudAgentSessionId: CHILD_ID, organizationId: ORG_ID },
  getWorkspaceArtifactDownloadUrl: {
    cloudAgentSessionId: CHILD_ID,
    relativePath: 'report.txt',
    organizationId: ORG_ID,
  },
  cancelQueuedMessage: { sessionId: CHILD_ID, messageId: MESSAGE_ID, organizationId: ORG_ID },
  createWorktreeChat: {
    sourceCloudAgentSessionId: CHILD_ID,
    operationKey: 'b3b74aec-101f-401e-95ed-47365f975ccb',
    kilocodeOrganizationId: ORG_ID,
  },
  syncWorktreeBranch: { cloudAgentSessionId: CHILD_ID, organizationId: ORG_ID },
  restackWorktreeBranch: { cloudAgentSessionId: CHILD_ID, organizationId: ORG_ID },
  sendMessageV2: {
    cloudAgentSessionId: CHILD_ID,
    messageId: MESSAGE_ID,
    payload: promptPayload,
    autoCommit: true,
    expectedWorktreeId: WORKTREE_ID,
    organizationId: ORG_ID,
  },
};

// The egress audit is scoped to an environment setup claim, so it is covered
// separately from the procedures every parent authority permits.
const paths = (Object.keys(personalInputs) as CloudAgentManagementPath[]).filter(
  path => path !== 'getEgressAudit'
);

beforeEach(() => {
  getSandboxSessionStubMock.mockReset();
  requireCurrentSessionAccessMock.mockReset();
  requireCurrentSessionAccessMock.mockResolvedValue({
    kiloSessionId: 'ses_12345678901234567890123456',
    organizationId: null,
  });
  getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) => {
    if (sessionId === PARENT_ID) return stub();
    return stub({
      getMetadata: vi.fn().mockResolvedValue(metadata(null)),
    });
  });
});

describe('management request against the real shared contract', () => {
  it.each(paths)('accepts the personal Worker path %s', async path => {
    const result = await request(authority(null), path, personalInputs[path]);
    if (path === 'listChildSessions') {
      expect(result).toBeUndefined();
    } else {
      expect(result).toMatchObject({ kiloUserId: USER_ID, cloudAgentSessionId: CHILD_ID });
    }
  });

  it.each(paths)('accepts the organization Worker path %s', async path => {
    requireCurrentSessionAccessMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: ORG_ID,
    });
    getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
      sessionId === PARENT_ID
        ? stub()
        : stub({ getMetadata: vi.fn().mockResolvedValue(metadata(ORG_ID)) })
    );

    const result = await request(authority(ORG_ID), path, organizationInputs[path]);
    if (path === 'listChildSessions') {
      expect(result).toBeUndefined();
    } else {
      expect(result).toMatchObject({
        kiloUserId: USER_ID,
        cloudAgentSessionId: CHILD_ID,
        organizationId: ORG_ID,
      });
    }
  });

  it.each([
    [
      'extra top-level field',
      {
        cloudAgentSessionId: CHILD_ID,
        messageId: MESSAGE_ID,
        extra: true,
      },
    ],
    [
      'extra nested payload field',
      {
        cloudAgentSessionId: CHILD_ID,
        messageId: MESSAGE_ID,
        payload: { ...promptPayload, extra: true },
      },
    ],
    [
      'non-prompt payload',
      {
        cloudAgentSessionId: CHILD_ID,
        messageId: MESSAGE_ID,
        payload: { type: 'command', command: 'status', arguments: '' },
      },
    ],
  ])('rejects %s on sendMessage', async (_name, rawInput) => {
    await expect(request(authority(null), 'sendMessageV2', rawInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it.each([
    ['getSession', { cloudAgentSessionId: 'workspace_invalid' }],
    ['getSession', { cloudAgentSessionId: CHILD_ID, stackOnWorktreeId: 'worktree_invalid' }],
    ['interruptSession', { sessionId: 'workspace_invalid' }],
    ['cancelQueuedMessage', { sessionId: 'workspace_invalid', messageId: MESSAGE_ID }],
    ['getMessageResult', { cloudAgentSessionId: 'workspace_invalid', messageId: MESSAGE_ID }],
    [
      'createWorktreeChat',
      {
        sourceCloudAgentSessionId: 'workspace_invalid',
        operationKey: 'b3b74aec-101f-401e-95ed-47365f975ccb',
      },
    ],
  ] as const)(
    'rejects malformed %s identifiers before parent or child lookups',
    async (path, rawInput) => {
      await expect(request(authority(null), path, rawInput)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(getSandboxSessionStubMock).not.toHaveBeenCalled();
      expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    }
  );

  it('rejects an organization field on a personal authority', async () => {
    await expect(
      request(authority(null), 'getSession', {
        cloudAgentSessionId: CHILD_ID,
        organizationId: ORG_ID,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects a missing organization field on an organization authority', async () => {
    await expect(
      request(authority(ORG_ID), 'getSession', { cloudAgentSessionId: CHILD_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects a mismatched organization field on an organization authority', async () => {
    await expect(
      request(authority(ORG_ID), 'getSession', {
        cloudAgentSessionId: CHILD_ID,
        organizationId: '22222222-2222-4222-8222-222222222222',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  describe('egress audit under an environment setup claim', () => {
    const environmentSetup = {
      runId: '33333333-3333-4333-8333-333333333333',
      environmentId: '44444444-4444-4444-8444-444444444444',
    };

    it('accepts a direct child for the personal path', async () => {
      await expect(
        request(authority(null, environmentSetup), 'getEgressAudit', personalInputs.getEgressAudit)
      ).resolves.toMatchObject({ kiloUserId: USER_ID, cloudAgentSessionId: CHILD_ID });
    });

    it('accepts a direct child for the organization path', async () => {
      requireCurrentSessionAccessMock.mockResolvedValue({
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: ORG_ID,
      });
      getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
        sessionId === PARENT_ID
          ? stub()
          : stub({ getMetadata: vi.fn().mockResolvedValue(metadata(ORG_ID)) })
      );

      await expect(
        request(
          authority(ORG_ID, environmentSetup),
          'getEgressAudit',
          organizationInputs.getEgressAudit
        )
      ).resolves.toMatchObject({
        kiloUserId: USER_ID,
        cloudAgentSessionId: CHILD_ID,
        organizationId: ORG_ID,
      });
    });

    it('rejects the procedure without the claim', async () => {
      await expect(
        request(authority(null), 'getEgressAudit', personalInputs.getEgressAudit)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('rejects a target that is not a direct child', async () => {
      getSandboxSessionStubMock.mockImplementation((_env, _owner, sessionId) =>
        sessionId === PARENT_ID
          ? stub()
          : stub({
              getMetadata: vi
                .fn()
                .mockResolvedValue({ ...metadata(null), parentCloudAgentSessionId: undefined }),
            })
      );

      await expect(
        request(authority(null, environmentSetup), 'getEgressAudit', personalInputs.getEgressAudit)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });
});
