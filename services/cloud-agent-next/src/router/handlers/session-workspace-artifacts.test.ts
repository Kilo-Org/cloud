import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_READ_UNAVAILABLE_MESSAGES } from '@kilocode/app-shared/cloud-agent-error';
import type { AccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import type {
  ListWorkspaceArtifactsOutput,
  WorkspaceArtifactEntry,
} from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import type { TRPCContext, ValidatedSessionAccess } from '../../types.js';

const { queryAccess, createR2Client, getSignedURL } = vi.hoisted(() => ({
  queryAccess: vi.fn(),
  createR2Client: vi.fn(),
  getSignedURL: vi.fn(),
}));

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn(() => ({})) }));
vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleCloudAgentSession: queryAccess,
}));
vi.mock('@kilocode/worker-utils/r2-client', () => ({ createR2Client }));

import { logger } from '../../logger.js';
import { appRouter } from '../../router.js';
import {
  WORKSPACE_ARTIFACT_DOWNLOAD_UNREGISTERED_LOG_TAG,
  WORKSPACE_ARTIFACTS_RETIRED_SHARED_LOG_TAG,
  type RetiredSharedArtifactReason,
} from './session-workspace-artifacts.js';

type EmittedLog = Record<string, unknown> & { tags?: Record<string, unknown> };

const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
const setTags = vi.spyOn(logger, 'setTags');

const sessionId = 'workspace_12345678-1234-1234-1234-123456789abc';
const legacySessionId = 'agent_12345678-1234-1234-1234-123456789abc';
const sandboxId = 'ses-0123456789abcdef';
const access: AccessibleCloudAgentSession = {
  kiloSessionId: 'kilo_root',
  organizationId: 'org_current',
};
const entry: WorkspaceArtifactEntry = {
  relativePath: 'reports/weekly.pdf',
  contentHash: 'a'.repeat(64),
  sizeBytes: 1_024,
  contentType: 'application/pdf',
  updatedAt: 1_760_000_000_000,
};
const list: ListWorkspaceArtifactsOutput = { revision: 3, entries: [entry] };
const metadata = {
  identity: { sessionId, userId: 'user_owner', orgId: 'org_current' },
  workspace: { sandboxId },
} as unknown as SessionMetadata;

function setup(
  options: {
    userId?: string;
    metadata?: SessionMetadata | null;
    env?: Record<string, unknown>;
    authority?: CloudAgentAuthority;
    validatedSessionAccess?: ValidatedSessionAccess;
  } = {}
) {
  const sessionStub = { getMetadata: vi.fn().mockResolvedValue(metadata) };
  const session = { idFromName: vi.fn(name => name), get: vi.fn(() => sessionStub) };
  const controlStub = {
    listWorkspaceArtifacts: vi.fn().mockResolvedValue(list),
    getWorkspaceArtifact: vi.fn().mockResolvedValue({
      objectKey: `${sandboxId}/object`,
      entry,
    }),
    deleteWorkspaceArtifactForUser: vi.fn().mockResolvedValue({ status: 'deleted', revision: 4 }),
  };
  const control = { getByName: vi.fn(() => controlStub) };
  const workspaceStub = { assertAuthority: vi.fn().mockResolvedValue(undefined) };
  const workspace = { idFromName: vi.fn(name => name), get: vi.fn(() => workspaceStub) };

  if (options.metadata !== undefined) {
    sessionStub.getMetadata.mockResolvedValue(options.metadata);
  } else if (options.authority !== undefined) {
    sessionStub.getMetadata.mockResolvedValue({
      identity: {
        sessionId,
        userId: options.authority.ownerId,
        orgId: options.authority.organizationId,
      },
      workspace: { sandboxId },
      parentCloudAgentSessionId: options.authority.parentSessionId,
    } as unknown as SessionMetadata);
  }
  createR2Client.mockReturnValue({ getSignedURL });
  getSignedURL.mockResolvedValue('https://account.r2.cloudflarestorage.com/signed');

  const context = {
    userId: options.userId ?? 'user_owner',
    authToken: 'test-token',
    request: new Request('https://worker.test/trpc'),
    ...(options.authority === undefined ? {} : { cloudAgentAuthority: options.authority }),
    ...(options.validatedSessionAccess === undefined
      ? {}
      : { validatedSessionAccess: options.validatedSessionAccess }),
    env: {
      HYPERDRIVE: { connectionString: 'postgresql://test' },
      SANDBOX_SESSION: session,
      SANDBOX_CONTROL: control,
      CLOUD_AGENT_WORKSPACE: workspace,
      R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
      WORKSPACE_ARTIFACTS_BUCKET_NAME: 'cloud-agent-workspace-artifacts',
      R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID: 'test-access-key',
      R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: 'test-secret-key',
      ...options.env,
    },
  } as unknown as TRPCContext;

  return {
    caller: appRouter.createCaller(context),
    session,
    sessionStub,
    control,
    controlStub,
    workspace,
    workspaceStub,
  };
}

