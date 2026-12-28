import type {
  CloudAgentRootSessionSummary,
  CloudAgentWorkspaceSummary,
} from '@kilocode/session-ingest-contracts';
import type { AccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PreviewTargetResult } from '../../control-plane/sandbox/preview-target.js';
import { parseSessionMetadata, type SessionMetadata } from '../../persistence/session-metadata.js';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type { TRPCContext } from '../../types.js';

const { queryAccess, admitsOrganizationCredential } = vi.hoisted(() => ({
  queryAccess: vi.fn(),
  admitsOrganizationCredential: vi.fn(),
}));

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn(() => ({})) }));
vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleCloudAgentSession: queryAccess,
}));
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: admitsOrganizationCredential,
}));

import { appRouter } from '../../router.js';
import { withInteractiveSessionSso } from '../../interactive-session-sso.js';

const sessionId = 'workspace_12345678-1234-4234-8234-123456789abc';
const worktreeId = 'worktree_22345678-1234-4234-8234-123456789abc';
const kiloSessionId = 'ses_12345678901234567890123456';
const sandboxId = 'ses-12345678901234567890123456';
const userId = 'user_owner';
const orgId = '11111111-1111-4111-8111-111111111111';

const access: AccessibleCloudAgentSession = {
  kiloSessionId: 'kilo_root',
  organizationId: 'org_current',
};

const coordinates: PreviewTargetResult = {
  status: 'ok',
  coordinates: {
    transport: 'durable-object',
    provider: 'cloudflare-containers',
    logicalSandboxId: sandboxId,
    allocationRef: 'allocation-ref',
  },
};

function sessionMetadata(
  input: {
    platform?: string;
    userId?: string;
    orgId?: string;
    sessionId?: string;
    kiloSessionId?: string;
    sandboxId?: string | null;
    worktreeId?: string;
  } = {}
): SessionMetadata {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId ?? sessionId,
      userId: input.userId ?? userId,
      createdOnPlatform: input.platform ?? 'cloud-agent-web',
      ...(input.orgId === undefined ? {} : { orgId: input.orgId }),
    },
    auth: { kiloSessionId: input.kiloSessionId ?? kiloSessionId },
    agent: { mode: 'code', model: 'test-model' },
    workspace:
      input.sandboxId === null
        ? {
            sandboxProvider: 'cloudflare',
            worktreeId: input.worktreeId ?? worktreeId,
          }
        : {
            sandboxId: input.sandboxId ?? sandboxId,
            sandboxProvider: 'cloudflare-containers',
            worktreeId: input.worktreeId ?? worktreeId,
          },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function rootSession(
  overrides: Partial<CloudAgentRootSessionSummary> = {}
): CloudAgentRootSessionSummary {
  return {
    kiloSessionId,
    cloudAgentSessionId: sessionId,
    workspaceId: worktreeId,
    userId,
    organizationId: null,
    title: null,
    gitUrl: null,
    gitBranch: null,
    profileId: null,
    createdOnPlatform: 'cloud-agent-web',
    created: 1,
    updated: 1,
    ...overrides,
  };
}

function workspaceSummary(
  overrides: Partial<CloudAgentWorkspaceSummary> = {}
): CloudAgentWorkspaceSummary {
  return {
    workspaceId: worktreeId,
    userId,
    organizationId: null,
    name: null,
    repositoryProvider: 'github',
    gitUrl: 'https://github.com/Kilo-Org/cloud',
    gitBranch: 'main',
    profileId: null,
    deletionState: 'active',
    created: 1,
    updated: 1,
    lastActivity: 1,
    sessions: [rootSession()],
    nextSessionCursor: null,
    ...overrides,
  };
}

