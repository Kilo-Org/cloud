import { describe, expect, it, jest } from '@jest/globals';
import {
  getSandboxAllocationRequest,
  SELECTABLE_SANDBOX_ALLOCATIONS,
  type SelectableSandboxAllocationRequest,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  baseCreateWorktreeChatNextOutputSchema,
  baseCreateWorktreeChatNextSchema,
  baseGetSandboxStatusNextOutputSchema,
  baseGetSandboxStatusNextSchema,
  baseGetMessageResultNextOutputSchema,
  baseGetSessionNextOutputSchema,
  baseAnswerPermissionNextSchema,
  basePrepareSessionNextSchema,
  organizationPrepareSessionNextSchema,
  personalPrepareSessionNextSchema,
  baseCancelQueuedMessageNextSchema,
  SANDBOX_STATUS_DETAIL_MESSAGES,
  type SandboxStatusSnapshot,
  baseWorktreeChangesNextSchema,
  baseWorktreeFileNextSchema,
  cloudAgentGetAttachmentDownloadUrlSchema,
  cloudAgentGetAttachmentUploadUrlSchema,
  cloudAgentGetAttachmentUploadUrlsSchema,
  cloudAgentRelaxedAttachmentFilenameSchema,
  baseSendMessageNextSchema,
  baseGetStackedWorkspaceSourceNextSchema,
  baseStackedWorkspaceSourceNextOutputSchema,
  baseSyncWorktreeBranchNextSchema,
  baseRestackWorktreeBranchNextSchema,
  baseCreatePreviewNextSchema,
  basePreviewOptionsNextSchema,
  workerPreviewOptionsSchema,
  baseCreateTerminalNextSchema,
  baseResizeTerminalNextSchema,
  baseCloseTerminalNextSchema,
  baseCreateTerminalNextOutputSchema,
  baseResizeTerminalNextOutputSchema,
  baseCloseTerminalNextOutputSchema,
  cloudAgentTerminalPtyIdSchema,
  cloudAgentTerminalSizeSchema,
  cloudAgentTerminalPtySchema,
  executionStatusNextSchema,
  type baseListHostedWorkspacesNextSchema,
  type hostedSessionSummarySchema,
  type hostedWorkspaceSummarySchema,
} from './cloud-agent-next-schemas';
import type * as SessionIngestContracts from '@kilocode/session-ingest-contracts';
import { MAX_MCP_PLAINTEXT_BYTES } from '@cloud-agent-shared/prepare-session-limits';
import { SessionMessageCompletionSourceSchema } from '@cloud-agent-shared/session-message-state';
import {
  CLOUD_AGENT_MESSAGE_RESULT_STATUSES,
  PERMISSION_RESPONSES,
  CloudAgentExecutionStatusProjectionSchema,
  CloudAgentMessageResultBaseOutputSchema,
  CloudAgentMessageResultStatusSchema,
} from '@kilocode/session-ingest-contracts';

describe('hosted git URL schemas', () => {
  it('derive their bound from the shared MAX_GIT_URL_LENGTH', async () => {
    let isolated!: {
      hostedSessionSummarySchema: typeof hostedSessionSummarySchema;
      hostedWorkspaceSummarySchema: typeof hostedWorkspaceSummarySchema;
      baseListHostedWorkspacesNextSchema: typeof baseListHostedWorkspacesNextSchema;
    };
    await jest.isolateModulesAsync(async () => {
      try {
        jest.doMock('@kilocode/session-ingest-contracts', () => ({
          ...jest.requireActual<typeof SessionIngestContracts>(
            '@kilocode/session-ingest-contracts'
          ),
          MAX_GIT_URL_LENGTH: 12,
        }));
        isolated = await import('./cloud-agent-next-schemas');
      } finally {
        jest.dontMock('@kilocode/session-ingest-contracts');
      }
    });

    const tooLong = 'a'.repeat(13);
    const atLimit = 'a'.repeat(12);
    expect(
      isolated.hostedSessionSummarySchema.safeParse({
        kiloSessionId: KILO_SESSION_ID,
        cloudAgentSessionId: 'session-1',
        workspaceId: null,
        userId: 'user-1',
        organizationId: null,
        title: null,
        gitUrl: tooLong,
        gitBranch: null,
        profileId: null,
        createdOnPlatform: 'web',
        created: 0,
        updated: 0,
      }).success
    ).toBe(false);
    expect(isolated.hostedWorkspaceSummarySchema.shape.gitUrl.safeParse(tooLong).success).toBe(
      false
    );
    expect(isolated.hostedWorkspaceSummarySchema.shape.gitUrl.safeParse(atLimit).success).toBe(
      true
    );
    expect(
      isolated.baseListHostedWorkspacesNextSchema.safeParse({ repositoryUrl: tooLong }).success
    ).toBe(false);
    expect(
      isolated.baseListHostedWorkspacesNextSchema.safeParse({ repositoryUrl: atLimit }).success
    ).toBe(true);
  });
});

const MESSAGE_UUID = '12345678-1234-4234-9234-123456789abc';
const ATTACHMENT_ID = '87654321-4321-4321-8321-cba987654321';
const KILO_SESSION_ID = 'ses_12345678901234567890123456';

const sandboxSnapshot = {
  status: 'active',
  provider: 'Cloudflare',
  observedAt: 1_800_000_000_000,
  detailCode: 'sandbox_ready',
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: null,
} satisfies SandboxStatusSnapshot;

const sandboxLifecycleCases = [
  { status: 'active', detailCode: 'sandbox_ready' },
  { status: 'sleeping', detailCode: 'sandbox_stopped' },
  { status: 'starting', detailCode: 'sandbox_starting' },
  { status: 'stopping', detailCode: 'sandbox_stopping' },
  { status: 'error', detailCode: 'sandbox_failed' },
  { status: 'unreachable', detailCode: 'connection_unavailable' },
  { status: 'unreachable', detailCode: 'check_needed' },
  { status: 'unknown', detailCode: 'insufficient_evidence' },
  { status: 'unknown', detailCode: 'status_unavailable' },
] satisfies Pick<SandboxStatusSnapshot, 'status' | 'detailCode'>[];

describe('baseGetSandboxStatusNextOutputSchema', () => {
  it.each(sandboxLifecycleCases)('accepts $status with $detailCode', lifecycle => {
    for (const provider of ['Cloudflare', 'Cloudflare Containers', 'Vercel', 'Unknown']) {
      const response = { ...sandboxSnapshot, ...lifecycle, provider };
      expect(baseGetSandboxStatusNextOutputSchema.parse(response)).toEqual(response);
    }
  });

  it('strips runtime identity, infrastructure, credentials, and raw errors before serialization', () => {
    const response = baseGetSandboxStatusNextOutputSchema.parse({
      ...sandboxSnapshot,
      cloudAgentSessionId: 'agent_private-session',
      sandboxId: 'usr-private-sandbox',
      providerInstanceId: 'private-instance',
      wrapperRunId: 'private-wrapper',
      region: 'private-region',
      url: 'https://private-runtime.invalid',
      credentials: { token: 'private-credential' },
      headers: { Authorization: 'Bearer private-credential' },
      error: { message: 'private-provider-error', stack: 'private-stack' },
      message: 'private-provider-error',
    });
    expect(response).toStrictEqual(sandboxSnapshot);
    expect(JSON.stringify(response)).not.toContain('private');
  });

  it.each(['status', 'provider', 'detailCode'] as const)('rejects arbitrary text in %s', field => {
    expect(
      baseGetSandboxStatusNextOutputSchema.safeParse({
        ...sandboxSnapshot,
        [field]: 'private-provider-error',
      }).success
    ).toBe(false);
  });

  it('does not interpret loading as an authoritative starting state', () => {
    expect(
      baseGetSandboxStatusNextOutputSchema.safeParse({
        ...sandboxSnapshot,
        status: 'loading',
        detailCode: 'sandbox_starting',
      }).success
    ).toBe(false);
  });

  it('keeps an observation outage unknown, with distinct safe copy from sandbox failure', () => {
    const response = baseGetSandboxStatusNextOutputSchema.parse({
      ...sandboxSnapshot,
      status: 'unknown',
      detailCode: 'status_unavailable',
      inactivityTimeoutMs: null,
    });
    expect(SANDBOX_STATUS_DETAIL_MESSAGES[response.detailCode]).toBe(
      'Sandbox status is temporarily unavailable. This does not mean the sandbox failed.'
    );
    expect(
      baseGetSandboxStatusNextOutputSchema.safeParse({ ...response, status: 'error' }).success
    ).toBe(false);
    expect(SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_failed).not.toBe(
      SANDBOX_STATUS_DETAIL_MESSAGES[response.detailCode]
    );
  });

  it.each(['observedAt', 'inactivityTimeoutMs', 'estimatedSleepAt'] as const)(
    'rejects invalid numeric values in %s',
    field => {
      for (const value of [NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '123']) {
        expect(
          baseGetSandboxStatusNextOutputSchema.safeParse({ ...sandboxSnapshot, [field]: value })
            .success
        ).toBe(false);
      }
    }
  );

  it('requires a positive inactivity timeout when present', () => {
    expect(
      baseGetSandboxStatusNextOutputSchema.safeParse({ ...sandboxSnapshot, inactivityTimeoutMs: 0 })
        .success
    ).toBe(false);
  });

  it('allows null timing but not omitted timing fields', () => {
    const response = { ...sandboxSnapshot, inactivityTimeoutMs: null };
    expect(baseGetSandboxStatusNextOutputSchema.parse(response)).toEqual(response);
    for (const field of ['inactivityTimeoutMs', 'estimatedSleepAt']) {
      expect(
        baseGetSandboxStatusNextOutputSchema.safeParse({ ...response, [field]: undefined }).success
      ).toBe(false);
    }
  });

  it('preserves a supported future approximate estimate', () => {
    const response = {
      ...sandboxSnapshot,
      estimatedSleepAt: sandboxSnapshot.observedAt + 60_000,
    };
    expect(baseGetSandboxStatusNextOutputSchema.parse(response)).toEqual(response);
  });

  it.each(sandboxLifecycleCases.filter(lifecycle => lifecycle.status !== 'active'))(
    'rejects an estimate for $status/$detailCode',
    lifecycle => {
      expect(
        baseGetSandboxStatusNextOutputSchema.safeParse({
          ...sandboxSnapshot,
          ...lifecycle,
          estimatedSleepAt: sandboxSnapshot.observedAt + 60_000,
        }).success
      ).toBe(false);
    }
  );

  it('rejects estimates that are expired or lack a supported policy', () => {
    for (const estimatedSleepAt of [sandboxSnapshot.observedAt - 1, sandboxSnapshot.observedAt]) {
      expect(
        baseGetSandboxStatusNextOutputSchema.safeParse({ ...sandboxSnapshot, estimatedSleepAt })
          .success
      ).toBe(false);
    }
    expect(
      baseGetSandboxStatusNextOutputSchema.safeParse({
        ...sandboxSnapshot,
        estimatedSleepAt: sandboxSnapshot.observedAt + 60_000,
        inactivityTimeoutMs: null,
      }).success
    ).toBe(false);
  });
});