describe('Worker workspace artifact procedures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryAccess.mockResolvedValue(access);
  });

  function emittedArtifactLogs(): EmittedLog[] {
    return consoleLog.mock.calls
      .map(call => call[0])
      .filter(
        (entry): entry is EmittedLog =>
          typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      );
  }

  function retiredArtifactReads(): EmittedLog[] {
    return emittedArtifactLogs().filter(
      entry => entry.logTag === WORKSPACE_ARTIFACTS_RETIRED_SHARED_LOG_TAG
    );
  }

  function expectRetiredReadEvent(reason: RetiredSharedArtifactReason) {
    const events = retiredArtifactReads();
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event).toMatchObject({
      logTag: WORKSPACE_ARTIFACTS_RETIRED_SHARED_LOG_TAG,
      reason,
      level: 'info',
    });
    expect(event.tags).toMatchObject({ source: 'listWorkspaceArtifacts' });
    for (const identityTag of ['userId', 'sessionId', 'sandboxId']) {
      expect(event.tags).not.toHaveProperty(identityTag);
    }
  }

  describe('listWorkspaceArtifacts', () => {
    it('replays only the metadata lookup after a confirmed internal error', async () => {
      const harness = setup();
      const stale = {
        getMetadata: vi.fn().mockRejectedValue(new Error('internal error; reference = example')),
      };
      harness.session.get.mockReturnValueOnce(stale);
      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).resolves.toEqual(list);
      expect(stale.getMetadata).toHaveBeenCalledOnce();
      expect(harness.sessionStub.getMetadata).toHaveBeenCalledOnce();
      expect(harness.session.idFromName.mock.calls).toEqual([
        [`user_owner:${sessionId}`],
        [`user_owner:${sessionId}`],
      ]);
      expect(harness.controlStub.listWorkspaceArtifacts).toHaveBeenCalledOnce();
    });

    it('does not give the artifact index RPC a new retry', async () => {
      const harness = setup();
      const failure = new Error('internal error; reference = example');
      harness.controlStub.listWorkspaceArtifacts.mockRejectedValueOnce(failure);
      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).rejects.toMatchObject({ cause: failure });
      expect(harness.controlStub.listWorkspaceArtifacts).toHaveBeenCalledOnce();
    });
    it('resolves the session sandbox and returns the index without preparing a sandbox', async () => {
      const harness = setup();

      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).resolves.toEqual(list);

      expect(queryAccess).toHaveBeenCalledWith(expect.anything(), {
        kiloUserId: 'user_owner',
        cloudAgentSessionId: sessionId,
      });
      expect(harness.session.idFromName).toHaveBeenCalledWith(`user_owner:${sessionId}`);
      expect(harness.control.getByName).toHaveBeenCalledWith(sandboxId);
      expect(harness.controlStub.listWorkspaceArtifacts).toHaveBeenCalledTimes(1);
      expect(retiredArtifactReads()).toEqual([]);
      expect(setTags).toHaveBeenCalledWith({
        userId: 'user_owner',
        sessionId,
        sandboxId,
      });
    });

    it('derives the deterministic sandbox id when the session has no workspace sandbox yet', async () => {
      const harness = setup({
        metadata: {
          ...metadata,
          workspace: undefined,
        } as unknown as SessionMetadata,
      });

      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).resolves.toEqual(list);

      expect(harness.control.getByName).toHaveBeenCalledWith(expect.stringMatching(/^ses-/));
    });

    it.each([
      ['org-0123456789abcdef', 'shared-sandbox-id'],
      ['usr-0123456789abcdef', 'shared-sandbox-id'],
      ['legacy__shared', 'legacy-shared-sandbox-id'],
    ] as const)(
      'answers an empty index for retired shared sandbox %s',
      async (sharedSandboxId, reason) => {
        const harness = setup({
          metadata: {
            ...metadata,
            workspace: { sandboxId: sharedSandboxId },
          } as unknown as SessionMetadata,
        });
        await expect(
          harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
        ).resolves.toEqual({ revision: 0, entries: [] });
        expect(harness.control.getByName).not.toHaveBeenCalled();
        expectRetiredReadEvent(reason);
      }
    );

    it.each([
      { sandboxKind: 'shared' },
      { sandboxAllocation: 'cloudflare-shared' },
      { sandboxRoute: { kind: 'shared' } },
    ])(
      'answers an empty index for placed sandboxes with a retired shared marker %j',
      async marker => {
        const harness = setup({
          metadata: {
            ...metadata,
            workspace: { sandboxId: 'sbx-0123456789abcdef', ...marker },
          } as unknown as SessionMetadata,
        });

        await expect(
          harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
        ).resolves.toEqual({ revision: 0, entries: [] });
        expectRetiredReadEvent('legacy-workspace');
        await expect(
          harness.caller.getWorkspaceArtifactDownloadUrl({
            cloudAgentSessionId: sessionId,
            relativePath: entry.relativePath,
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(
          harness.caller.deleteWorkspaceArtifact({
            cloudAgentSessionId: sessionId,
            relativePath: entry.relativePath,
            expectedHash: entry.contentHash,
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(harness.control.getByName).not.toHaveBeenCalled();
        expect(getSignedURL).not.toHaveBeenCalled();
      }
    );

    it('rejects an unauthenticated request before access lookup or DO routing', async () => {
      const harness = setup({ userId: '' });
      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(queryAccess).not.toHaveBeenCalled();
      expect(harness.session.get).not.toHaveBeenCalled();
      expect(harness.control.getByName).not.toHaveBeenCalled();
    });

    it('rejects denied access before reading Session DO metadata or resolving the sandbox', async () => {
      queryAccess.mockResolvedValue(null);
      const harness = setup();
      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(harness.session.get).not.toHaveBeenCalled();
      expect(harness.sessionStub.getMetadata).not.toHaveBeenCalled();
      expect(harness.control.getByName).not.toHaveBeenCalled();
    });

    it('waits for session access before reading Session DO metadata', async () => {
      const accessGate = Promise.withResolvers<AccessibleCloudAgentSession | null>();
      queryAccess.mockReturnValue(accessGate.promise);
      const harness = setup();

      const reading = harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId });
      await vi.waitFor(() => expect(queryAccess).toHaveBeenCalledTimes(1));
      expect(harness.sessionStub.getMetadata).not.toHaveBeenCalled();
      expect(harness.control.getByName).not.toHaveBeenCalled();

      accessGate.resolve(access);
      await expect(reading).resolves.toEqual(list);
      expect(harness.sessionStub.getMetadata).toHaveBeenCalledOnce();
      expect(harness.controlStub.listWorkspaceArtifacts).toHaveBeenCalledOnce();
    });

    it('starts the Session DO metadata read for validated access without prefetched metadata', async () => {
      const harness = setup({
        validatedSessionAccess: {
          kiloSessionId: access.kiloSessionId,
          organizationId: access.organizationId,
          kiloUserId: 'user_owner',
          cloudAgentSessionId: sessionId,
        },
      });

      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).resolves.toEqual(list);
      expect(queryAccess).not.toHaveBeenCalled();
      expect(harness.sessionStub.getMetadata).toHaveBeenCalledOnce();
      expect(harness.controlStub.listWorkspaceArtifacts).toHaveBeenCalledOnce();
    });

    it('reuses matching validated metadata without a speculative Session DO read', async () => {
      const harness = setup({
        validatedSessionAccess: {
          kiloSessionId: access.kiloSessionId,
          organizationId: access.organizationId,
          kiloUserId: 'user_owner',
          cloudAgentSessionId: sessionId,
          sessionMetadata: metadata,
        },
      });

      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).resolves.toEqual(list);
      expect(harness.sessionStub.getMetadata).not.toHaveBeenCalled();
      expect(harness.controlStub.listWorkspaceArtifacts).toHaveBeenCalledOnce();
    });

    it('does not reuse validated metadata for a different session', async () => {
      const foreignMetadata = {
        ...metadata,
        workspace: { sandboxId: 'ses-foreign-sandbox' },
      } as unknown as SessionMetadata;
      const harness = setup({
        validatedSessionAccess: {
          kiloSessionId: 'kilo_foreign',
          organizationId: 'org_current',
          kiloUserId: 'user_owner',
          cloudAgentSessionId: 'workspace_ffffffff-ffff-4fff-8fff-ffffffffffff',
          sessionMetadata: foreignMetadata,
        },
      });

      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).resolves.toEqual(list);
      expect(harness.sessionStub.getMetadata).toHaveBeenCalledOnce();
      expect(harness.control.getByName).toHaveBeenCalledWith(sandboxId);
      expect(harness.controlStub.listWorkspaceArtifacts).toHaveBeenCalledOnce();
    });

    it('answers a session its DO has not registered yet as a retryable read', async () => {
      const harness = setup({ metadata: null });

      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: SESSION_READ_UNAVAILABLE_MESSAGES.workspaceArtifacts,
      });
      expect(harness.control.getByName).not.toHaveBeenCalled();
    });

    it('fails closed when the access lookup is unavailable', async () => {
      queryAccess.mockRejectedValueOnce(new Error('database unavailable'));
      const harness = setup();
      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(harness.sessionStub.getMetadata).not.toHaveBeenCalled();
      expect(harness.control.getByName).not.toHaveBeenCalled();
    });

    it('keeps the access refusal even when a metadata read would fail', async () => {
      queryAccess.mockResolvedValue(null);
      const harness = setup();
      harness.sessionStub.getMetadata.mockRejectedValue(new Error('metadata read failed'));
      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(harness.sessionStub.getMetadata).not.toHaveBeenCalled();
      expect(harness.control.getByName).not.toHaveBeenCalled();
    });

    it('keeps the access lookup failure even when a metadata read would fail', async () => {
      queryAccess.mockRejectedValueOnce(new Error('database unavailable'));
      const harness = setup();
      harness.sessionStub.getMetadata.mockRejectedValue(new Error('metadata read failed'));
      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(harness.sessionStub.getMetadata).not.toHaveBeenCalled();
      expect(harness.control.getByName).not.toHaveBeenCalled();
    });

    it('rejects a session owned by another user before routing to the sandbox', async () => {
      const harness = setup({
        metadata: {
          ...metadata,
          identity: { sessionId, userId: 'user_other', orgId: 'org_current' },
        } as unknown as SessionMetadata,
      });
      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: sessionId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(harness.control.getByName).not.toHaveBeenCalled();
    });

    it('rejects retired session ids before authorization', async () => {
      const harness = setup();
      await expect(
        harness.caller.listWorkspaceArtifacts({ cloudAgentSessionId: legacySessionId })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(queryAccess).not.toHaveBeenCalled();
      expect(harness.session.get).not.toHaveBeenCalled();
    });
  });

  describe('getWorkspaceArtifactDownloadUrl', () => {
    it('signs a forced attachment with an RFC 5987 filename', async () => {
      const harness = setup();
      const relativePath = 'reports/week (final).pdf';

      const result = await harness.caller.getWorkspaceArtifactDownloadUrl({
        cloudAgentSessionId: sessionId,
        relativePath,
      });

      expect(harness.controlStub.getWorkspaceArtifact).toHaveBeenCalledWith(relativePath);
      expect(getSignedURL).toHaveBeenCalledWith(
        'cloud-agent-workspace-artifacts',
        `${sandboxId}/object`,
        300,
        {
          responseContentDisposition: "attachment; filename*=UTF-8''week%20%28final%29.pdf",
        }
      );
      expect(result.url).toBe('https://account.r2.cloudflarestorage.com/signed');
      expect(result.expiresAt).toBeGreaterThan(Date.now() - 1_000);
    });

    it.each([
      ['text/html', 'report.html'],
      ['image/svg+xml', 'diagram.svg'],
      ['application/xml', 'data.xml'],
      ['application/xhtml+xml', 'page.xhtml'],
    ])('forces %s to octet-stream', async (contentType, relativePath) => {
      const harness = setup();
      harness.controlStub.getWorkspaceArtifact.mockResolvedValue({
        objectKey: `${sandboxId}/object`,
        entry: { ...entry, relativePath, contentType },
      });

      await harness.caller.getWorkspaceArtifactDownloadUrl({
        cloudAgentSessionId: sessionId,
        relativePath,
      });

      expect(getSignedURL).toHaveBeenCalledWith(
        'cloud-agent-workspace-artifacts',
        `${sandboxId}/object`,
        300,
        expect.objectContaining({ responseContentType: 'application/octet-stream' })
      );
    });

    it('does not override the content type for safe files', async () => {
      const harness = setup();

      await harness.caller.getWorkspaceArtifactDownloadUrl({
        cloudAgentSessionId: sessionId,
        relativePath: entry.relativePath,
      });

      expect(getSignedURL).toHaveBeenCalledWith(
        'cloud-agent-workspace-artifacts',
        `${sandboxId}/object`,
        300,
        { responseContentDisposition: "attachment; filename*=UTF-8''weekly.pdf" }
      );
    });

    it('signs with the key pair read for the request, so a rotated pair takes effect', async () => {
      const getBundle = vi.fn(async () => ({
        status: 'ok' as const,
        workload: 'cloud-agent-next',
        environment: 'production' as const,
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-12-07T00:00:00.000Z',
        secrets: {
          R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID: { value: 'bundle-access-key', version: 1 },
          R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: { value: 'bundle-secret-key', version: 1 },
        },
        missing: [],
      }));
      const harness = setup({
        env: {
          ENVIRONMENT: 'production',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
          STS: { getBundle, mintTokens: vi.fn() },
        },
      });

      await harness.caller.getWorkspaceArtifactDownloadUrl({
        cloudAgentSessionId: sessionId,
        relativePath: entry.relativePath,
      });

      expect(createR2Client).toHaveBeenCalledWith({
        accessKeyId: 'bundle-access-key',
        secretAccessKey: 'bundle-secret-key',
        endpoint: 'https://account.r2.cloudflarestorage.com',
      });
    });

    it('signs with the phase-one key id while the bundle has not projected the grant', async () => {
      const getBundle = vi.fn(async () => ({
        status: 'ok' as const,
        workload: 'cloud-agent-next',
        environment: 'production' as const,
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-12-07T00:00:00.000Z',
        secrets: {
          R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: { value: 'bundle-secret-key', version: 1 },
        },
        missing: ['R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID'],
      }));
      const harness = setup({
        env: {
          ENVIRONMENT: 'production',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
          STS: { getBundle, mintTokens: vi.fn() },
        },
      });

      await harness.caller.getWorkspaceArtifactDownloadUrl({
        cloudAgentSessionId: sessionId,
        relativePath: entry.relativePath,
      });

      expect(createR2Client).toHaveBeenCalledWith({
        accessKeyId: '0ebd35a0ab4771f6d230dd09364e0cc0',
        secretAccessKey: 'bundle-secret-key',
        endpoint: 'https://account.r2.cloudflarestorage.com',
      });
    });

    it('rejects an unknown path without signing a URL', async () => {
      const harness = setup();
      harness.controlStub.getWorkspaceArtifact.mockResolvedValue(null);

      await expect(
        harness.caller.getWorkspaceArtifactDownloadUrl({
          cloudAgentSessionId: sessionId,
          relativePath: 'missing.pdf',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(createR2Client).not.toHaveBeenCalled();
      expect(getSignedURL).not.toHaveBeenCalled();
    });

    it('returns an explicit error when download signing is not configured', async () => {
      const harness = setup({
        env: {
          R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID: undefined,
          R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: undefined,
        },
      });

      await expect(
        harness.caller.getWorkspaceArtifactDownloadUrl({
          cloudAgentSessionId: sessionId,
          relativePath: entry.relativePath,
        })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Workspace artifact downloads are not configured',
      });
      expect(harness.control.getByName).not.toHaveBeenCalled();
      expect(harness.controlStub.getWorkspaceArtifact).not.toHaveBeenCalled();
      expect(getSignedURL).not.toHaveBeenCalled();
    });

    it.each([
      ['an invalid secrets source', { ENVIRONMENT: 'development', SECRETS_SOURCE: 'infisical' }],
      ['a missing STS binding', { ENVIRONMENT: 'production' }],
      ['an empty legacy access key', { R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID: '' }],
      ['an empty legacy secret', { R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: '' }],
    ])('fails fast for %s without invoking SandboxControl', async (_name, env) => {
      const harness = setup({ env });

      await expect(
        harness.caller.getWorkspaceArtifactDownloadUrl({
          cloudAgentSessionId: sessionId,
          relativePath: entry.relativePath,
        })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Workspace artifact downloads are not configured',
      });
      expect(harness.control.getByName).not.toHaveBeenCalled();
      expect(harness.controlStub.getWorkspaceArtifact).not.toHaveBeenCalled();
      expect(getSignedURL).not.toHaveBeenCalled();
    });

    it('starts R2 credential retrieval and artifact lookup concurrently', async () => {
      const bundle = Promise.withResolvers<Record<string, unknown>>();
      const getBundle = vi.fn(() => bundle.promise);
      const harness = setup({
        env: {
          ENVIRONMENT: 'production',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
          STS: { getBundle, mintTokens: vi.fn() },
        },
      });

      const pending = harness.caller.getWorkspaceArtifactDownloadUrl({
        cloudAgentSessionId: sessionId,
        relativePath: entry.relativePath,
      });
      const outcome = await Promise.race([
        vi
          .waitFor(
            () =>
              expect(harness.controlStub.getWorkspaceArtifact).toHaveBeenCalledWith(
                entry.relativePath
              ),
            { timeout: 200 }
          )
          .then(() => 'started' as const),
        new Promise<'waiting'>(resolve => setTimeout(() => resolve('waiting'), 300)),
      ]);
      bundle.resolve({
        status: 'ok',
        workload: 'cloud-agent-next',
        environment: 'production',
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-12-07T00:00:00.000Z',
        secrets: {
          R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID: { value: 'bundle-access-key', version: 1 },
          R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: { value: 'bundle-secret-key', version: 1 },
        },
        missing: [],
      });

      await expect(pending).resolves.toMatchObject({
        url: 'https://account.r2.cloudflarestorage.com/signed',
      });
      expect(outcome).toBe('started');
      expect(getBundle).toHaveBeenCalledOnce();
    });

    it('returns PRECONDITION_FAILED before NOT_FOUND when STS credentials are missing', async () => {
      const getBundle = vi.fn(async () => ({
        status: 'ok' as const,
        workload: 'cloud-agent-next',
        environment: 'production' as const,
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-12-07T00:00:00.000Z',
        secrets: {
          R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: { value: '', version: 1 },
        },
        missing: ['R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID'],
      }));
      const harness = setup({
        env: {
          ENVIRONMENT: 'production',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
          STS: { getBundle, mintTokens: vi.fn() },
        },
      });
      harness.controlStub.getWorkspaceArtifact.mockResolvedValue(null);

      await expect(
        harness.caller.getWorkspaceArtifactDownloadUrl({
          cloudAgentSessionId: sessionId,
          relativePath: 'missing.pdf',
        })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Workspace artifact downloads are not configured',
      });
      expect(harness.controlStub.getWorkspaceArtifact).toHaveBeenCalledOnce();
      expect(getSignedURL).not.toHaveBeenCalled();
    });

    it('rejects denied access before looking up the object', async () => {
      queryAccess.mockResolvedValue(null);
      const harness = setup();

      await expect(
        harness.caller.getWorkspaceArtifactDownloadUrl({
          cloudAgentSessionId: sessionId,
          relativePath: entry.relativePath,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(harness.controlStub.getWorkspaceArtifact).not.toHaveBeenCalled();
      expect(getSignedURL).not.toHaveBeenCalled();
    });

    it('answers a session its DO has not registered yet as a retryable read', async () => {
      const harness = setup({ metadata: null });

      await expect(
        harness.caller.getWorkspaceArtifactDownloadUrl({
          cloudAgentSessionId: sessionId,
          relativePath: entry.relativePath,
        })
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: SESSION_READ_UNAVAILABLE_MESSAGES.workspaceArtifacts,
      });
      expect(harness.control.getByName).not.toHaveBeenCalled();
      expect(harness.controlStub.getWorkspaceArtifact).not.toHaveBeenCalled();
      expect(getSignedURL).not.toHaveBeenCalled();

      const counted = emittedArtifactLogs().filter(
        logged => logged.logTag === WORKSPACE_ARTIFACT_DOWNLOAD_UNREGISTERED_LOG_TAG
      );
      expect(counted).toHaveLength(1);
      expect(counted[0]).toMatchObject({ level: 'info' });
      expect(counted[0]?.tags).toMatchObject({ source: 'getWorkspaceArtifactDownloadUrl' });
      for (const identityTag of ['userId', 'sessionId', 'sandboxId']) {
        expect(counted[0]?.tags).not.toHaveProperty(identityTag);
      }
    });

    it.each([
      '../escape.txt',
      'reports/../../escape.txt',
      '/etc/passwd',
      'reports//summary.pdf',
      'reports\\summary.pdf',
      '.git/config',
    ])('refuses the invalid path %s before the access lookup', async relativePath => {
      const harness = setup();

      await expect(
        harness.caller.getWorkspaceArtifactDownloadUrl({
          cloudAgentSessionId: sessionId,
          relativePath,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(queryAccess).not.toHaveBeenCalled();
      expect(harness.control.getByName).not.toHaveBeenCalled();
      expect(harness.controlStub.getWorkspaceArtifact).not.toHaveBeenCalled();
    });

    describe('with a scoped Cloud Agent authority', () => {
      const scopedSessionId = 'workspace_12345678-1234-4234-8234-123456789abc';
      const parentSessionId = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const authority: CloudAgentAuthority = {
        version: 1,
        ownerId: 'user_owner',
        parentSessionId,
        organizationId: 'org_current',
        authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
      const scopedMetadata = {
        identity: { sessionId: scopedSessionId, userId: 'user_owner', orgId: 'org_current' },
        workspace: { sandboxId },
        parentCloudAgentSessionId: parentSessionId,
      } as unknown as SessionMetadata;

      it.each(['../x', 'reports/../../x', '/etc/passwd', '.git/config', 'node_modules/x.js'])(
        'answers the invalid path %s as BAD_REQUEST before any authorization lookup',
        async relativePath => {
          const harness = setup({ authority, metadata: scopedMetadata });

          await expect(
            harness.caller.getWorkspaceArtifactDownloadUrl({
              cloudAgentSessionId: scopedSessionId,
              relativePath,
              organizationId: 'org_current',
            })
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
          // The path refusal runs after the scope binding and before the parent
          // authority and child metadata lookups.
          expect(harness.workspace.get).not.toHaveBeenCalled();
          expect(harness.workspaceStub.assertAuthority).not.toHaveBeenCalled();
          expect(queryAccess).not.toHaveBeenCalled();
          expect(harness.session.get).not.toHaveBeenCalled();
          expect(harness.sessionStub.getMetadata).not.toHaveBeenCalled();
          expect(harness.control.getByName).not.toHaveBeenCalled();
          expect(harness.controlStub.getWorkspaceArtifact).not.toHaveBeenCalled();
        }
      );

      it('reuses validated child metadata on delegated list without a second Session DO read', async () => {
        const harness = setup({ authority, metadata: scopedMetadata });

        await expect(
          harness.caller.listWorkspaceArtifacts({
            cloudAgentSessionId: scopedSessionId,
            organizationId: 'org_current',
          })
        ).resolves.toEqual(list);
        expect(queryAccess).toHaveBeenCalledTimes(1);
        expect(harness.sessionStub.getMetadata).toHaveBeenCalledTimes(1);
        expect(harness.controlStub.listWorkspaceArtifacts).toHaveBeenCalledOnce();
      });

      it('reuses validated child metadata on delegated downloads without a second Session DO read', async () => {
        const harness = setup({ authority, metadata: scopedMetadata });

        await expect(
          harness.caller.getWorkspaceArtifactDownloadUrl({
            cloudAgentSessionId: scopedSessionId,
            relativePath: entry.relativePath,
            organizationId: 'org_current',
          })
        ).resolves.toMatchObject({
          url: 'https://account.r2.cloudflarestorage.com/signed',
        });
        expect(queryAccess).toHaveBeenCalledTimes(1);
        expect(harness.sessionStub.getMetadata).toHaveBeenCalledTimes(1);
        expect(harness.controlStub.getWorkspaceArtifact).toHaveBeenCalledOnce();
      });

      it('keeps a scoped caller for another target FORBIDDEN', async () => {
        const harness = setup({
          authority,
          metadata: {
            ...scopedMetadata,
            parentCloudAgentSessionId: 'workspace_ffffffff-ffff-4fff-8fff-ffffffffffff',
          } as unknown as SessionMetadata,
        });

        await expect(
          harness.caller.getWorkspaceArtifactDownloadUrl({
            cloudAgentSessionId: scopedSessionId,
            relativePath: entry.relativePath,
            organizationId: 'org_current',
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(harness.control.getByName).not.toHaveBeenCalled();
        expect(harness.controlStub.getWorkspaceArtifact).not.toHaveBeenCalled();
      });
    });
  });

  describe('deleteWorkspaceArtifact', () => {
    it('keeps the delete behind the session access check', async () => {
      const accessGate = Promise.withResolvers<AccessibleCloudAgentSession | null>();
      queryAccess.mockReturnValue(accessGate.promise);
      const harness = setup();

      const deleting = harness.caller.deleteWorkspaceArtifact({
        cloudAgentSessionId: sessionId,
        relativePath: entry.relativePath,
        expectedHash: entry.contentHash,
      });
      await vi.waitFor(() => expect(queryAccess).toHaveBeenCalledTimes(1));
      expect(harness.sessionStub.getMetadata).not.toHaveBeenCalled();

      accessGate.resolve(access);
      await expect(deleting).resolves.toEqual({ status: 'deleted', revision: 4 });
      expect(harness.sessionStub.getMetadata).toHaveBeenCalledOnce();
      expect(harness.controlStub.deleteWorkspaceArtifactForUser).toHaveBeenCalledOnce();
    });

    it('deletes through the offline-safe user RPC', async () => {
      const harness = setup();

      await expect(
        harness.caller.deleteWorkspaceArtifact({
          cloudAgentSessionId: sessionId,
          relativePath: entry.relativePath,
          expectedHash: entry.contentHash,
        })
      ).resolves.toEqual({ status: 'deleted', revision: 4 });

      expect(harness.controlStub.deleteWorkspaceArtifactForUser).toHaveBeenCalledWith({
        relativePath: entry.relativePath,
        expectedHash: entry.contentHash,
      });
    });

    it('rejects a malformed expected hash before access lookup', async () => {
      const harness = setup();

      await expect(
        harness.caller.deleteWorkspaceArtifact({
          cloudAgentSessionId: sessionId,
          relativePath: entry.relativePath,
          expectedHash: 'not-a-hash',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(queryAccess).not.toHaveBeenCalled();
      expect(harness.controlStub.deleteWorkspaceArtifactForUser).not.toHaveBeenCalled();
    });

    it('rejects an invalid path before access lookup or the sandbox read', async () => {
      const harness = setup();

      await expect(
        harness.caller.deleteWorkspaceArtifact({
          cloudAgentSessionId: sessionId,
          relativePath: '../escape.txt',
          expectedHash: entry.contentHash,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(queryAccess).not.toHaveBeenCalled();
      expect(harness.control.getByName).not.toHaveBeenCalled();
      expect(harness.controlStub.deleteWorkspaceArtifactForUser).not.toHaveBeenCalled();
    });

    it('rejects denied access before deleting', async () => {
      queryAccess.mockResolvedValue(null);
      const harness = setup();

      await expect(
        harness.caller.deleteWorkspaceArtifact({
          cloudAgentSessionId: sessionId,
          relativePath: entry.relativePath,
          expectedHash: entry.contentHash,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(harness.controlStub.deleteWorkspaceArtifactForUser).not.toHaveBeenCalled();
    });

    it('keeps the not-found refusal for an unregistered session', async () => {
      const harness = setup({ metadata: null });

      await expect(
        harness.caller.deleteWorkspaceArtifact({
          cloudAgentSessionId: sessionId,
          relativePath: entry.relativePath,
          expectedHash: entry.contentHash,
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Session not found' });
      expect(harness.controlStub.deleteWorkspaceArtifactForUser).not.toHaveBeenCalled();
    });
  });
});