function setup(
  options: {
    user?: string;
    organizationId?: string | null;
    workspace?: CloudAgentWorkspaceSummary | null;
    metadata?: SessionMetadata | null;
    previewTarget?: PreviewTargetResult;
    legacyTokenOrganizationId?: string;
  } = {}
) {
  const contextUserId = options.user ?? userId;
  const organizationId = options.organizationId ?? null;
  const getCloudAgentWorkspace = vi.fn(async () =>
    options.workspace === undefined
      ? workspaceSummary({
          organizationId,
          sessions: [rootSession({ organizationId })],
        })
      : options.workspace
  );
  const getMetadata = vi.fn(async () =>
    options.metadata === undefined
      ? sessionMetadata({ ...(organizationId === null ? {} : { orgId: organizationId }) })
      : options.metadata
  );
  const previewTarget = vi.fn(async () => options.previewTarget ?? coordinates);
  const previewServices = vi.fn().mockResolvedValue({
    services: [{ port: 3001, name: 'Next.js' }],
    status: 'running',
  });
  const listPreviewServices = vi.fn().mockResolvedValue({
    services: [{ port: 3001, name: 'Next.js' }],
    status: 'running',
  });
  const sessionStub = { getMetadata, listPreviewServices };
  const session = { idFromName: vi.fn(name => name), get: vi.fn(() => sessionStub) };
  const sandbox = { getByName: vi.fn(() => ({ previewTarget, previewServices })) };
  const context = {
    userId: contextUserId,
    authToken: 'test-token',
    ...(options.legacyTokenOrganizationId === undefined
      ? {}
      : { legacyTokenOrganizationId: options.legacyTokenOrganizationId }),
    request: new Request('https://worker.test/trpc'),
    env: {
      HYPERDRIVE: { connectionString: 'postgresql://test' },
      SESSION_INGEST: { getCloudAgentWorkspace },
      SANDBOX_SESSION: session,
      SANDBOX_CONTROL: sandbox,
    },
  } as unknown as TRPCContext;
  return {
    caller: appRouter.createCaller(context),
    sessionStub,
    session,
    sandbox,
    getCloudAgentWorkspace,
    getMetadata,
    previewTarget,
    previewServices,
  };
}