describe('baseGetSandboxStatusNextSchema', () => {
  it('accepts a control-plane session reference without runtime overrides', () => {
    const input = { cloudAgentSessionId: `workspace_${MESSAGE_UUID}` };
    expect(baseGetSandboxStatusNextSchema.parse(input)).toEqual(input);
  });

  it.each([
    `agent_${MESSAGE_UUID}`,
    `sess_${MESSAGE_UUID}`,
    KILO_SESSION_ID,
    MESSAGE_UUID,
    'workspace_',
    'workspace_pending',
    `workspace_${MESSAGE_UUID} `,
    `workspace_${MESSAGE_UUID}\n`,
    ` workspace_${MESSAGE_UUID}`,
    'workspace_../../private',
    'workspace_zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz',
  ])('rejects legacy, unrelated, or malformed reference %s', cloudAgentSessionId => {
    expect(baseGetSandboxStatusNextSchema.safeParse({ cloudAgentSessionId }).success).toBe(false);
  });

  it.each([
    'provider',
    'sandboxId',
    'providerInstanceId',
    'userId',
    'orgId',
    'estimatedSleepAt',
    'inactivityTimeoutMs',
  ])('rejects caller-supplied %s', field => {
    expect(
      baseGetSandboxStatusNextSchema.safeParse({
        cloudAgentSessionId: `workspace_${MESSAGE_UUID}`,
        [field]: 'private-override',
      }).success
    ).toBe(false);
  });

  it('requires a nonempty session reference', () => {
    expect(baseGetSandboxStatusNextSchema.safeParse({}).success).toBe(false);
    expect(baseGetSandboxStatusNextSchema.safeParse({ cloudAgentSessionId: '' }).success).toBe(
      false
    );
  });
});

describe('baseGetSessionNextOutputSchema', () => {
  const workspaceSessionId = `workspace_${MESSAGE_UUID}`;
  const worktreeId = `worktree_${MESSAGE_UUID}`;
  const baseSession = {
    sessionId: workspaceSessionId,
    userId: 'user_123',
    execution: null,
    timestamp: 1,
    version: 1,
  };

  it('preserves worktree ownership for a grouped worktree session', () => {
    const response = {
      ...baseSession,
      worktreeId,
      parentSessionId: KILO_SESSION_ID,
      cloudAgentSessionScopeId: workspaceSessionId,
    };

    expect(baseGetSessionNextOutputSchema.parse(response)).toEqual(response);
  });

  it('preserves the hosted storage limit reason', () => {
    expect(
      baseGetSessionNextOutputSchema.parse({ ...baseSession, hostedStorageLimit: true })
        .hostedStorageLimit
    ).toBe(true);
    expect(baseGetSessionNextOutputSchema.parse(baseSession)).not.toHaveProperty(
      'hostedStorageLimit'
    );
  });

  it('preserves the assigned branch before runtime preparation', () => {
    const response = baseGetSessionNextOutputSchema.parse({
      ...baseSession,
      branchName: 'kilo/assigned',
    });

    expect(response.branchName).toBe('kilo/assigned');
    expect(response.preparedAt).toBeUndefined();
  });

  it('preserves explicit null ownership fields when no ownership row exists', () => {
    const response = baseGetSessionNextOutputSchema.parse({
      ...baseSession,
      worktreeId,
      parentSessionId: null,
      cloudAgentSessionScopeId: null,
    });

    expect(response.worktreeId).toBe(worktreeId);
    expect(response.parentSessionId).toBeNull();
    expect(response.cloudAgentSessionScopeId).toBeNull();
  });

  it('omits ownership fields for an ordinary session', () => {
    const response = baseGetSessionNextOutputSchema.parse(baseSession);

    expect(response).not.toHaveProperty('worktreeId');
    expect(response).not.toHaveProperty('parentSessionId');
    expect(response).not.toHaveProperty('cloudAgentSessionScopeId');
  });

  it('preserves runtime agent visibility metadata for the chat picker', () => {
    const runtimeAgents = [
      { slug: 'primary', name: 'Primary', mode: 'primary', hidden: false, disable: false },
      { slug: 'subagent', name: 'Subagent', mode: 'subagent' },
      { slug: 'hidden', name: 'Hidden', mode: 'all', hidden: true },
      { slug: 'disabled', name: 'Disabled', disable: true },
      { slug: 'legacy', name: 'Legacy' },
    ];

    expect(
      baseGetSessionNextOutputSchema.parse({ ...baseSession, runtimeAgents }).runtimeAgents
    ).toEqual(runtimeAgents);
  });

  it('preserves repository identity and the event-log watermark, and strips updateCursor', () => {
    const identity = {
      githubIntegrationId: 'integration_123',
      bitbucketWorkspaceUuid: 'bb-workspace-uuid',
      bitbucketRepositoryUuid: 'bb-repository-uuid',
      latestEventId: 42,
    };

    expect(baseGetSessionNextOutputSchema.parse({ ...baseSession, ...identity })).toEqual({
      ...baseSession,
      ...identity,
    });

    expect(
      baseGetSessionNextOutputSchema.parse({ ...baseSession, updateCursor: 7 })
    ).not.toHaveProperty('updateCursor');
  });

  it('preserves safe DO-native metadata fields used by session detail UIs', () => {
    const metadata = {
      title: 'DO title',
      associatedPr: {
        url: 'https://github.com/Kilo-Org/cloud/pull/42',
        number: 42,
        state: 'open',
        title: 'Preserve metadata',
        headSha: 'a'.repeat(40),
        lastSyncedAt: '2026-10-19T21:00:00.000Z',
        platform: 'github',
        reviewDecision: 'approved',
        reviewDecisionPending: false,
      },
      totalCostMicrodollars: 350_000,
      createdOnPlatform: 'extension',
      profileId: 'profile-1',
    };
    expect(baseGetSessionNextOutputSchema.parse({ ...baseSession, ...metadata })).toEqual({
      ...baseSession,
      ...metadata,
    });
  });

  it('preserves environment, latest preparation and egress facts', () => {
    const response = {
      ...baseSession,
      environment: {
        environmentId: '11111111-1111-4111-8111-111111111111',
        configurationRevision: 3,
      },
      latestPreparation: {
        status: 'completed' as const,
        startedAt: 2_000,
        completedAt: 3_000,
        setupDurationMs: 250,
      },
      egress: { mode: 'allowlist' as const, allowlist: ['registry.npmjs.org'], audit: true },
    };

    expect(baseGetSessionNextOutputSchema.parse(response)).toEqual(response);
  });

  it('derives the execution projection from the canonical shared contract', () => {
    expect(executionStatusNextSchema).toBe(CloudAgentExecutionStatusProjectionSchema);
    expect(baseGetSessionNextOutputSchema.shape.execution).toBe(
      CloudAgentExecutionStatusProjectionSchema
    );
  });

  it.each(['healthy', 'stale', 'unknown'] as const)(
    'accepts canonical execution health %s',
    health => {
      const execution = {
        id: MESSAGE_UUID,
        status: 'running' as const,
        startedAt: 1_000,
        lastHeartbeat: 2_000,
        processId: 'process_1',
        error: null,
        health,
      };

      expect(baseGetSessionNextOutputSchema.parse({ ...baseSession, execution }).execution).toEqual(
        execution
      );
    }
  );

  it('rejects non-canonical execution health statuses', () => {
    expect(
      baseGetSessionNextOutputSchema.safeParse({
        ...baseSession,
        execution: {
          id: MESSAGE_UUID,
          status: 'running',
          startedAt: 1_000,
          lastHeartbeat: 2_000,
          processId: 'process_1',
          error: null,
          health: 'none',
        },
      }).success
    ).toBe(false);
  });
});

