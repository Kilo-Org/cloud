import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getWorkspaceStubMock, assertCloudAgentChildTargetMock, authorizeSidebarMock, statusMock } =
  vi.hoisted(() => ({
    getWorkspaceStubMock: vi.fn(),
    assertCloudAgentChildTargetMock: vi.fn(),
    authorizeSidebarMock: vi.fn(),
    statusMock: vi.fn(),
  }));

vi.mock('../../control-plane/workspace/workspace-stub.js', () => ({
  getWorkspaceStub: getWorkspaceStubMock,
}));

vi.mock('../../cloud-agent-child-management.js', () => ({
  assertCloudAgentChildTarget: assertCloudAgentChildTargetMock,
}));

import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from '../../cloud-agent-authority.js';
import type { TRPCContext } from '../../types.js';
import { router } from '../auth.js';
import { authorizeWorkspaceSidebar, workspaceSidebarStatus } from './workspace-sidebar.js';

const authority = {
  version: 1 as const,
  ownerId: 'owner',
  parentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  organizationId: null,
  authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

const listInput = { operation: { type: 'list' as const } };
const moveInput = {
  operation: {
    type: 'move' as const,
    childSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as const,
    worktreeId: 'worktree_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as const,
  },
};

function context(overrides: Partial<TRPCContext> = {}, withAuthority = true): TRPCContext {
  return {
    env: {} as TRPCContext['env'],
    request: new Request('https://worker.test/trpc/workspaceSidebar'),
    userId: 'owner',
    authToken: 'token',
    ...(withAuthority ? { cloudAgentAuthority: authority } : {}),
    ...overrides,
  };
}

beforeEach(() => {
  getWorkspaceStubMock.mockReset();
  assertCloudAgentChildTargetMock.mockReset();
  authorizeSidebarMock.mockReset();
  statusMock.mockReset();
  getWorkspaceStubMock.mockReturnValue({
    authorizeSidebar: authorizeSidebarMock,
    sidebarGrantStatus: statusMock,
  });
  assertCloudAgentChildTargetMock.mockResolvedValue(undefined);
});

describe('authorizeWorkspaceSidebar', () => {
  it('rejects a missing authority or mismatched owner before calling the stub', async () => {
    const noAuthority = router({ authorizeWorkspaceSidebar }).createCaller(context({}, false));
    await expect(noAuthority.authorizeWorkspaceSidebar(listInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
    });

    const wrongOwner = router({ authorizeWorkspaceSidebar }).createCaller(
      context({ userId: 'someone-else' })
    );
    await expect(wrongOwner.authorizeWorkspaceSidebar(listInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
    });
    expect(getWorkspaceStubMock).not.toHaveBeenCalled();
  });

  it('translates authority-denied stub errors to FORBIDDEN', async () => {
    authorizeSidebarMock.mockRejectedValue(new Error('Workspace authority denied'));
    const caller = router({ authorizeWorkspaceSidebar }).createCaller(context());
    await expect(caller.authorizeWorkspaceSidebar(listInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
    });
  });

  it('translates transient stub failures to SERVICE_UNAVAILABLE', async () => {
    authorizeSidebarMock.mockRejectedValue(new Error('network down'));
    const caller = router({ authorizeWorkspaceSidebar }).createCaller(context());
    await expect(caller.authorizeWorkspaceSidebar(listInput)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Workspace authority is temporarily unavailable',
    });
  });

  it('does not translate move child-target assertion errors', async () => {
    assertCloudAgentChildTargetMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'child target denied' })
    );
    const caller = router({ authorizeWorkspaceSidebar }).createCaller(context());
    await expect(caller.authorizeWorkspaceSidebar(moveInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'child target denied',
    });
    expect(getWorkspaceStubMock).not.toHaveBeenCalled();
  });

  it('authorizes a sidebar operation through the workspace stub', async () => {
    authorizeSidebarMock.mockResolvedValue({ token: 'proof-token' });
    const caller = router({ authorizeWorkspaceSidebar }).createCaller(context());
    await expect(caller.authorizeWorkspaceSidebar(listInput)).resolves.toEqual({
      token: 'proof-token',
    });
    expect(assertCloudAgentChildTargetMock).not.toHaveBeenCalled();
    expect(authorizeSidebarMock).toHaveBeenCalledWith({ authority, ...listInput });
  });

  it('asserts the child target before a move operation', async () => {
    authorizeSidebarMock.mockResolvedValue({ token: 'proof-token' });
    const caller = router({ authorizeWorkspaceSidebar }).createCaller(context());
    await caller.authorizeWorkspaceSidebar(moveInput);
    expect(assertCloudAgentChildTargetMock).toHaveBeenCalledWith({
      env: expect.anything(),
      authority,
      childSessionId: moveInput.operation.childSessionId,
      expectedWorktreeId: moveInput.operation.worktreeId,
    });
    expect(authorizeSidebarMock).toHaveBeenCalledWith({ authority, ...moveInput });
  });
});

describe('workspaceSidebarStatus', () => {
  it('rejects a mismatched owner before calling the stub', async () => {
    const caller = router({ workspaceSidebarStatus }).createCaller(context({ userId: 'other' }));
    await expect(caller.workspaceSidebarStatus({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
    });
    expect(getWorkspaceStubMock).not.toHaveBeenCalled();
  });

  it('returns the sidebar grant status', async () => {
    statusMock.mockResolvedValue({ allowed: true });
    const caller = router({ workspaceSidebarStatus }).createCaller(context());
    await expect(caller.workspaceSidebarStatus({})).resolves.toEqual({ allowed: true });
    expect(statusMock).toHaveBeenCalledWith(authority);
  });

  it('translates authority-denied stub errors to FORBIDDEN', async () => {
    statusMock.mockRejectedValue(new Error(`${CLOUD_AGENT_PARENT_AUTHORITY_DENIED}: expired`));
    const caller = router({ workspaceSidebarStatus }).createCaller(context());
    await expect(caller.workspaceSidebarStatus({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
    });
  });

  it('translates transient stub failures to SERVICE_UNAVAILABLE', async () => {
    statusMock.mockRejectedValue(new Error('timeout'));
    const caller = router({ workspaceSidebarStatus }).createCaller(context());
    await expect(caller.workspaceSidebarStatus({})).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Workspace authority is temporarily unavailable',
    });
  });
});