describe('listPreviewServices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryAccess.mockResolvedValue(access);
    admitsOrganizationCredential.mockReset().mockResolvedValue(true);
  });

  describe('session target', () => {
    it('authorizes the current session and returns discovered services', async () => {
      const { caller, sessionStub } = setup();

      await expect(caller.listPreviewServices({ cloudAgentSessionId: sessionId })).resolves.toEqual(
        {
          services: [{ port: 3001, name: 'Next.js' }],
          status: 'running',
        }
      );
      expect(queryAccess).toHaveBeenCalledWith(expect.anything(), {
        kiloUserId: userId,
        cloudAgentSessionId: sessionId,
      });
      expect(sessionStub.listPreviewServices).toHaveBeenCalledTimes(1);
    });

    it('passes a known availability status through without inventing services', async () => {
      const { caller, sessionStub } = setup();
      sessionStub.listPreviewServices.mockResolvedValue({ services: [], status: 'not_running' });

      await expect(caller.listPreviewServices({ cloudAgentSessionId: sessionId })).resolves.toEqual(
        {
          services: [],
          status: 'not_running',
        }
      );
    });

    it('rejects a caller without current session access before touching the sandbox', async () => {
      const { caller, sessionStub } = setup({ user: 'user_other' });
      queryAccess.mockResolvedValue(null);

      await expect(
        caller.listPreviewServices({ cloudAgentSessionId: sessionId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(sessionStub.listPreviewServices).not.toHaveBeenCalled();
    });

    it('surfaces a discovery failure instead of returning an empty list', async () => {
      const { caller, sessionStub } = setup();
      sessionStub.listPreviewServices.mockRejectedValue(new Error('scan transport failed'));

      await expect(caller.listPreviewServices({ cloudAgentSessionId: sessionId })).rejects.toThrow(
        'scan transport failed'
      );
    });

    it('rejects non-workspace session ids at the input boundary', async () => {
      const { caller, sessionStub } = setup();

      await expect(
        caller.listPreviewServices({
          cloudAgentSessionId: 'agent_12345678-1234-4234-8234-123456789abc',
        } as never)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(sessionStub.listPreviewServices).not.toHaveBeenCalled();
    });
  });

  describe('worktree target', () => {
    it('resolves the workspace root sandbox and discovers its services in a single DO RPC', async () => {
      const { caller, sandbox, getCloudAgentWorkspace, previewTarget, previewServices } = setup();

      await expect(caller.listPreviewServices({ worktreeId })).resolves.toEqual({
        services: [{ port: 3001, name: 'Next.js' }],
        status: 'running',
      });
      expect(queryAccess).not.toHaveBeenCalled();
      expect(getCloudAgentWorkspace).toHaveBeenCalledWith({
        kiloUserId: userId,
        workspaceId: worktreeId,
        sessionLimit: 1,
      });
      expect(getCloudAgentWorkspace).toHaveBeenCalledTimes(1);
      expect(sandbox.getByName).toHaveBeenCalledTimes(1);
      expect(sandbox.getByName).toHaveBeenCalledWith(sandboxId);
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).toHaveBeenCalledTimes(1);
      expect(previewServices).toHaveBeenCalledWith({
        ownerId: userId,
        organizationId: null,
        scopeId: worktreeId,
      });
    });

    it('admits an organization scope in another case for a bound token', async () => {
      const { caller, previewServices } = setup({
        organizationId: orgId,
        legacyTokenOrganizationId: orgId,
      });

      await expect(
        caller.listPreviewServices({ worktreeId, organizationId: orgId.toUpperCase() })
      ).resolves.toEqual({
        services: [{ port: 3001, name: 'Next.js' }],
        status: 'running',
      });
      expect(previewServices).toHaveBeenCalledWith({
        ownerId: userId,
        organizationId: orgId,
        scopeId: worktreeId,
      });
    });

    it('passes the organization from the input through to the workspace scope', async () => {
      const { caller, previewTarget, previewServices } = setup({ organizationId: orgId });

      await expect(
        caller.listPreviewServices({ worktreeId, organizationId: orgId })
      ).resolves.toEqual({
        services: [{ port: 3001, name: 'Next.js' }],
        status: 'running',
      });
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).toHaveBeenCalledTimes(1);
      expect(previewServices).toHaveBeenCalledWith({
        ownerId: userId,
        organizationId: orgId,
        scopeId: worktreeId,
      });
    });

    it('refuses an input organization the caller SSO session did not sign through', async () => {
      const { caller, previewTarget, previewServices } = setup({ organizationId: orgId });
      admitsOrganizationCredential.mockResolvedValue(false);

      await expect(
        withInteractiveSessionSso({ amr: ['sso'], ssoOrganizationId: 'org_other' }, () =>
          caller.listPreviewServices({ worktreeId, organizationId: orgId })
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(admitsOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
        organizationId: orgId,
        amr: ['sso'],
        ssoOrganizationId: 'org_other',
      });
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).not.toHaveBeenCalled();
    });

    it('admits an input organization the caller SSO session signed through', async () => {
      const { caller, previewTarget, previewServices } = setup({ organizationId: orgId });

      await expect(
        withInteractiveSessionSso({ amr: ['sso'], ssoOrganizationId: 'org_target' }, () =>
          caller.listPreviewServices({ worktreeId, organizationId: orgId })
        )
      ).resolves.toEqual({
        services: [{ port: 3001, name: 'Next.js' }],
        status: 'running',
      });
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).toHaveBeenCalledTimes(1);
      expect(previewServices).toHaveBeenCalledWith({
        ownerId: userId,
        organizationId: orgId,
        scopeId: worktreeId,
      });
    });

    it('denies a worktree the caller does not own before touching the sandbox', async () => {
      const { caller, getMetadata, previewTarget, previewServices } = setup({
        workspace: workspaceSummary({ userId: 'user_other' }),
      });

      await expect(caller.listPreviewServices({ worktreeId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(getMetadata).not.toHaveBeenCalled();
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).not.toHaveBeenCalled();
    });

    it('denies an outsider to an SSO-required organization workspace without revealing the SSO policy', async () => {
      const { caller, getMetadata, previewTarget, previewServices } = setup({
        organizationId: orgId,
        workspace: workspaceSummary({
          userId: 'user_other',
          organizationId: orgId,
          sessions: [rootSession({ organizationId: orgId })],
        }),
      });
      admitsOrganizationCredential.mockResolvedValue(false);

      await expect(
        withInteractiveSessionSso({ amr: ['sso'], ssoOrganizationId: 'org_other' }, () =>
          caller.listPreviewServices({ worktreeId, organizationId: orgId })
        )
      ).rejects.toThrow('Workspace access denied');
      expect(admitsOrganizationCredential).not.toHaveBeenCalled();
      expect(getMetadata).not.toHaveBeenCalled();
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).not.toHaveBeenCalled();
    });

    it('tells an authorized workspace member lacking SSO that the organization requires SSO sign-in', async () => {
      const { caller, getMetadata, previewTarget, previewServices } = setup({
        organizationId: orgId,
      });
      admitsOrganizationCredential.mockResolvedValue(false);

      await expect(
        withInteractiveSessionSso({ amr: ['sso'], ssoOrganizationId: 'org_other' }, () =>
          caller.listPreviewServices({ worktreeId, organizationId: orgId })
        )
      ).rejects.toThrow('This organization requires SSO sign-in');
      expect(admitsOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
        organizationId: orgId,
        amr: ['sso'],
        ssoOrganizationId: 'org_other',
      });
      expect(getMetadata).not.toHaveBeenCalled();
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).not.toHaveBeenCalled();
    });

    it('passes a stopped sandbox status through from the single DO RPC', async () => {
      const { caller, previewTarget, previewServices } = setup();
      previewServices.mockResolvedValueOnce({ services: [], status: 'not_running' });

      await expect(caller.listPreviewServices({ worktreeId })).resolves.toEqual({
        services: [],
        status: 'not_running',
      });
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).toHaveBeenCalledTimes(1);
    });

    it('passes a sandbox that is still preparing status through from the single DO RPC', async () => {
      const { caller, previewTarget, previewServices } = setup();
      previewServices.mockResolvedValueOnce({ services: [], status: 'not_ready' });

      await expect(caller.listPreviewServices({ worktreeId })).resolves.toEqual({
        services: [],
        status: 'not_ready',
      });
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).toHaveBeenCalledTimes(1);
    });

    it('returns not_running without touching the sandbox when the workspace has no root session', async () => {
      const { caller, sandbox, previewTarget, previewServices } = setup({
        workspace: workspaceSummary({ sessions: [] }),
      });

      await expect(caller.listPreviewServices({ worktreeId })).resolves.toEqual({
        services: [],
        status: 'not_running',
      });
      expect(sandbox.getByName).not.toHaveBeenCalled();
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).not.toHaveBeenCalled();
    });

    it('returns not_ready without touching the sandbox when root session metadata is absent', async () => {
      const { caller, sandbox, previewTarget, previewServices } = setup({ metadata: null });

      await expect(caller.listPreviewServices({ worktreeId })).resolves.toEqual({
        services: [],
        status: 'not_ready',
      });
      expect(sandbox.getByName).not.toHaveBeenCalled();
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).not.toHaveBeenCalled();
    });

    it('returns unsupported without touching the sandbox for an ineligible session', async () => {
      const { caller, sandbox, previewTarget, previewServices } = setup({
        metadata: sessionMetadata({ platform: 'api' }),
      });

      await expect(caller.listPreviewServices({ worktreeId })).resolves.toEqual({
        services: [],
        status: 'unsupported',
      });
      expect(sandbox.getByName).not.toHaveBeenCalled();
      expect(previewTarget).not.toHaveBeenCalled();
      expect(previewServices).not.toHaveBeenCalled();
    });

    it('rejects a malformed worktree id at the input boundary', async () => {
      const { caller, previewTarget } = setup();

      await expect(
        caller.listPreviewServices({ worktreeId: 'worktree_nope' } as never)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(previewTarget).not.toHaveBeenCalled();
    });

    it('rejects a target naming both a worktree and a session', async () => {
      const { caller, previewTarget } = setup();

      await expect(
        caller.listPreviewServices({ worktreeId, cloudAgentSessionId: sessionId } as never)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(previewTarget).not.toHaveBeenCalled();
    });
  });
});