describe('baseWorktreeChangesNextSchema', () => {
  const cloudAgentSessionId = `workspace_${MESSAGE_UUID}`;

  it('accepts only a control-plane session ID', () => {
    expect(baseWorktreeChangesNextSchema.parse({ cloudAgentSessionId })).toEqual({
      cloudAgentSessionId,
    });
  });

  it.each([`agent_${MESSAGE_UUID}`, KILO_SESSION_ID, '', 'workspace_', 'workspace_not-a-uuid'])(
    'rejects legacy or malformed session ID %s',
    cloudAgentSessionId => {
      expect(baseWorktreeChangesNextSchema.safeParse({ cloudAgentSessionId }).success).toBe(false);
    }
  );

  it.each(['directory', 'baseRef', 'sandboxId', 'revision'])(
    'rejects client-controlled %s',
    field => {
      expect(
        baseWorktreeChangesNextSchema.safeParse({ cloudAgentSessionId, [field]: 'override' })
          .success
      ).toBe(false);
    }
  );
});

describe('baseWorktreeFileNextSchema', () => {
  const input = {
    cloudAgentSessionId: `workspace_${MESSAGE_UUID}`,
    path: 'src/odd\nfile.ts',
    expectedRevision: 12,
  };

  it('preserves the exact relative path and expected revision', () => {
    expect(baseWorktreeFileNextSchema.parse(input)).toEqual(input);
  });

  it.each(['uncommitted', 'against-base-branch'])('preserves optional %s file scope', scope => {
    expect(baseWorktreeFileNextSchema.parse({ ...input, scope })).toEqual({ ...input, scope });
  });

  it.each([
    { path: '' },
    { scope: 'committed' },
    { scope: null },
    { path: '/absolute' },
    { path: '../outside' },
    { path: 'src/../outside' },
    { path: 'src/./file' },
    { path: 'src//file' },
    { path: 'src/\0file' },
    { path: 'a'.repeat(4097) },
    { expectedRevision: 0 },
    { expectedRevision: 1.5 },
    { expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
    { expectedRevision: '12' },
    { cloudAgentSessionId: `agent_${MESSAGE_UUID}` },
    { directory: '/workspace' },
    { baseRef: 'HEAD' },
    { sandboxId: 'usr_other' },
    { organizationId: MESSAGE_UUID },
  ])('rejects invalid or expanded file queries', override => {
    expect(baseWorktreeFileNextSchema.safeParse({ ...input, ...override }).success).toBe(false);
  });
});

describe('cloudAgentGetAttachmentUploadUrlSchema', () => {
  it('preserves the legacy 9-MIME contract when extension is absent', () => {
    const result = cloudAgentGetAttachmentUploadUrlSchema.safeParse({
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType: 'image/png',
      contentLength: 1024,
    });
    expect(result.success).toBe(true);
  });

  it('preserves the existing web-hook request shape (no extension field)', () => {
    const result = cloudAgentGetAttachmentUploadUrlSchema.parse({
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType: 'text/markdown',
      contentLength: 4096,
    });
    expect(result.contentType).toBe('text/markdown');
    expect(result.extension).toBeUndefined();
  });

  it('accepts a relaxed contentType when extension is provided', () => {
    const result = cloudAgentGetAttachmentUploadUrlSchema.safeParse({
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType: 'application/x-kilo-binary',
      contentLength: 4096,
      extension: 'kilo',
    });
    expect(result.success).toBe(true);
  });

  it.each([
    'text/html',
    'TEXT/HTML',
    'application/xml',
    'text/xml',
    'text/xsl',
    'image/svg',
    'image/svg+xml',
    'application/xhtml+xml',
    'multipart/related',
    'message/rfc822',
  ])('rejects active markup contentType %s when extension is provided', contentType => {
    const result = cloudAgentGetAttachmentUploadUrlSchema.safeParse({
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType,
      contentLength: 4096,
      extension: 'kilo',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a malformed contentType even when extension is provided', () => {
    const result = cloudAgentGetAttachmentUploadUrlSchema.safeParse({
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType: 'not a mime',
      contentLength: 4096,
      extension: 'kilo',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a contentType outside the legacy allow-list when extension is absent', () => {
    const result = cloudAgentGetAttachmentUploadUrlSchema.safeParse({
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType: 'application/x-kilo-binary',
      contentLength: 4096,
    });
    expect(result.success).toBe(false);
  });

  it('rejects deny-listed extensions on the upload input', () => {
    for (const extension of ['exe', 'dll', 'msi', 'com', 'scr', 'apk', 'ipa', 'dmg', 'pkg']) {
      const result = cloudAgentGetAttachmentUploadUrlSchema.safeParse({
        messageUuid: MESSAGE_UUID,
        attachmentId: ATTACHMENT_ID,
        contentType: 'application/octet-stream',
        contentLength: 4096,
        extension,
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const extensionIssues = result.error.issues.filter(issue => issue.path[0] === 'extension');
        expect(extensionIssues[0]?.message).toContain(extension);
      }
    }
  });

  it('rejects extensions that exceed the 16-character shape or include non-alphanumerics', () => {
    expect(
      cloudAgentGetAttachmentUploadUrlSchema.safeParse({
        messageUuid: MESSAGE_UUID,
        attachmentId: ATTACHMENT_ID,
        contentType: 'application/octet-stream',
        contentLength: 4096,
        extension: 'abcdefghijklmnopq',
      }).success
    ).toBe(false);
    expect(
      cloudAgentGetAttachmentUploadUrlSchema.safeParse({
        messageUuid: MESSAGE_UUID,
        attachmentId: ATTACHMENT_ID,
        contentType: 'application/octet-stream',
        contentLength: 4096,
        extension: 'tar.gz',
      }).success
    ).toBe(false);
  });

  it('preserves the 20 MB positive contentLength cap even with an extension', () => {
    const result = cloudAgentGetAttachmentUploadUrlSchema.safeParse({
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType: 'application/octet-stream',
      contentLength: 20 * 1024 * 1024 + 1,
      extension: 'kilo',
    });
    expect(result.success).toBe(false);
  });
});

describe('cloudAgentGetAttachmentUploadUrlsSchema', () => {
  const item = {
    messageUuid: MESSAGE_UUID,
    attachmentId: ATTACHMENT_ID,
    contentType: 'application/pdf',
    contentLength: 4096,
    extension: 'pdf',
  };

  it('accepts a non-empty batch of valid items', () => {
    const result = cloudAgentGetAttachmentUploadUrlsSchema.safeParse({
      items: [item, { ...item, attachmentId: '00000000-0000-4000-8000-000000000002' }],
    });
    expect(result.success).toBe(true);
  });

  it('rejects an empty batch', () => {
    expect(cloudAgentGetAttachmentUploadUrlsSchema.safeParse({ items: [] }).success).toBe(false);
  });

  it('caps a batch at the per-message attachment limit', () => {
    const items = Array.from({ length: 5 }, (_, index) => ({
      ...item,
      attachmentId: `00000000-0000-4000-8000-00000000000${index + 1}`,
    }));
    expect(cloudAgentGetAttachmentUploadUrlsSchema.safeParse({ items }).success).toBe(true);
    expect(
      cloudAgentGetAttachmentUploadUrlsSchema.safeParse({
        items: [...items, { ...item, attachmentId: '00000000-0000-4000-8000-000000000006' }],
      }).success
    ).toBe(false);
  });

  it('keeps item validation structural so the helper returns per-item refusals', () => {
    const result = cloudAgentGetAttachmentUploadUrlsSchema.safeParse({
      items: [
        item,
        { ...item, extension: 'exe' },
        { ...item, contentType: 'text/html' },
        { ...item, contentLength: 20 * 1024 * 1024 + 1 },
        { ...item, attachmentId: 'not-a-uuid' },
      ],
    });
    expect(result.success).toBe(true);
  });
});

describe('cloudAgentRelaxedAttachmentFilenameSchema', () => {
  it('accepts any 1-16 char alphanumeric extension after the UUID prefix', () => {
    for (const filename of [
      `${ATTACHMENT_ID}.kilo`,
      `${ATTACHMENT_ID}.docx`,
      `${ATTACHMENT_ID}.tar`,
      `${ATTACHMENT_ID}.a`,
      `${ATTACHMENT_ID}.123`,
    ]) {
      expect(cloudAgentRelaxedAttachmentFilenameSchema.safeParse(filename).success).toBe(true);
    }
  });

  it('rejects filenames whose extension is in the deny-list', () => {
    for (const extension of ['exe', 'dll', 'msi', 'com', 'scr', 'apk', 'ipa', 'dmg', 'pkg']) {
      expect(
        cloudAgentRelaxedAttachmentFilenameSchema.safeParse(`${ATTACHMENT_ID}.${extension}`).success
      ).toBe(false);
    }
  });

  it('rejects filenames outside the UUID + 1-16 alphanumeric shape', () => {
    expect(cloudAgentRelaxedAttachmentFilenameSchema.safeParse('not-a-uuid.kilo').success).toBe(
      false
    );
    expect(cloudAgentRelaxedAttachmentFilenameSchema.safeParse(`${ATTACHMENT_ID}`).success).toBe(
      false
    );
    expect(
      cloudAgentRelaxedAttachmentFilenameSchema.safeParse(`${ATTACHMENT_ID}.abcdefghijklmnopq`)
        .success
    ).toBe(false);
  });
});

describe('cloudAgentGetAttachmentDownloadUrlSchema', () => {
  it('accepts a relaxed UUID.filename pair', () => {
    const result = cloudAgentGetAttachmentDownloadUrlSchema.safeParse({
      messageUuid: MESSAGE_UUID,
      filename: `${ATTACHMENT_ID}.kilo`,
    });
    expect(result.success).toBe(true);
  });

  it('rejects a deny-listed extension on the download input', () => {
    const result = cloudAgentGetAttachmentDownloadUrlSchema.safeParse({
      messageUuid: MESSAGE_UUID,
      filename: `${ATTACHMENT_ID}.exe`,
    });
    expect(result.success).toBe(false);
  });

  it('rejects an unparseable filename', () => {
    const result = cloudAgentGetAttachmentDownloadUrlSchema.safeParse({
      messageUuid: MESSAGE_UUID,
      filename: 'not-a-uuid.exe',
    });
    expect(result.success).toBe(false);
  });
});

describe('basePrepareSessionNextSchema cloneFromKiloSessionId union', () => {
  const OPERATION_KEY = '12345678-1234-4234-9234-123456789abc';
  const cloneOnlyInput = {
    githubRepo: 'acme/repo',
    cloneFromKiloSessionId: KILO_SESSION_ID,
    autoInitiate: true,
    operationKey: OPERATION_KEY,
    mode: 'code',
    model: 'kilo/test-model',
  };

  it('accepts a clone-only input with no prompt', () => {
    const result = basePrepareSessionNextSchema.safeParse(cloneOnlyInput);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.cloneFromKiloSessionId).toBe(KILO_SESSION_ID);
      expect(result.data.prompt).toBeUndefined();
    }
  });

  it('enforces explicit egress mode on clone-only inputs', () => {
    for (const schema of [personalPrepareSessionNextSchema, organizationPrepareSessionNextSchema]) {
      const input = { ...cloneOnlyInput, organizationId: MESSAGE_UUID };
      const parsed = schema.parse({ ...input, egressMode: 'allowlist' });
      expect(parsed.egressMode).toBe('allowlist');
      expect(parsed.egressAllowlist).toBeUndefined();
      expect(schema.safeParse({ ...input, egressAllowlist: [] }).success).toBe(false);
      expect(
        schema.safeParse({ ...input, egressMode: 'unrestricted', egressAllowlist: [] }).success
      ).toBe(false);
    }
  });

  it('rejects a clone-only input that also carries a prompt', () => {
    expect(
      basePrepareSessionNextSchema.safeParse({ ...cloneOnlyInput, prompt: 'Continue the clone' })
        .success
    ).toBe(false);
  });

  it('rejects a clone-only input that also carries initialMessageId', () => {
    expect(
      basePrepareSessionNextSchema.safeParse({
        ...cloneOnlyInput,
        initialMessageId: 'msg_12345678901212345678901234',
      }).success
    ).toBe(false);
  });

  it('rejects a clone-only input that also carries initialPayload', () => {
    expect(
      basePrepareSessionNextSchema.safeParse({
        ...cloneOnlyInput,
        initialPayload: { type: 'prompt', prompt: 'hi', mode: 'code', model: 'gpt-4' },
      }).success
    ).toBe(false);
  });

  it('rejects a clone-only input missing operationKey', () => {
    const { operationKey: _omitted, ...withoutOperationKey } = cloneOnlyInput;
    expect(basePrepareSessionNextSchema.safeParse(withoutOperationKey).success).toBe(false);
  });

  it('rejects a clone-only input with autoInitiate false', () => {
    expect(
      basePrepareSessionNextSchema.safeParse({ ...cloneOnlyInput, autoInitiate: false }).success
    ).toBe(false);
  });

  it('rejects a malformed cloneFromKiloSessionId', () => {
    expect(
      basePrepareSessionNextSchema.safeParse({
        ...cloneOnlyInput,
        cloneFromKiloSessionId: 'agent_invalid',
      }).success
    ).toBe(false);
  });

  it('accepts a clone-only input with a cut message ID', () => {
    const result = basePrepareSessionNextSchema.safeParse({
      ...cloneOnlyInput,
      cloneUpToMessageId: 'msg_12345678901212345678901234',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.cloneUpToMessageId).toBe('msg_12345678901212345678901234');
    }
  });

  it('rejects a malformed cut message ID', () => {
    expect(
      basePrepareSessionNextSchema.safeParse({ ...cloneOnlyInput, cloneUpToMessageId: 'msg_bad' })
        .success
    ).toBe(false);
  });

  it('rejects a cut without a clone source', () => {
    expect(
      basePrepareSessionNextSchema.safeParse({
        githubRepo: 'acme/repo',
        prompt: 'Continue',
        mode: 'code',
        model: 'kilo/test-model',
        cloneUpToMessageId: 'msg_12345678901212345678901234',
      }).success
    ).toBe(false);
  });

  it('accepts a non-clone input with required prompt and no cloneFromKiloSessionId', () => {
    const result = basePrepareSessionNextSchema.safeParse({
      githubRepo: 'acme/repo',
      prompt: 'Continue the clone',
      mode: 'code',
      model: 'kilo/test-model',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.cloneFromKiloSessionId).toBeUndefined();
    }
  });

  it('accepts a non-clone input with an explicit undefined cloneFromKiloSessionId', () => {
    const result = basePrepareSessionNextSchema.safeParse({
      githubRepo: 'acme/repo',
      prompt: 'Continue the clone',
      mode: 'code',
      model: 'kilo/test-model',
      cloneFromKiloSessionId: undefined,
    });
    expect(result.success).toBe(true);
  });

  it.each(['   ', '\n'])('rejects a blank launch prompt %j as required', prompt => {
    for (const schema of [
      basePrepareSessionNextSchema,
      personalPrepareSessionNextSchema,
      organizationPrepareSessionNextSchema,
    ]) {
      const input = {
        githubRepo: 'acme/repo',
        prompt,
        mode: 'code',
        model: 'kilo/test-model',
        organizationId: MESSAGE_UUID,
      };
      const result = schema.safeParse(input);
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find(entry => entry.message === 'Prompt is required');
        expect(issue?.path).toEqual(['prompt']);
      }
    }
  });

  it('rejects a blank prompt-type initialPayload and accepts a real one', () => {
    const baseInput = {
      githubRepo: 'acme/repo',
      prompt: 'Continue',
      mode: 'code',
      model: 'kilo/test-model',
    };
    const blank = basePrepareSessionNextSchema.safeParse({
      ...baseInput,
      initialPayload: { type: 'prompt', prompt: '  ', mode: 'code', model: 'm' },
    });
    expect(blank.success).toBe(false);
    if (!blank.success) {
      const issue = blank.error.issues.find(entry => entry.message === 'Prompt is required');
      expect(issue?.path).toEqual(['initialPayload', 'prompt']);
    }
    expect(
      basePrepareSessionNextSchema.safeParse({
        ...baseInput,
        initialPayload: { type: 'prompt', prompt: 'Do the work', mode: 'code', model: 'm' },
      }).success
    ).toBe(true);
  });

  it('drops a client environmentId: the server resolves the environment from the repository', () => {
    const result = personalPrepareSessionNextSchema.parse({
      githubRepo: 'acme/repo',
      prompt: 'Use environment',
      mode: 'code',
      model: 'kilo/test-model',
      environmentId: '123e4567-e89b-12d3-a456-426614174099',
    });

    expect(result).not.toHaveProperty('environmentId');
  });

  it('does not accept client provenance from public session preparation input', () => {
    const result = basePrepareSessionNextSchema.parse({
      githubRepo: 'acme/repo',
      prompt: 'Create a session',
      mode: 'code',
      model: 'kilo/test-model',
      clientProvenance: 'browser',
    });

    expect(result).not.toHaveProperty('clientProvenance');
  });
});

describe('send-time attachment filenames', () => {
  const prepareInput = {
    githubRepo: 'acme/repo',
    prompt: 'Read the attachment',
    mode: 'code',
    model: 'kilo/test-model',
  };
  const sendInput = {
    cloudAgentSessionId: 'agent_12345678-1234-4234-9234-123456789abc',
    messageId: 'msg_123456789abc123456789ABCDE',
    payload: { type: 'prompt', prompt: '', mode: 'code', model: 'kilo/test-model' },
  };
  const attachmentsWith = (extension: string) => ({
    path: MESSAGE_UUID,
    files: [`${ATTACHMENT_ID}.${extension}`],
  });

  it.each(['zip', 'heic', 'json', 'png'])(
    'accepts a relaxed "%s" upload in prepareSession and sendMessage',
    extension => {
      const attachments = attachmentsWith(extension);
      expect(basePrepareSessionNextSchema.safeParse({ ...prepareInput, attachments }).success).toBe(
        true
      );
      expect(baseSendMessageNextSchema.safeParse({ ...sendInput, attachments }).success).toBe(true);
    }
  );

  it('rejects a deny-listed extension in prepareSession and sendMessage', () => {
    const attachments = attachmentsWith('exe');
    expect(basePrepareSessionNextSchema.safeParse({ ...prepareInput, attachments }).success).toBe(
      false
    );
    expect(baseSendMessageNextSchema.safeParse({ ...sendInput, attachments }).success).toBe(false);
  });
});

describe('createWorktreeChat schemas', () => {
  const operationKey = '12345678-1234-4234-9234-123456789abc';
  const workspaceId = `workspace_${operationKey}`;
  const worktreeId = `worktree_${operationKey}`;

  it('accepts only a canonical source session and operation UUID', () => {
    expect(
      baseCreateWorktreeChatNextSchema.parse({
        sourceKiloSessionId: KILO_SESSION_ID,
        operationKey,
      })
    ).toEqual({ sourceKiloSessionId: KILO_SESSION_ID, operationKey });

    for (const input of [
      { sourceKiloSessionId: 'agent_not_a_kilo_session', operationKey },
      { sourceKiloSessionId: KILO_SESSION_ID, operationKey: 'not-a-uuid' },
      { sourceKiloSessionId: KILO_SESSION_ID, operationKey, clientProvenance: 'browser' },
      {
        sourceKiloSessionId: KILO_SESSION_ID,
        operationKey,
        sourceCloudAgentSessionId: workspaceId,
      },
    ]) {
      expect(baseCreateWorktreeChatNextSchema.safeParse(input).success).toBe(false);
    }
  });

  it.each([
    ...SELECTABLE_SANDBOX_ALLOCATIONS,
    ...SELECTABLE_SANDBOX_ALLOCATIONS.map(allocation => getSandboxAllocationRequest(allocation)),
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'small' },
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'large' },
  ])('rejects attempts to change an existing worktree to %j', sandboxAllocation => {
    expect(
      baseCreateWorktreeChatNextSchema.safeParse({
        sourceKiloSessionId: KILO_SESSION_ID,
        operationKey,
        sandboxAllocation,
      }).success
    ).toBe(false);
  });

  it('requires canonical workspace/worktree output and rejects private runtime paths', () => {
    const output = {
      kiloSessionId: KILO_SESSION_ID,
      cloudAgentSessionId: workspaceId,
      worktreeId,
      replayed: true,
    };

    expect(baseCreateWorktreeChatNextOutputSchema.parse(output)).toEqual(output);

    for (const invalidOutput of [
      { ...output, cloudAgentSessionId: `agent_${operationKey}` },
      { ...output, worktreeId: 'worktree_../../private' },
      { ...output, workspacePath: '/private/shared-checkout' },
    ]) {
      expect(baseCreateWorktreeChatNextOutputSchema.safeParse(invalidOutput).success).toBe(false);
    }
  });
});

describe('prepare session sandbox selection', () => {
  const baseInput = {
    githubRepo: 'acme/repo',
    prompt: 'Test prompt',
    mode: 'code',
    model: 'kilo/test-model',
  };
  const organizationInput = { ...baseInput, organizationId: MESSAGE_UUID };
  it.each([
    { egressAudit: false },
    { egressAudit: true },
    { egressMode: 'unrestricted', egressAudit: false },
    { egressMode: 'unrestricted', egressAudit: true },
    { egressMode: 'allowlist', egressAudit: false },
    { egressMode: 'allowlist', egressAudit: true },
  ])('preserves personal and organization audit opt-ins: %j', policy => {
    for (const parsed of [
      personalPrepareSessionNextSchema.parse({ ...baseInput, ...policy }),
      organizationPrepareSessionNextSchema.parse({ ...organizationInput, ...policy }),
    ]) {
      expect(parsed.egressAudit).toBe(policy.egressAudit);
      expect(parsed.egressMode).toBe('egressMode' in policy ? policy.egressMode : undefined);
      expect(parsed.egressAllowlist).toBeUndefined();
    }
  });
  it.each([[], ['Z.Example.COM.', 'example.com']].map(egressAllowlist => ({ egressAllowlist })))(
    'preserves canonical API-only policy %j',
    ({ egressAllowlist }) => {
      const expected = egressAllowlist.length === 0 ? [] : ['example.com', 'z.example.com'];
      expect(
        personalPrepareSessionNextSchema.parse({
          ...baseInput,
          egressMode: 'allowlist',
          egressAllowlist,
        }).egressAllowlist
      ).toEqual(expected);
      expect(
        organizationPrepareSessionNextSchema.parse({
          ...organizationInput,
          egressMode: 'allowlist',
          egressAllowlist,
        }).egressAllowlist
      ).toEqual(expected);
    }
  );

  it.each([{}, { egressMode: 'unrestricted' }, { egressMode: 'allowlist' }])(
    'preserves omitted lists without inferring modes: %j',
    policy => {
      for (const parsed of [
        personalPrepareSessionNextSchema.parse({ ...baseInput, ...policy }),
        organizationPrepareSessionNextSchema.parse({ ...organizationInput, ...policy }),
      ]) {
        expect(parsed.egressMode).toBe('egressMode' in policy ? policy.egressMode : undefined);
        expect(parsed.egressAllowlist).toBeUndefined();
      }
    }
  );

  it.each([
    { egressAllowlist: [] },
    { egressAllowlist: ['example.com'] },
    { egressMode: 'unrestricted', egressAllowlist: [] },
    { egressMode: 'unrestricted', egressAllowlist: ['example.com'] },
    { egressMode: 'deny-all' },
    { egressMode: null },
    { egressMode: 'allowlist', egressAudit: null },
    { egressMode: 'allowlist', egressAudit: 'true' },
  ])('rejects ambiguous or unsupported egress policies: %j', policy => {
    expect(personalPrepareSessionNextSchema.safeParse({ ...baseInput, ...policy }).success).toBe(
      false
    );
    expect(
      organizationPrepareSessionNextSchema.safeParse({ ...organizationInput, ...policy }).success
    ).toBe(false);
  });

  it('rejects non-domain API policies', () => {
    for (const egressAllowlist of [['*'], ['127.1'], ['https://example.com'], null]) {
      expect(
        personalPrepareSessionNextSchema.safeParse({
          ...baseInput,
          egressMode: 'allowlist',
          egressAllowlist,
        }).success
      ).toBe(false);
      expect(
        organizationPrepareSessionNextSchema.safeParse({
          ...organizationInput,
          egressMode: 'allowlist',
          egressAllowlist,
        }).success
      ).toBe(false);
    }
  });
  const allocations = SELECTABLE_SANDBOX_ALLOCATIONS;
  const requests: SelectableSandboxAllocationRequest[] = [
    ...allocations.map(allocation => getSandboxAllocationRequest(allocation)),
  ];

  it.each(['isolated-standard', getSandboxAllocationRequest('isolated-standard')])(
    'rejects isolated-standard on the organization schema: %j',
    sandboxAllocation => {
      expect(
        organizationPrepareSessionNextSchema.safeParse({ ...organizationInput, sandboxAllocation })
          .success
      ).toBe(false);
    }
  );

  it.each(allocations)('normalizes the legacy organization allocation %s', sandboxAllocation => {
    expect(
      organizationPrepareSessionNextSchema.parse({ ...organizationInput, sandboxAllocation })
        .sandboxAllocation
    ).toEqual(getSandboxAllocationRequest(sandboxAllocation));
  });

  it.each(allocations)('normalizes the legacy personal allocation %s', sandboxAllocation => {
    expect(
      personalPrepareSessionNextSchema.parse({ ...baseInput, sandboxAllocation }).sandboxAllocation
    ).toEqual(getSandboxAllocationRequest(sandboxAllocation));
  });

  it.each(requests)('preserves the structured organization allocation %j', sandboxAllocation => {
    expect(
      organizationPrepareSessionNextSchema.parse({ ...organizationInput, sandboxAllocation })
        .sandboxAllocation
    ).toEqual(sandboxAllocation);
  });

  it.each(requests)('preserves the structured personal allocation %j', sandboxAllocation => {
    expect(
      personalPrepareSessionNextSchema.parse({ ...baseInput, sandboxAllocation }).sandboxAllocation
    ).toEqual(sandboxAllocation);
  });

  it.each([
    'default',
    'vercel-medium',
    // Retired Vercel compute is not selectable.
    'vercel-small',
    'vercel-large',
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'small' },
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'large' },
    '',
    null,
    2,
    { vcpus: 4 },
    { provider: { id: 'cloudflare', account: 'byoc' }, instanceType: 'single' },
    { provider: { id: 'cloudflare', account: 'kilo' }, instanceType: 'small' },
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'single' },
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'default' },
    { provider: { id: 'cloudflare', account: 'kilo' }, instanceType: 'devcontainer' },
  ])('rejects an invalid sandbox allocation: %j', sandboxAllocation => {
    expect(
      organizationPrepareSessionNextSchema.safeParse({ ...organizationInput, sandboxAllocation })
        .success
    ).toBe(false);
    expect(
      personalPrepareSessionNextSchema.safeParse({ ...baseInput, sandboxAllocation }).success
    ).toBe(false);
  });

  it('keeps Default omitted in personal and organization requests', () => {
    expect(personalPrepareSessionNextSchema.parse(baseInput)).not.toHaveProperty(
      'sandboxAllocation'
    );
    expect(organizationPrepareSessionNextSchema.parse(organizationInput)).not.toHaveProperty(
      'sandboxAllocation'
    );
  });

  it.each([...allocations, ...requests])(
    'rejects dev containers combined with %j',
    sandboxAllocation => {
      for (const result of [
        organizationPrepareSessionNextSchema.safeParse({
          ...organizationInput,
          devcontainer: true,
          sandboxAllocation,
        }),
        personalPrepareSessionNextSchema.safeParse({
          ...baseInput,
          devcontainer: true,
          sandboxAllocation,
        }),
      ]) {
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues).toEqual(
            expect.arrayContaining([expect.objectContaining({ path: ['sandboxAllocation'] })])
          );
        }
      }
    }
  );

  it('rejects retired dev containers even with Default', () => {
    for (const result of [
      organizationPrepareSessionNextSchema.safeParse({ ...organizationInput, devcontainer: true }),
      personalPrepareSessionNextSchema.safeParse({ ...baseInput, devcontainer: true }),
    ]) {
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toContainEqual(
          expect.objectContaining({
            path: ['devcontainer'],
            message: 'Devcontainer support has been retired',
          })
        );
      }
    }
  });

  it('preserves clone-only validation while accepting a preset', () => {
    const personalClone = {
      ...baseInput,
      prompt: undefined,
      cloneFromKiloSessionId: KILO_SESSION_ID,
      autoInitiate: true,
      operationKey: MESSAGE_UUID,
      sandboxAllocation: 'cloudflare-containers-standard-3',
    };
    expect(personalPrepareSessionNextSchema.parse(personalClone).sandboxAllocation).toEqual(
      getSandboxAllocationRequest('cloudflare-containers-standard-3')
    );
    expect(
      personalPrepareSessionNextSchema.safeParse({ ...personalClone, prompt: 'Not allowed' })
        .success
    ).toBe(false);

    const cloneInput = {
      ...organizationInput,
      prompt: undefined,
      cloneFromKiloSessionId: KILO_SESSION_ID,
      autoInitiate: true,
      operationKey: MESSAGE_UUID,
      sandboxAllocation: 'cloudflare-containers-standard-3',
    };
    expect(organizationPrepareSessionNextSchema.parse(cloneInput).sandboxAllocation).toEqual(
      getSandboxAllocationRequest('cloudflare-containers-standard-3')
    );
    expect(
      organizationPrepareSessionNextSchema.safeParse({ ...cloneInput, prompt: 'Not allowed' })
        .success
    ).toBe(false);
  });
});

describe('baseCancelQueuedMessageNextSchema', () => {
  const VALID_MESSAGE_ID = 'msg_123456789abc123456789ABCDE';

  it('accepts a session id with a message id', () => {
    expect(
      baseCancelQueuedMessageNextSchema.safeParse({
        sessionId: 'agent_123',
        messageId: VALID_MESSAGE_ID,
      }).success
    ).toBe(true);
  });

  it('requires both sessionId and messageId', () => {
    expect(baseCancelQueuedMessageNextSchema.safeParse({ sessionId: 'agent_123' }).success).toBe(
      false
    );
    expect(
      baseCancelQueuedMessageNextSchema.safeParse({ messageId: VALID_MESSAGE_ID }).success
    ).toBe(false);
  });
});

describe('stacked workspace schemas', () => {
  const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
  const base = {
    prompt: 'Create a stacked session',
    mode: 'code',
    model: 'kilo/test-model',
  };

  it('allows stackOnWorktreeId to be the only repository source', () => {
    expect(
      personalPrepareSessionNextSchema.safeParse({
        ...base,
        stackOnWorktreeId: worktreeId,
      }).success
    ).toBe(true);
  });

  it('still requires a repository when there is no parent', () => {
    expect(personalPrepareSessionNextSchema.safeParse(base).success).toBe(false);
  });

  it('allows a parent with a repository that the router then verifies', () => {
    expect(
      personalPrepareSessionNextSchema.safeParse({
        ...base,
        stackOnWorktreeId: worktreeId,
        githubRepo: 'acme/repo',
      }).success
    ).toBe(true);
  });

  it('rejects an upstream branch with a parent', () => {
    expect(
      personalPrepareSessionNextSchema.safeParse({
        ...base,
        stackOnWorktreeId: worktreeId,
        upstreamBranch: 'other',
      }).success
    ).toBe(false);
  });

  it('rejects a base branch and an upstream branch together', () => {
    expect(
      personalPrepareSessionNextSchema.safeParse({
        ...base,
        githubRepo: 'acme/repo',
        baseBranch: 'feat',
        upstreamBranch: 'other',
      }).success
    ).toBe(false);
  });

  it('accepts only the session id for sync and restack', () => {
    expect(
      baseSyncWorktreeBranchNextSchema.safeParse({
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }).success
    ).toBe(true);
    expect(
      baseRestackWorktreeBranchNextSchema.safeParse({
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        baseBranch: 'main',
      }).success
    ).toBe(false);
  });

  it('accepts only a worktree id for the read-only source query', () => {
    expect(baseGetStackedWorkspaceSourceNextSchema.safeParse({ worktreeId }).success).toBe(true);
    expect(
      baseGetStackedWorkspaceSourceNextSchema.safeParse({ worktreeId, prompt: 'no' }).success
    ).toBe(false);
  });

  it('round-trips the read-only stacked source output', () => {
    expect(
      baseStackedWorkspaceSourceNextOutputSchema.parse({
        worktreeId,
        repository: 'acme/repo',
        gitUrl: 'https://github.com/acme/repo.git',
        platform: 'github',
        branch: 'feat-parent',
        prNumber: 7,
        basePushed: false,
        githubIntegrationId: null,
        providerInput: { githubRepo: 'acme/repo', githubIntegrationId: null },
      })
    ).toMatchObject({ worktreeId, basePushed: false });
  });
});

describe('preview target schemas', () => {
  const WORKTREE_ID = 'worktree_12345678-1234-4234-9234-123456789abc';
  const WORKSPACE_ID = 'workspace_12345678-1234-4234-9234-123456789abc';

  it('accepts a worktree target or a standalone session target', () => {
    expect(
      baseCreatePreviewNextSchema.safeParse({ worktreeId: WORKTREE_ID, port: 5173 }).success
    ).toBe(true);
    expect(
      baseCreatePreviewNextSchema.safeParse({ cloudAgentSessionId: WORKSPACE_ID, port: 5173 })
        .success
    ).toBe(true);
  });

  it('requires exactly one target', () => {
    expect(baseCreatePreviewNextSchema.safeParse({ port: 5173 }).success).toBe(false);
    expect(
      baseCreatePreviewNextSchema.safeParse({
        worktreeId: WORKTREE_ID,
        cloudAgentSessionId: WORKSPACE_ID,
        port: 5173,
      }).success
    ).toBe(false);
  });

  it('rejects malformed targets', () => {
    expect(
      baseCreatePreviewNextSchema.safeParse({ worktreeId: 'worktree_1', port: 5173 }).success
    ).toBe(false);
    expect(
      baseCreatePreviewNextSchema.safeParse({ cloudAgentSessionId: 'agent_1', port: 5173 }).success
    ).toBe(false);
  });

  it('carries the route organization alongside a target', () => {
    expect(
      basePreviewOptionsNextSchema.safeParse({
        worktreeId: WORKTREE_ID,
        organizationId: '11111111-1111-4111-8111-111111111111',
      }).success
    ).toBe(true);
  });

  it('requires exactly one preview target', () => {
    expect(basePreviewOptionsNextSchema.safeParse({}).success).toBe(false);
    expect(
      basePreviewOptionsNextSchema.safeParse({
        worktreeId: WORKTREE_ID,
        cloudAgentSessionId: WORKSPACE_ID,
      }).success
    ).toBe(false);
    expect(basePreviewOptionsNextSchema.safeParse({ worktreeId: WORKTREE_ID }).success).toBe(true);
    expect(
      basePreviewOptionsNextSchema.safeParse({ cloudAgentSessionId: WORKSPACE_ID }).success
    ).toBe(true);
  });

  it('rejects unknown keys and canonicalizes uppercase organization ids', () => {
    expect(
      basePreviewOptionsNextSchema.safeParse({
        worktreeId: WORKTREE_ID,
        extra: true,
      }).success
    ).toBe(false);
    const parsed = basePreviewOptionsNextSchema.parse({
      worktreeId: WORKTREE_ID,
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase(),
    });
    expect(parsed.organizationId).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  });

  it('requires a non-empty hostTemplate and rejects extra keys on worker output', () => {
    expect(workerPreviewOptionsSchema.safeParse({ enabled: false }).success).toBe(true);
    expect(workerPreviewOptionsSchema.safeParse({ enabled: false, extra: true }).success).toBe(
      false
    );
    expect(workerPreviewOptionsSchema.safeParse({ enabled: true, hostTemplate: '' }).success).toBe(
      false
    );
    expect(
      workerPreviewOptionsSchema.safeParse({
        enabled: true,
        hostTemplate: 'p5173-test.preview.test',
      }).success
    ).toBe(true);
  });
});

describe('basePrepareSessionNextSchema config caps', () => {
  const prepareInput = {
    githubRepo: 'acme/repo',
    prompt: 'Prepare the session',
    mode: 'code',
    model: 'kilo/test-model',
  };

  const accepts = (overrides: Record<string, unknown>) =>
    basePrepareSessionNextSchema.safeParse({ ...prepareInput, ...overrides }).success;

  const filesOf = (count: number, content = 'x') =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`file-${index}.md`, content]));

  const skillWithFiles = (files: Record<string, string>) => ({
    name: 'skill',
    rawMarkdown: 'body',
    files,
  });

  const withLocalServer = (server: Record<string, unknown>) => ({
    mcpServers: { local: { type: 'local', command: ['node'], ...server } },
  });

  const withRemoteServer = (server: Record<string, unknown>) => ({
    mcpServers: { remote: { type: 'remote', url: 'https://example.com/mcp', ...server } },
  });

  const entries = (count: number, keyLength = 3, value = 'value') =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`K${index}`.padEnd(keyLength, 'x'), value])
    );

  it('caps companion files at 40 per skill', () => {
    expect(accepts({ runtimeSkills: [skillWithFiles(filesOf(40))] })).toBe(true);
    expect(accepts({ runtimeSkills: [skillWithFiles(filesOf(41))] })).toBe(false);
  });

  it('caps companion file contents at 500,000 characters per skill', () => {
    const atCap = filesOf(5, 'x'.repeat(100_000));
    const overCap = { ...atCap, 'extra.md': 'x' };
    expect(accepts({ runtimeSkills: [skillWithFiles(atCap)] })).toBe(true);
    expect(accepts({ runtimeSkills: [skillWithFiles(overCap)] })).toBe(false);
  });

  it('rejects unsafe skill companion file paths and case-folded duplicates', () => {
    expect(accepts({ runtimeSkills: [skillWithFiles({ 'notes.md': 'x' })] })).toBe(true);
    expect(accepts({ runtimeSkills: [skillWithFiles({ '': 'x' })] })).toBe(false);
    expect(accepts({ runtimeSkills: [skillWithFiles({ '../escape.md': 'x' })] })).toBe(false);
    expect(accepts({ runtimeSkills: [skillWithFiles({ 'nested/../escape.md': 'x' })] })).toBe(
      false
    );
    expect(accepts({ runtimeSkills: [skillWithFiles({ 'SKILL.md': 'x' })] })).toBe(false);
    expect(accepts({ runtimeSkills: [skillWithFiles({ 'skill.md': 'x' })] })).toBe(false);
    expect(accepts({ runtimeSkills: [skillWithFiles({ 'bad name.md': 'x' })] })).toBe(false);
    expect(accepts({ runtimeSkills: [skillWithFiles({ 'Notes.md': 'x', 'notes.md': 'y' })] })).toBe(
      false
    );
  });

  it('caps runtime skills at 50 and runtime agents at 20 entries', () => {
    const skill = (index: number) => ({ name: `skill-${index}`, rawMarkdown: 'body' });
    const agent = (index: number) => ({
      slug: `agent-${index}`,
      name: `Agent ${index}`,
      config: {},
    });
    const skills = (count: number) => Array.from({ length: count }, (_, index) => skill(index));
    const agents = (count: number) => Array.from({ length: count }, (_, index) => agent(index));

    expect(accepts({ runtimeSkills: skills(50) })).toBe(true);
    expect(accepts({ runtimeSkills: skills(51) })).toBe(false);
    expect(accepts({ runtimeAgents: agents(20) })).toBe(true);
    expect(accepts({ runtimeAgents: agents(21) })).toBe(false);
  });

  it('rejects reserved CLI agent slugs in runtime agents', () => {
    for (const slug of ['plan', 'code', 'custom', 'general', 'build']) {
      expect(accepts({ runtimeAgents: [{ slug, name: 'Reserved', config: {} }] })).toBe(false);
    }
    expect(accepts({ runtimeAgents: [{ slug: 'my-agent', name: 'Custom', config: {} }] })).toBe(
      true
    );
  });

  it('validates runtime agent permissions at the web boundary', () => {
    const withPermission = (permission: unknown) => ({
      runtimeAgents: [{ slug: 'my-agent', name: 'Custom', config: { permission } }],
    });

    expect(accepts(withPermission('allow'))).toBe(true);
    expect(accepts(withPermission({ edit: 'deny', bash: { 'git *': 'ask' } }))).toBe(true);
    expect(accepts(withPermission({ edit: null }))).toBe(true);

    expect(accepts(withPermission('sometimes'))).toBe(false);
    expect(accepts(withPermission({ edit: 'sometimes' }))).toBe(false);
    expect(accepts(withPermission({ bash: { 'git *': true } }))).toBe(false);
    expect(accepts(withPermission(['allow']))).toBe(false);
  });

  it('caps environment variables at 50 entries', () => {
    expect(accepts({ envVars: entries(50) })).toBe(true);
    expect(accepts({ envVars: entries(51) })).toBe(false);
  });

  it('caps MCP servers at 20 entries and server names at 100 characters', () => {
    const servers = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `server-${index}`,
          { type: 'local', command: ['node'] },
        ])
      );
    expect(accepts({ mcpServers: servers(20) })).toBe(true);
    expect(accepts({ mcpServers: servers(21) })).toBe(false);

    expect(
      accepts({ mcpServers: { ['n'.repeat(100)]: { type: 'local', command: ['node'] } } })
    ).toBe(true);
    expect(
      accepts({ mcpServers: { ['n'.repeat(101)]: { type: 'local', command: ['node'] } } })
    ).toBe(false);
  });

  it('caps a local server environment at 50 entries and keys at 256 characters', () => {
    expect(accepts(withLocalServer({ environment: entries(50) }))).toBe(true);
    expect(accepts(withLocalServer({ environment: entries(51) }))).toBe(false);
    expect(accepts(withLocalServer({ environment: entries(1, 256) }))).toBe(true);
    expect(accepts(withLocalServer({ environment: entries(1, 257) }))).toBe(false);
  });

  it('caps remote server headers at 50 entries and keys at 256 characters', () => {
    expect(accepts(withRemoteServer({ headers: entries(50) }))).toBe(true);
    expect(accepts(withRemoteServer({ headers: entries(51) }))).toBe(false);
    expect(accepts(withRemoteServer({ headers: entries(1, 256) }))).toBe(true);
    expect(accepts(withRemoteServer({ headers: entries(1, 257) }))).toBe(false);
  });

  it('caps local server commands at 50 arguments of 8192 characters', () => {
    expect(accepts(withLocalServer({ command: Array.from({ length: 50 }, () => 'arg') }))).toBe(
      true
    );
    expect(accepts(withLocalServer({ command: Array.from({ length: 51 }, () => 'arg') }))).toBe(
      false
    );
    expect(accepts(withLocalServer({ command: ['x'.repeat(8192)] }))).toBe(true);
    expect(accepts(withLocalServer({ command: ['x'.repeat(8193)] }))).toBe(false);
  });

  it('caps a remote server URL at 4096 characters', () => {
    const urlOf = (length: number) => `https://example.com/${'a'.repeat(length - 20)}`;
    expect(urlOf(4096)).toHaveLength(4096);
    expect(accepts(withRemoteServer({ url: urlOf(4096) }))).toBe(true);
    expect(accepts(withRemoteServer({ url: urlOf(4097) }))).toBe(false);
  });

  it('rejects an empty server name and an empty environment or header key', () => {
    expect(accepts({ mcpServers: { '': { type: 'local', command: ['node'] } } })).toBe(false);
    expect(accepts(withLocalServer({ environment: { '': 'value' } }))).toBe(false);
    expect(accepts(withRemoteServer({ headers: { '': 'value' } }))).toBe(false);
  });

  it('rejects fractional and non-positive MCP server timeouts', () => {
    for (const timeout of [0, -1, 1.5]) {
      expect(accepts(withLocalServer({ timeout }))).toBe(false);
      expect(accepts(withRemoteServer({ timeout }))).toBe(false);
    }
    expect(accepts(withLocalServer({ timeout: 3_600_000 }))).toBe(true);
    expect(accepts(withRemoteServer({ timeout: 3_600_000 }))).toBe(true);
  });

  it('caps plain MCP secret values at 8192 characters like the attach schema', () => {
    expect(accepts(withLocalServer({ environment: { KEY: 'x'.repeat(8192) } }))).toBe(true);
    expect(accepts(withLocalServer({ environment: { KEY: 'x'.repeat(8193) } }))).toBe(false);
    expect(accepts(withRemoteServer({ headers: { KEY: 'x'.repeat(8192) } }))).toBe(true);
    expect(accepts(withRemoteServer({ headers: { KEY: 'x'.repeat(8193) } }))).toBe(false);
  });

  it('caps the MCP secret plaintext and the submitted size', () => {
    const envWith = (count: number, value: string) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`KEY_${index}`, value]));
    // Values stay within their per-item cap, so only the materialized budget decides.
    const perValue = 'x'.repeat(4096);
    expect(perValue.length * 21).toBeGreaterThan(MAX_MCP_PLAINTEXT_BYTES);
    expect(accepts(withLocalServer({ environment: envWith(19, perValue) }))).toBe(true);
    expect(accepts(withLocalServer({ environment: envWith(21, perValue) }))).toBe(false);

    // Escaped bytes count, because the attach schema measures the serialized JSON.
    const control = String.fromCharCode(1).repeat(perValue.length);
    expect(accepts(withLocalServer({ environment: envWith(19, control) }))).toBe(false);
  });

  it('caps encrypted envelope strings', () => {
    const envelope = (dataLength: number, dekLength: number) => ({
      encryptedData: 'x'.repeat(dataLength),
      encryptedDEK: 'x'.repeat(dekLength),
      algorithm: 'rsa-aes-256-gcm',
      version: 1,
    });
    expect(accepts(withRemoteServer({ headers: { Authorization: envelope(32_816, 684) } }))).toBe(
      true
    );
    expect(accepts(withRemoteServer({ headers: { Authorization: envelope(32_817, 684) } }))).toBe(
      false
    );
    expect(accepts(withRemoteServer({ headers: { Authorization: envelope(32_816, 685) } }))).toBe(
      false
    );
  });

  it('accepts a realistic config that stays within every cap', () => {
    const skill = (name: string) => ({
      name,
      rawMarkdown: `---\nname: ${name}\n---\nBody`,
      files: filesOf(3, 'body'),
    });
    const input = {
      ...prepareInput,
      runtimeSkills: [skill('first-skill'), skill('second-skill')],
      envVars: entries(10),
      mcpServers: {
        local: {
          type: 'local',
          command: ['node', 'server.js'],
          environment: { LOCALE: 'en-US' },
        },
        remote: {
          type: 'remote',
          url: 'https://example.com/mcp',
          headers: {
            Authorization: {
              encryptedData: 'x'.repeat(32_816),
              encryptedDEK: 'x'.repeat(684),
              algorithm: 'rsa-aes-256-gcm',
              version: 1,
            },
            'X-Region': 'eu-west-1',
          },
        },
      },
    };
    expect(basePrepareSessionNextSchema.safeParse(input).success).toBe(true);
  });
});

describe('baseGetMessageResultNextOutputSchema', () => {
  it.each([
    'assistant_message_event',
    'manual_compact_summarize',
    'idle_reconciliation',
    'wrapper_failure',
    'interrupt',
    'delivery_failure',
    'canceled',
  ] as const)('accepts %s completion sources', completionSource => {
    expect(SessionMessageCompletionSourceSchema.safeParse(completionSource).success).toBe(true);
    expect(
      baseGetMessageResultNextOutputSchema.safeParse({
        cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789012',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        status: 'completed',
        createdAt: 1,
        completionSource,
      }).success
    ).toBe(true);
  });

  it('reuses the canonical message result status schema', () => {
    expect([...CLOUD_AGENT_MESSAGE_RESULT_STATUSES]).toEqual([
      'queued',
      'running',
      'completed',
      'failed',
      'interrupted',
    ]);
    expect(baseGetMessageResultNextOutputSchema.shape.status).toBe(
      CloudAgentMessageResultStatusSchema
    );
    expect(baseGetMessageResultNextOutputSchema.shape.assistant).toBe(
      CloudAgentMessageResultBaseOutputSchema.shape.assistant
    );
  });

  it('preserves shared message-result fields from the canonical base schema', () => {
    const result = {
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
      messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      status: 'completed',
      createdAt: 1,
      queuedAt: 2,
      acceptedAt: 3,
      terminalAt: 4,
      gateResult: 'pass',
      branch: 'feature/example',
      assistant: { messageId: 'assistant_1', text: 'done' },
    } as const;

    expect(baseGetMessageResultNextOutputSchema.parse(result)).toEqual(result);
  });

  it.each(CLOUD_AGENT_MESSAGE_RESULT_STATUSES)(
    'accepts canonical %s result statuses and rejects unknown ones',
    status => {
      const result = {
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        status,
        createdAt: 1,
      };
      expect(baseGetMessageResultNextOutputSchema.safeParse(result).success).toBe(true);
      expect(
        baseGetMessageResultNextOutputSchema.safeParse({ ...result, status: 'canceled' }).success
      ).toBe(false);
    }
  );
});

describe('terminal PTY schemas', () => {
  const sessionId = 'workspace_00000000-0000-4000-8000-000000000001';

  it('validates PTY ids with the shared 1..128 character pattern', () => {
    expect(cloudAgentTerminalPtyIdSchema.safeParse('pty-01_A').success).toBe(true);
    expect(cloudAgentTerminalPtyIdSchema.safeParse('a'.repeat(128)).success).toBe(true);
    expect(cloudAgentTerminalPtyIdSchema.safeParse('').success).toBe(false);
    expect(cloudAgentTerminalPtyIdSchema.safeParse('a'.repeat(129)).success).toBe(false);
    expect(cloudAgentTerminalPtyIdSchema.safeParse('bad id').success).toBe(false);
    expect(cloudAgentTerminalPtyIdSchema.safeParse('bad/id').success).toBe(false);
  });

  it('enforces the shared terminal dimension bounds', () => {
    expect(cloudAgentTerminalSizeSchema.safeParse({ cols: 2, rows: 2 }).success).toBe(true);
    expect(cloudAgentTerminalSizeSchema.safeParse({ cols: 500, rows: 200 }).success).toBe(true);
    for (const invalid of [
      { cols: 1, rows: 2 },
      { cols: 501, rows: 2 },
      { cols: 2, rows: 1 },
      { cols: 2, rows: 201 },
      { cols: 80.5, rows: 24 },
      { cols: 80, rows: 24.5 },
    ]) {
      expect(cloudAgentTerminalSizeSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('requires cols and rows together on create and resize inputs', () => {
    const base = { cloudAgentSessionId: sessionId };
    expect(baseCreateTerminalNextSchema.safeParse(base).success).toBe(true);
    expect(baseCreateTerminalNextSchema.safeParse({ ...base, cols: 80, rows: 24 }).success).toBe(
      true
    );
    const colsOnly = baseCreateTerminalNextSchema.safeParse({ ...base, cols: 80 });
    expect(colsOnly.success).toBe(false);
    expect(colsOnly.error?.issues[0]?.message).toBe('cols and rows must be provided together');
    expect(baseCreateTerminalNextSchema.safeParse({ ...base, rows: 24 }).success).toBe(false);
    expect(
      baseResizeTerminalNextSchema.safeParse({ ...base, ptyId: 'pty-1', cols: 80 }).success
    ).toBe(false);
    expect(baseCloseTerminalNextSchema.safeParse({ ...base, ptyId: 'bad id' }).success).toBe(false);
  });

  it('validates PTY descriptors and non-strict terminal result outputs', () => {
    const base = { cloudAgentSessionId: sessionId };
    const pty = {
      id: 'pty-1',
      title: 'Terminal',
      command: 'bash',
      args: [],
      cwd: '/workspace',
      status: 'running',
      pid: 123,
    };
    expect(cloudAgentTerminalPtySchema.safeParse(pty).success).toBe(true);
    expect(cloudAgentTerminalPtySchema.safeParse({ ...pty, status: 'paused' }).success).toBe(false);
    expect(
      baseCreateTerminalNextOutputSchema.safeParse({
        ...base,
        pty,
        ptyId: pty.id,
        extraFromNewerWorker: true,
      }).success
    ).toBe(true);
    expect(baseResizeTerminalNextOutputSchema.safeParse({ pty, extra: true }).success).toBe(true);
    expect(
      baseCloseTerminalNextOutputSchema.safeParse({ success: true, extra: true }).success
    ).toBe(true);
  });
});

describe('baseAnswerPermissionNextSchema', () => {
  const base = { sessionId: 'session-1', permissionId: 'permission-1' };

  it('accepts exactly the canonical permission responses', () => {
    expect([...PERMISSION_RESPONSES]).toEqual(['once', 'always', 'reject']);
    for (const response of ['once', 'always', 'reject']) {
      expect(baseAnswerPermissionNextSchema.safeParse({ ...base, response }).success).toBe(true);
    }
    expect(baseAnswerPermissionNextSchema.safeParse({ ...base, response: 'never' }).success).toBe(
      false
    );
  });
});

describe('repository path validation', () => {
  const base = {
    mode: 'code',
    model: 'kilo/test-model',
    prompt: 'Implement the change',
  };

  it('accepts GitHub owner/repo and GitLab nested project paths', () => {
    expect(
      basePrepareSessionNextSchema.safeParse({ ...base, githubRepo: 'acme/repo' }).success
    ).toBe(true);
    expect(
      basePrepareSessionNextSchema.safeParse({ ...base, gitlabProject: 'group/project' }).success
    ).toBe(true);
    expect(
      basePrepareSessionNextSchema.safeParse({
        ...base,
        gitlabProject: 'group/subgroup/project',
      }).success
    ).toBe(true);
  });

  it('rejects three-segment GitHub paths and single-segment GitLab paths', () => {
    expect(
      basePrepareSessionNextSchema.safeParse({ ...base, githubRepo: 'group/subgroup/repo' }).success
    ).toBe(false);
    expect(
      basePrepareSessionNextSchema.safeParse({ ...base, gitlabProject: 'project' }).success
    ).toBe(false);
  });

  it.each(['acme/..', 'acme/.', '../repo', './repo', 'group/../project', 'group/./project'])(
    'rejects dot segments in %s',
    repo => {
      expect(basePrepareSessionNextSchema.safeParse({ ...base, githubRepo: repo }).success).toBe(
        false
      );
      expect(basePrepareSessionNextSchema.safeParse({ ...base, gitlabProject: repo }).success).toBe(
        false
      );
      expect(
        basePrepareSessionNextSchema.safeParse({
          ...base,
          bitbucketRepo: {
            fullName: repo,
            workspaceUuid: MESSAGE_UUID,
            repositoryUuid: ATTACHMENT_ID,
          },
        }).success
      ).toBe(false);
    }
  );
});
