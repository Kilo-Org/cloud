import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as TrpcClientModule from '@trpc/client';
import type * as CloudAgentClientModule from './cloud-agent-client';
import {
  getSandboxAllocationRequest,
  type SandboxAllocationInput,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import type {
  CreateWorktreeChatInput,
  CreateWorktreeChatOutput,
  DeleteWorktreeInput,
  DeleteWorktreeOutput,
  PrepareSessionInput,
  SendMessageInput,
} from './cloud-agent-client';
import { signKiloToken } from '@kilocode/worker-utils/kilo-token';
import { UNCONFIRMED_MESSAGE_SEND_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import { ServiceSenderCredentialError } from '@kilocode/web-shared/lib/service-sender-auth';
import { currentWorkerCallScope } from './worker-call-scope';
import { CLOUD_AGENT_NEXT_CANONICAL_URL } from './sender-auth';
import { NETWORK_SECRET_STORE_REJECTION_MESSAGES } from '@kilocode/worker-utils/network-secrets';
import type {
  GetWorktreeFileOutput,
  WorktreeChangesSnapshot,
  WorktreeFileRecord,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';

const mockCreateTRPCClient = jest.fn(() => ({}));
const mockHttpLink =
  jest.fn<
    (options: {
      url: string;
      headers: (input: {
        op: { path: string; context?: { organizationId: string } };
      }) => Promise<Record<string, string>>;
      fetch: typeof fetch;
    }) => undefined
  >();
const mockCaptureException = jest.fn();
const mockGetWorktreeChanges =
  jest.fn<(input: { cloudAgentSessionId: string }) => Promise<unknown>>();
const mockRefreshWorktreeChanges =
  jest.fn<(input: { cloudAgentSessionId: string }) => Promise<unknown>>();
const mockGetWorktreeFile =
  jest.fn<(input: CloudAgentClientModule.GetWorktreeFileInput) => Promise<unknown>>();

import type * as SentryModule from '@sentry/nextjs';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';

const mockGetEnvVariable = jest.fn((name: string) =>
  name === 'CLOUD_AGENT_NEXT_API_URL' ? 'http://cloud-agent-next' : (process.env[name] ?? '')
);

jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: mockGetEnvVariable,
}));

jest.mock('@trpc/client', () => ({
  ...jest.requireActual<typeof TrpcClientModule>('@trpc/client'),
  createTRPCClient: mockCreateTRPCClient,
  httpLink: mockHttpLink,
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: mockCaptureException,
}));

jest.mock('./cloud-agent-client', () => {
  const createCloudAgentNextClient = jest.fn((_token: string) => ({ marker: 'default' }));
  const createSkippedBalanceCheckCloudAgentNextClient = jest.fn((_token: string) => ({
    marker: 'skipped-balance',
  }));
  return {
    createCloudAgentNextClient,
    createSkippedBalanceCheckCloudAgentNextClient,
    createCloudAgentNextClientForModel: jest.fn(
      (token: string, model: { isFree: boolean; hasUserByokAvailable: boolean }) =>
        model.isFree || model.hasUserByokAvailable
          ? createSkippedBalanceCheckCloudAgentNextClient(token)
          : createCloudAgentNextClient(token)
    ),
    rethrowCloudAgentError: jest.fn(),
  };
});

const { createTRPCClient, TRPCClientError } =
  jest.requireMock<jest.Mocked<typeof TrpcClientModule>>('@trpc/client');
const { captureException } = jest.requireMock<jest.Mocked<typeof SentryModule>>('@sentry/nextjs');

const clientModule: {
  createCloudAgentNextClient: jest.Mock;
  createSkippedBalanceCheckCloudAgentNextClient: jest.Mock;
  createCloudAgentNextClientForModel: (
    token: string,
    model: { isFree: boolean; hasUserByokAvailable: boolean }
  ) => unknown;
} = jest.requireMock('./cloud-agent-client');

const {
  createCloudAgentNextClient: mockCreateCloudAgentNextClient,
  createSkippedBalanceCheckCloudAgentNextClient: mockCreateSkippedBalanceCheckCloudAgentNextClient,
  createCloudAgentNextClientForModel,
} = clientModule;

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

beforeEach(() => {
  mockCreateCloudAgentNextClient.mockClear();
  mockCreateSkippedBalanceCheckCloudAgentNextClient.mockClear();
  mockCreateTRPCClient.mockClear();
  mockHttpLink.mockClear();
  mockCaptureException.mockClear();
});

// Load the real service classes the module mock above does not expose, so the
// remaining tests exercise the actual tRPC client, not a stub.
const realCloudAgentClientModule =
  jest.requireActual<typeof CloudAgentClientModule>('./cloud-agent-client');
const { CloudAgentNextClient, createSkippedBalanceCheckCloudAgentNextClient } =
  realCloudAgentClientModule;

describe('CloudAgentNextClient interruptSession', () => {
  it.each([
    ['CONFLICT', 'Could not stop workspace preparation. Try Stop again.', 0],
    ['CONFLICT', 'Unexpected conflict', 1],
    ['INTERNAL_SERVER_ERROR', 'Stop failed', 1],
  ] as const)('captures %s (%s) in Sentry %i times', async (code, message, captures) => {
    const error = Object.assign(new TRPCClientError(message), { data: { code } });
    const mutate = jest.fn<() => Promise<never>>().mockRejectedValueOnce(error);
    mockCreateTRPCClient.mockReturnValueOnce({ interruptSession: { mutate } });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = new CloudAgentNextClient('control-token');
      await expect(client.interruptSession('workspace-test')).rejects.toBe(error);
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledTimes(captures);
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('CloudAgentNextClient DO session history', () => {
  const input = {
    sessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    cursor: 'opaque',
    limit: 20,
  };
  const page = {
    kind: 'success',
    info: { id: 'ses_12345678901234567890123456' },
    messages: [],
    nextCursor: null,
    omittedItemCount: 0,
    updateCursor: 51,
  };
  const query =
    jest.fn<(request: CloudAgentClientModule.GetSessionMessagesPageInput) => Promise<unknown>>();

  beforeEach(() => {
    query.mockReset().mockResolvedValue(page);
    mockCreateTRPCClient.mockReturnValueOnce({ getSessionMessagesPage: { query } });
  });

  it('forwards the dedicated Worker query and preserves its mutation watermark', async () => {
    await expect(
      new CloudAgentNextClient('control-token').getSessionMessagesPage(input)
    ).resolves.toEqual(page);
    expect(query).toHaveBeenCalledWith(input);
  });

  it('runs the page query under the caller deadline', async () => {
    const deadlineAt = Date.now() + 1_000;
    query.mockImplementationOnce(async () => {
      expect(currentWorkerCallScope()).toMatchObject({
        destination: 'cloud-agent-next',
        procedure: 'getSessionMessagesPage',
        budget: { deadlineAt },
      });
      return page;
    });

    await new CloudAgentNextClient('control-token').getSessionMessagesPage(input, undefined, {
      deadlineAt,
    });
    expect(query).toHaveBeenCalledWith(input);
  });

  it('keeps a native child selector on the root Worker page query', async () => {
    const childInput = { ...input, kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb' };
    await new CloudAgentNextClient('control-token').getSessionMessagesPage(childInput);
    expect(query).toHaveBeenCalledWith(childInput);
  });

  it('validates Worker responses and returns not-found without another data source', async () => {
    const client = new CloudAgentNextClient('control-token');
    query.mockResolvedValueOnce({ ...page, updateCursor: -1 }).mockResolvedValueOnce(null);
    await expect(client.getSessionMessagesPage(input)).rejects.toThrow();
    await expect(client.getSessionMessagesPage(input)).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...input, sessionId: 'agent_12345678-1234-4234-9234-123456789abc' },
    { ...input, cursor: '' },
    { ...input, limit: 101 },
    { ...input, kiloSessionId: 'workspace_12345678-1234-4234-9234-123456789abc' },
  ])('rejects invalid page inputs before querying the Worker', async invalid => {
    await expect(
      new CloudAgentNextClient('control-token').getSessionMessagesPage(invalid)
    ).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
});

describe('CloudAgentNextClient review message results', () => {
  const input = {
    cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    messageId: 'msg_123456789abc123456789ABCDE',
  };
  const query = jest.fn<(request: typeof input) => Promise<unknown>>();

  beforeEach(() => {
    query.mockReset();
    mockCreateTRPCClient.mockReturnValueOnce({ getMessageResult: { query } });
  });

  it('returns terminal assistant text, timestamps, branch, and preparation', async () => {
    const result = {
      ...input,
      status: 'completed',
      createdAt: 1,
      queuedAt: 2,
      acceptedAt: 3,
      terminalAt: 4,
      completionSource: 'assistant_message_event',
      gateResult: 'pass',
      branch: '',
      preparation: { status: 'completed' },
      assistant: { messageId: 'msg_abcdef123456ABCDEF123456', text: 'terminal text' },
    };
    query.mockResolvedValue(result);
    await expect(new CloudAgentNextClient('token').getMessageResult(input)).resolves.toEqual(
      result
    );
    expect(query).toHaveBeenCalledWith(input);
  });

  it('tolerates newer Worker fields at the top level and inside preparation', async () => {
    query.mockResolvedValue({
      ...input,
      status: 'completed',
      createdAt: 1,
      assistant: { messageId: 'msg_abcdef123456ABCDEF123456', text: 'terminal text' },
      futureLifecycleField: 'added by a newer Worker',
      preparation: { status: 'completed', futurePreparationField: 'added by a newer Worker' },
    });
    await expect(new CloudAgentNextClient('token').getMessageResult(input)).resolves.toEqual({
      ...input,
      status: 'completed',
      createdAt: 1,
      assistant: { messageId: 'msg_abcdef123456ABCDEF123456', text: 'terminal text' },
      preparation: { status: 'completed' },
    });
  });

  it('preserves a legacy failure without a stage and returns safe preparation details', async () => {
    const result = {
      ...input,
      status: 'failed',
      createdAt: 1,
      terminalAt: 2,
      completionSource: 'wrapper_failure',
      failure: {
        code: 'workspace_setup_failed',
        subtype: 'git_clone_timeout',
        message: 'safe failure',
        retryable: true,
      },
      preparation: {
        status: 'failed',
        failedStepLabel: 'Clone repository',
        reason: 'Clone timed out',
      },
    };
    query.mockResolvedValue(result);
    await expect(new CloudAgentNextClient('token').getMessageResult(input)).resolves.toEqual(
      result
    );
  });

  it('distinguishes the exact message-not-found response from missing sessions', async () => {
    query.mockRejectedValueOnce(
      new TRPCClientError('Message not found', {
        result: {
          error: {
            message: 'Message not found',
            code: -32004,
            data: { code: 'NOT_FOUND', httpStatus: 404 },
          },
        },
      })
    );
    await expect(new CloudAgentNextClient('token').getMessageResult(input)).resolves.toBeNull();
  });

  it.each(['Session not found', 'Access denied'])(
    'does not interpret %s as permission to retry',
    async message => {
      const failure = new TRPCClientError(message, {
        result: {
          error: { message, code: -32004, data: { code: 'NOT_FOUND', httpStatus: 404 } },
        },
      });
      query.mockRejectedValueOnce(failure);
      const thrown = await new CloudAgentNextClient('token').getMessageResult(input).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(thrown).toMatchObject({ message: 'Message result unavailable' });
      expect((thrown as { cause?: unknown }).cause).toBe(failure);
      expect(mockCaptureException).toHaveBeenCalledWith(
        failure,
        expect.objectContaining({
          tags: { source: 'cloud-agent-next-client', endpoint: 'getMessageResult' },
        })
      );
    }
  );

  it.each([
    [
      'Message result is temporarily unavailable',
      'SERVICE_UNAVAILABLE',
      'Message result is temporarily unavailable',
    ],
    ['Unexpected worker detail', 'INTERNAL_SERVER_ERROR', 'Message result unavailable'],
  ])('relays only the approved unavailable message: %s', async (message, code, safeMessage) => {
    query.mockRejectedValueOnce(
      new TRPCClientError(message, {
        result: {
          error: { message, code: -32003, data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } },
        },
      })
    );
    await expect(new CloudAgentNextClient('token').getMessageResult(input)).rejects.toMatchObject({
      code,
      message: safeMessage,
    });
  });

  it('rejects unrecognized lifecycle state instead of confirming admission', async () => {
    query.mockResolvedValue({ ...input, status: 'not-admitted' });
    await expect(new CloudAgentNextClient('token').getMessageResult(input)).rejects.toThrow();
  });
});

describe('CloudAgentNextClient getEgressAudit', () => {
  const input = {
    cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    cursor: 6,
    limit: 10,
  };
  const query =
    jest.fn<(request: CloudAgentClientModule.GetEgressAuditInput) => Promise<unknown>>();
  const audit = {
    records: [
      {
        id: 7,
        requestId: '12345678-1234-4234-9234-123456789abc',
        allocationRef: 'allocation:1',
        timestamp: '2026-10-15T12:00:00.000Z',
        method: 'GET',
        hostname: 'example.com',
        protocol: 'https:',
        port: 443,
        decision: 'allowed',
      },
    ],
    nextCursor: 7,
  };

  beforeEach(() => {
    query.mockReset();
    mockCreateTRPCClient.mockReturnValueOnce({ getEgressAudit: { query } });
  });

  it.each([audit, { records: [], nextCursor: null }])(
    'validates audit pages and forwards session pagination unchanged',
    async output => {
      query.mockResolvedValue(output);
      await expect(new CloudAgentNextClient('token').getEgressAudit(input)).resolves.toEqual(
        output
      );
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith(input);
    }
  );

  it.each([
    { records: [] },
    { records: [], nextCursor: -1 },
    { records: [{ ...audit.records[0], decision: 'unknown' }], nextCursor: null },
    { records: [{ ...audit.records[0], hostname: 'example.com/private' }], nextCursor: null },
    { records: Array.from({ length: 101 }, () => audit.records[0]), nextCursor: null },
  ])('rejects invalid audit responses: %j', async output => {
    query.mockResolvedValue(output);
    await expect(new CloudAgentNextClient('token').getEgressAudit(input)).rejects.toThrow();
  });

  it('strips fields outside the public audit response', async () => {
    query.mockResolvedValue({
      ...audit,
      sandboxId: 'private-sandbox',
      records: audit.records.map(record => ({ ...record, url: 'https://example.com/private' })),
    });
    await expect(new CloudAgentNextClient('token').getEgressAudit(input)).resolves.toEqual(audit);
  });

  it('sends only the session, pagination and organization pin', async () => {
    query.mockResolvedValue(audit);
    await new CloudAgentNextClient('token').getEgressAudit({
      ...input,
      organizationId: '87654321-4321-4321-8321-cba987654321',
      unexpected: 'dropped',
    } as CloudAgentClientModule.GetEgressAuditInput);
    expect(query).toHaveBeenCalledWith({
      ...input,
      organizationId: '87654321-4321-4321-8321-cba987654321',
    });
  });

  it.each([
    { code: 'UNAUTHORIZED', httpStatus: 401 },
    { code: 'FORBIDDEN', httpStatus: 403 },
    { code: 'PRECONDITION_FAILED', httpStatus: 412 },
  ])('preserves Worker $code denials', async data => {
    query.mockRejectedValue(
      new TRPCClientError('Audit unavailable', {
        result: { error: { message: 'Audit unavailable', code: -32003, data } },
      })
    );
    await expect(new CloudAgentNextClient('token').getEgressAudit(input)).rejects.toMatchObject({
      code: data.code,
      message: 'Audit unavailable',
    });
  });

  it('propagates transport failures without turning them into an empty audit page', async () => {
    const failure = new Error('connection lost');
    query.mockRejectedValue(failure);
    await expect(new CloudAgentNextClient('token').getEgressAudit(input)).rejects.toBe(failure);
  });
});

describe('CloudAgentNextClient listChildSessions', () => {
  const input = {
    limit: 20,
    cursor: '12345678-1234-4234-9234-123456789abc',
    organizationId: '87654321-4321-4321-8321-cba987654321',
  };
  const query =
    jest.fn<(request: typeof input) => Promise<CloudAgentClientModule.ListChildSessionsOutput>>();

  beforeEach(() => {
    query.mockReset();
    mockCreateTRPCClient.mockReturnValueOnce({ listChildSessions: { query } });
  });

  it('forwards the page request and returns every child field', async () => {
    query.mockResolvedValue({
      sessions: [
        {
          cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
          initialMessageId: 'msg_123456789abc123456789ABCDE',
          worktreeId: 'worktree_12345678-1234-4234-9234-123456789abc',
        },
        { cloudAgentSessionId: 'workspace_22345678-1234-4234-9234-123456789abc' },
      ],
      nextCursor: '22345678-1234-4234-9234-123456789abc',
    });
    await expect(new CloudAgentNextClient('token').listChildSessions(input)).resolves.toEqual({
      sessions: [
        {
          cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
          initialMessageId: 'msg_123456789abc123456789ABCDE',
          worktreeId: 'worktree_12345678-1234-4234-9234-123456789abc',
        },
        { cloudAgentSessionId: 'workspace_22345678-1234-4234-9234-123456789abc' },
      ],
      nextCursor: '22345678-1234-4234-9234-123456789abc',
    });
    expect(query).toHaveBeenCalledWith(input);
  });

  it('reports the Worker error instead of inventing an empty page', async () => {
    const failure = new TRPCClientError('Cloud Agent authority denied');
    query.mockRejectedValueOnce(failure);
    await expect(new CloudAgentNextClient('token').listChildSessions(input)).rejects.toBe(failure);
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        tags: { source: 'cloud-agent-next-client', endpoint: 'listChildSessions' },
      })
    );
  });
});

describe('CloudAgentNextClient worktree changes', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const snapshot: WorktreeChangesSnapshot = {
    schemaVersion: 2,
    revision: 1,
    capturedAt: '2026-08-26T12:00:00.000Z',
    comparison: { baseRef: 'origin/main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
    files: [
      {
        path: 'src/odd\nfile.ts',
        revision: 1,
        status: 'modified',
        additions: 2,
        deletions: 1,
        tracked: true,
        binary: false,
        countsComplete: true,
      },
    ],
    truncated: false,
  };

  beforeEach(() => {
    mockGetWorktreeChanges.mockReset();
    mockRefreshWorktreeChanges.mockReset();
    mockCreateTRPCClient.mockReturnValueOnce({
      getWorktreeChanges: { query: mockGetWorktreeChanges },
      refreshWorktreeChanges: { mutate: mockRefreshWorktreeChanges },
    });
  });

  it.each([null, snapshot])(
    'validates saved query responses without changing paths',
    async saved => {
      mockGetWorktreeChanges.mockResolvedValue({ snapshot: saved });
      const client = new CloudAgentNextClient('token');

      await expect(client.getWorktreeChanges(cloudAgentSessionId)).resolves.toEqual({
        snapshot: saved,
      });
      expect(mockGetWorktreeChanges).toHaveBeenCalledWith({ cloudAgentSessionId });
      expect(mockRefreshWorktreeChanges).not.toHaveBeenCalled();
    }
  );

  it('normalizes a valid v1 response before returning it to callers', async () => {
    const legacy = {
      ...snapshot,
      schemaVersion: 1,
      files: snapshot.files.map(({ revision: _revision, ...file }) => file),
    };
    mockGetWorktreeChanges.mockResolvedValue({ snapshot: legacy });
    await expect(
      new CloudAgentNextClient('token').getWorktreeChanges(cloudAgentSessionId)
    ).resolves.toEqual({ snapshot });
  });

  it.each(['refreshed', 'offline', 'failed'] as const)(
    'validates %s refresh responses',
    async status => {
      mockRefreshWorktreeChanges.mockResolvedValue({ status, snapshot });
      const client = new CloudAgentNextClient('token');

      await expect(client.refreshWorktreeChanges(cloudAgentSessionId)).resolves.toEqual({
        status,
        snapshot,
      });
      expect(mockRefreshWorktreeChanges).toHaveBeenCalledWith({ cloudAgentSessionId });
      expect(mockGetWorktreeChanges).not.toHaveBeenCalled();
    }
  );

  it.each(['offline', 'failed'] as const)('accepts %s without a saved snapshot', async status => {
    mockRefreshWorktreeChanges.mockResolvedValue({ status, snapshot: null });
    await expect(
      new CloudAgentNextClient('token').refreshWorktreeChanges(cloudAgentSessionId)
    ).resolves.toEqual({ status, snapshot: null });
  });

  it.each([
    { snapshot: { ...snapshot, schemaVersion: 3 } },
    { snapshot: { ...snapshot, revision: 0 } },
    { snapshot: { ...snapshot, capturedAt: 'not-a-date' } },
    { snapshot: { ...snapshot, files: [{ ...snapshot.files[0], patch: 'file content' }] } },
    { snapshot: { ...snapshot, files: [{ ...snapshot.files[0], countsComplete: undefined }] } },
  ])('rejects invalid persisted responses', async response => {
    mockGetWorktreeChanges.mockResolvedValue(response);
    await expect(
      new CloudAgentNextClient('token').getWorktreeChanges(cloudAgentSessionId)
    ).rejects.toThrow();
  });

  it.each([
    { status: 'refreshed', snapshot: null },
    { status: 'unknown', snapshot },
    { status: 'failed', snapshot: { ...snapshot, revision: -1 } },
  ])('rejects invalid refresh responses', async response => {
    mockRefreshWorktreeChanges.mockResolvedValue(response);
    await expect(
      new CloudAgentNextClient('token').refreshWorktreeChanges(cloudAgentSessionId)
    ).rejects.toThrow();
  });
});

describe('CloudAgentNextClient saved worktree files', () => {
  const input = {
    cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    path: 'src/odd\nfile.ts',
    expectedRevision: 7,
  };
  const file: WorktreeFileRecord = {
    schemaVersion: 1,
    revision: 7,
    path: input.path,
    diff: {
      status: 'available',
      patch: 'diff --git a/file b/file\nold mode 100644\nnew mode 100755\n',
    },
    content: { status: 'available', source: 'current', text: '' },
  };
  const saved: GetWorktreeFileOutput = {
    status: 'available',
    file,
    capturedAt: '2026-08-28T10:00:00.000Z',
    comparison: { baseRef: 'origin/main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
  };

  beforeEach(() => {
    mockGetWorktreeFile.mockReset();
    mockGetWorktreeChanges.mockReset();
    mockRefreshWorktreeChanges.mockReset();
    mockCaptureException.mockClear();
    mockCreateTRPCClient.mockReturnValueOnce({ getWorktreeFile: { query: mockGetWorktreeFile } });
  });

  it.each([
    saved,
    {
      ...saved,
      status: 'omitted',
      file: {
        ...file,
        diff: { status: 'omitted', reason: 'binary' },
        content: { status: 'unavailable', reason: 'binary' },
      },
    },
    { status: 'not_captured' },
    { status: 'no_longer_listed', currentRevision: 8 },
    { status: 'stale', currentRevision: 8 },
  ] satisfies GetWorktreeFileOutput[])(
    'returns the validated saved state without refreshing',
    async response => {
      mockGetWorktreeFile.mockResolvedValue(response);
      await expect(new CloudAgentNextClient('token').getWorktreeFile(input)).resolves.toEqual(
        response
      );
      expect(mockGetWorktreeFile).toHaveBeenCalledWith(input);
      expect(mockGetWorktreeChanges).not.toHaveBeenCalled();
      expect(mockRefreshWorktreeChanges).not.toHaveBeenCalled();
    }
  );

  it.each([
    { ...saved, file: { ...file, schemaVersion: 2 } },
    { ...saved, file: { ...file, path: 'other.ts' } },
    { ...saved, file: { ...file, revision: 6 } },
    { ...saved, status: 'omitted' },
    {
      ...saved,
      file: {
        ...file,
        content: { status: 'available', source: 'current', text: 'x'.repeat(100 * 1024) },
      },
    },
    { ...saved, file: { ...file, diff: { status: 'available', patch: 'x'.repeat(512 * 1024) } } },
    { status: 'stale', currentRevision: 0 },
  ])('rejects invalid or mismatched saved responses', async response => {
    mockGetWorktreeFile.mockResolvedValue(response);
    await expect(new CloudAgentNextClient('token').getWorktreeFile(input)).rejects.toThrow();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it.each(['uncommitted', 'against-base-branch'] as const)(
    'forwards and validates %s scope',
    async scope => {
      const scopedInput = { ...input, scope };
      const response = { ...saved, file: { ...file, scope } };
      mockGetWorktreeFile.mockResolvedValue(response);
      const client = new CloudAgentNextClient('token');
      await expect(client.getWorktreeFile(scopedInput)).resolves.toEqual(response);
      expect(mockGetWorktreeFile).toHaveBeenCalledWith(scopedInput);
      for (const wrongScope of [undefined, 'uncommitted', 'against-base-branch'] as const) {
        if (wrongScope === scope) continue;
        mockGetWorktreeFile.mockResolvedValue({ ...saved, file: { ...file, scope: wrongScope } });
        await expect(client.getWorktreeFile(scopedInput)).rejects.toThrow(
          'Saved worktree file does not match the query'
        );
      }
    }
  );

  it('accepts the selected scoped body for an unscoped standalone query', async () => {
    const response = { ...saved, file: { ...file, scope: 'uncommitted' as const } };
    mockGetWorktreeFile.mockResolvedValue(response);
    await expect(new CloudAgentNextClient('token').getWorktreeFile(input)).resolves.toEqual(
      response
    );
  });

  it.each(['validation', 'transport'] as const)(
    'does not propagate or log content-bearing %s errors',
    async failure => {
      const marker = 'private-saved-source-marker';
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        if (failure === 'transport') mockGetWorktreeFile.mockRejectedValue(new Error(marker));
        else
          mockGetWorktreeFile.mockResolvedValue({
            ...saved,
            file: { ...file, diff: { status: 'omitted', reason: marker } },
          });
        const error = await new CloudAgentNextClient('token')
          .getWorktreeFile(input)
          .catch((error: unknown) => error);
        expect(error).toBeInstanceOf(Error);
        if (!(error instanceof Error)) throw new Error('Expected a safe error');
        expect(error.message).not.toContain(marker);
        expect(error.cause).toBeUndefined();
        expect(log).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
        expect(mockCaptureException).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
        warn.mockRestore();
      }
    }
  );
});

describe('CloudAgentNextClient prepare fields', () => {
  it('forwards prepare input unchanged', async () => {
    const input: PrepareSessionInput = {
      githubRepo: 'acme/repo',
      prompt: 'Launch a task',
      mode: 'code',
      model: 'kilo/test-model',
      autoInitiate: true,
    };
    const mutate = jest
      .fn<CloudAgentClientModule.CloudAgentNextClient['prepareSession']>()
      .mockResolvedValue({
        kiloSessionId: 'ses_12345678901234567890123456',
        cloudAgentSessionId: 'workspace_child',
      });
    mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });
    await new CloudAgentNextClient('scoped-control-token').prepareSession(input);
    expect(mutate).toHaveBeenCalledWith(input);
  });
});

describe('createCloudAgentNextClientForModel', () => {
  it('returns the default client when the model is paid and has no BYOK', () => {
    const result = createCloudAgentNextClientForModel('token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
    expect(result).toEqual({ marker: 'default' });
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('token');
    expect(mockCreateSkippedBalanceCheckCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('returns the skipped-balance client when the model is free', () => {
    const result = createCloudAgentNextClientForModel('token', {
      isFree: true,
      hasUserByokAvailable: false,
    });
    expect(result).toEqual({ marker: 'skipped-balance' });
    expect(mockCreateSkippedBalanceCheckCloudAgentNextClient).toHaveBeenCalledWith('token');
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('returns the skipped-balance client when the model is BYOK-capable, even if it is not free', () => {
    const result = createCloudAgentNextClientForModel('token', {
      isFree: false,
      hasUserByokAvailable: true,
    });
    expect(result).toEqual({ marker: 'skipped-balance' });
    expect(mockCreateSkippedBalanceCheckCloudAgentNextClient).toHaveBeenCalledWith('token');
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });
});

describe('createSkippedBalanceCheckCloudAgentNextClient', () => {
  it('forwards the token with the skipped-balance-check policy headers', async () => {
    const { token } = await signKiloToken({
      userId: 'synthetic-skipped-balance-user',
      pepper: 'synthetic-skipped-balance-pepper',
      secret: 'synthetic-skipped-balance-secret',
      expiresInSeconds: 60,
    });
    const prepareSession = jest.fn(async () => ({
      kiloSessionId: 'ses_12345678901234567890123456',
      cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    }));
    const getSession = jest.fn<
      (input: { cloudAgentSessionId: string }, options?: unknown) => Promise<Record<string, never>>
    >(async () => ({}));
    const interruptSession = jest.fn<
      (input: {
        sessionId: string;
      }) => Promise<{ success: boolean; message: string; processesFound: boolean }>
    >(async () => ({
      success: true,
      message: 'interrupted',
      processesFound: true,
    }));
    const initiateFromKilocodeSessionV2 = jest.fn<
      (input: { cloudAgentSessionId: string }) => Promise<Record<string, never>>
    >(async () => ({}));
    const sendMessageV2 = jest.fn(async () => ({}));
    mockCreateTRPCClient.mockReturnValueOnce({
      prepareSession: { mutate: prepareSession },
      getSession: { query: getSession },
      interruptSession: { mutate: interruptSession },
      initiateFromKilocodeSessionV2: { mutate: initiateFromKilocodeSessionV2 },
      sendMessageV2: { mutate: sendMessageV2 },
    });

    const client = createSkippedBalanceCheckCloudAgentNextClient(token);
    const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
    await client.prepareSession({ prompt: 'Build an app', mode: 'code', model: 'kilo/test-model' });
    await client.getSession(cloudAgentSessionId);
    await client.interruptSession(cloudAgentSessionId);
    await client.initiateFromPreparedSession({ cloudAgentSessionId });
    await client.sendMessage({
      cloudAgentSessionId,
      payload: { type: 'prompt', prompt: 'Continue', mode: 'code', model: 'kilo/test-model' },
    });

    expect(mockHttpLink).toHaveBeenCalledWith({
      url: 'http://cloud-agent-next/trpc',
      headers: expect.any(Function),
      fetch: expect.any(Function),
    });
    expect(
      await mockHttpLink.mock.calls[0]?.[0].headers({ op: { path: 'prepareSession' } })
    ).toEqual({
      Authorization: `Bearer ${token}`,
      'x-skip-balance-check': 'true',
      'x-internal-api-key': 'test-secret',
    });
    expect(prepareSession).toHaveBeenCalledTimes(1);
    expect(getSession).toHaveBeenCalledWith({ cloudAgentSessionId }, undefined);
    expect(interruptSession).toHaveBeenCalledWith({ sessionId: cloudAgentSessionId });
    expect(initiateFromKilocodeSessionV2).toHaveBeenCalledWith({ cloudAgentSessionId });
    expect(sendMessageV2).toHaveBeenCalledTimes(1);
  });
});

it('places the validated organization on the Worker session-read request', async () => {
  const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const cloudAgentSessionId = `workspace_${organizationId}`;
  const getSession = jest.fn<
    (
      input: { cloudAgentSessionId: string; organizationId: string },
      options?: unknown
    ) => Promise<Record<string, never>>
  >(async () => ({}));
  mockCreateTRPCClient.mockReturnValueOnce({ getSession: { query: getSession } });
  const { CloudAgentNextClient } =
    jest.requireActual<typeof CloudAgentClientModule>('./cloud-agent-client');
  const client = new CloudAgentNextClient('synthetic-token');

  await client.getSession(cloudAgentSessionId, organizationId);

  expect(getSession).toHaveBeenCalledWith(
    { cloudAgentSessionId, organizationId },
    { context: { organizationId } }
  );
  await expect(
    mockHttpLink.mock.lastCall?.[0].headers({
      op: { path: 'getSession', context: { organizationId } },
    })
  ).resolves.toMatchObject({
    Authorization: 'Bearer synthetic-token',
    'x-kilocode-organizationid': organizationId,
  });
});

it('places the prepare organization context on the Worker mutation and link header', async () => {
  const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const mutate = jest
    .fn<
      (
        input: PrepareSessionInput,
        options?: { signal?: AbortSignal; context?: { organizationId: string } }
      ) => Promise<{ kiloSessionId: string; cloudAgentSessionId: string }>
    >()
    .mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      cloudAgentSessionId: `workspace_${organizationId}`,
    });
  mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });

  await new CloudAgentNextClient('synthetic-token').prepareSession({
    kilocodeOrganizationId: organizationId,
    prompt: 'Build the feature',
    mode: 'code',
    model: 'kilo/test-model',
  });

  expect(mutate).toHaveBeenCalledWith(expect.anything(), {
    context: { organizationId },
  });
  await expect(
    mockHttpLink.mock.lastCall?.[0].headers({
      op: { path: 'prepareSession', context: { organizationId } },
    })
  ).resolves.toMatchObject({
    'x-kilocode-organizationid': organizationId,
  });
});

it('omits the prepare organization context and link header when no organization is named', async () => {
  const mutate = jest
    .fn<
      (
        input: PrepareSessionInput,
        options?: { signal?: AbortSignal; context?: { organizationId: string } }
      ) => Promise<{ kiloSessionId: string; cloudAgentSessionId: string }>
    >()
    .mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      cloudAgentSessionId: 'workspace_personal',
    });
  mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });

  await new CloudAgentNextClient('synthetic-token').prepareSession({
    prompt: 'Build the feature',
    mode: 'code',
    model: 'kilo/test-model',
  });

  expect(mutate).toHaveBeenCalledWith(expect.anything());
  expect(mutate.mock.calls[0]).toHaveLength(1);
  const headers = await mockHttpLink.mock.lastCall?.[0].headers({
    op: { path: 'prepareSession' },
  });
  expect(headers).not.toHaveProperty('x-kilocode-organizationid');
});

it('sends a forwarded UTS preparation read to the canonical Worker for its organization, without an internal key', async () => {
  const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const cloudAgentSessionId = `workspace_${organizationId}`;
  const getPreparationAttempts = jest.fn<
    (input: { cloudAgentSessionId: string }, options?: unknown) => Promise<unknown[]>
  >(async () => []);
  mockCreateTRPCClient.mockReturnValueOnce({
    getPreparationAttempts: { query: getPreparationAttempts },
  });
  mockGetEnvVariable.mockReturnValueOnce(CLOUD_AGENT_NEXT_CANONICAL_URL);
  const { CloudAgentNextClient } =
    jest.requireActual<typeof CloudAgentClientModule>('./cloud-agent-client');
  const client = new CloudAgentNextClient('synthetic-uts-token', { forwardedUtsBearer: true });

  await client.getPreparationAttempts(cloudAgentSessionId, organizationId);

  expect(getPreparationAttempts).toHaveBeenCalledWith(
    { cloudAgentSessionId },
    { context: { organizationId } }
  );
  const link = mockHttpLink.mock.lastCall?.[0];
  expect(link?.url).toBe(`${CLOUD_AGENT_NEXT_CANONICAL_URL}/trpc`);
  await expect(
    link?.headers({ op: { path: 'getPreparationAttempts', context: { organizationId } } })
  ).resolves.toEqual({
    Authorization: 'Bearer synthetic-uts-token',
    'x-kilocode-organizationid': organizationId,
  });
});

describe('CloudAgentNextClient sandbox selection', () => {
  const kilocodeOrganizationId = '9a283301-b75d-4375-a1ba-e319a02e18b7';

  it('forwards personal capability discovery without an organization', async () => {
    const query = jest
      .fn<CloudAgentClientModule.CloudAgentNextClient['getSandboxSelectionOptions']>()
      .mockResolvedValue({ enabled: true, options: [] });
    mockCreateTRPCClient.mockReturnValueOnce({ getSandboxSelectionOptions: { query } });

    await expect(
      new CloudAgentNextClient('auth-token').getSandboxSelectionOptions({})
    ).resolves.toEqual({ enabled: true, options: [] });
    expect(query).toHaveBeenCalledWith({});
  });

  it.each([undefined, false, true])(
    'forwards optional devcontainer context: %j',
    async devcontainer => {
      const input = {
        kilocodeOrganizationId,
        ...(devcontainer !== undefined ? { devcontainer } : {}),
      };
      const capabilities: SandboxSelectionCapabilities = {
        enabled: true,
        defaultDestination: getSandboxAllocationRequest('aws-ec2-8g'),
        options: [
          { allocation: getSandboxAllocationRequest('aws-ec2-8g') },
          {
            allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' },
          },
        ],
      };
      const query = jest
        .fn<CloudAgentClientModule.CloudAgentNextClient['getSandboxSelectionOptions']>()
        .mockResolvedValue(capabilities);
      mockCreateTRPCClient.mockReturnValueOnce({ getSandboxSelectionOptions: { query } });

      await expect(
        new CloudAgentNextClient('auth-token').getSandboxSelectionOptions(input)
      ).resolves.toEqual(capabilities);
      expect(query).toHaveBeenCalledWith(input);
    }
  );

  it('normalizes older capabilities without inventing a default destination', async () => {
    mockCreateTRPCClient.mockReturnValueOnce({
      getSandboxSelectionOptions: {
        query: jest.fn(async () => ({
          enabled: true,
          options: [{ allocation: 'cloudflare-containers-standard-3', available: true }],
        })),
      },
    });
    await expect(
      new CloudAgentNextClient('auth-token').getSandboxSelectionOptions({ kilocodeOrganizationId })
    ).resolves.toEqual({
      enabled: true,
      options: [{ allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') }],
    });
  });

  it('does not turn capability failure into an available default', async () => {
    const error = new Error('Worker unavailable');
    mockCreateTRPCClient.mockReturnValueOnce({
      getSandboxSelectionOptions: {
        query: jest.fn(async () => {
          throw error;
        }),
      },
    });
    await expect(
      new CloudAgentNextClient('auth-token').getSandboxSelectionOptions({ kilocodeOrganizationId })
    ).rejects.toBe(error);
  });

  it('rejects invalid capability descriptors', async () => {
    mockCreateTRPCClient.mockReturnValueOnce({
      getSandboxSelectionOptions: {
        query: jest.fn(async () => ({
          enabled: true,
          options: [
            {
              allocation: {
                provider: { id: 'cloudflare', account: 'byoc' },
                instanceType: 'single',
              },
            },
          ],
        })),
      },
    });
    await expect(
      new CloudAgentNextClient('auth-token').getSandboxSelectionOptions({ kilocodeOrganizationId })
    ).rejects.toThrow();
  });

  it('sends workspace continuation without the legacy autoInitiate field', async () => {
    const mutate = jest
      .fn<CloudAgentClientModule.CloudAgentNextClient['prepareSession']>()
      .mockResolvedValue({
        kiloSessionId: 'ses_00000000000000000000000000',
        cloudAgentSessionId: 'workspace_test',
      });
    mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });

    await new CloudAgentNextClient('auth-token').prepareSession({
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      cloneFromKiloSessionId: 'ses_12345678901234567890123456',
      workspaceContinuation: true,
      operationKey: '12345678-1234-4234-9234-123456789abc',
      autoInitiate: true,
    });

    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceContinuation: true, autoInitiate: undefined })
    );
  });

  it.each([
    undefined,
    'isolated-standard',
    'vercel-small',
    getSandboxAllocationRequest('cloudflare-shared'),
    getSandboxAllocationRequest('vercel-large'),
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'small' },
  ] satisfies Array<SandboxAllocationInput | undefined>)(
    'forwards the prepare wire allocation unchanged: %j',
    async sandboxAllocation => {
      const input: PrepareSessionInput = {
        kilocodeOrganizationId,
        githubRepo: 'acme/repo',
        prompt: 'Build the feature',
        mode: 'code',
        model: 'kilo/test-model',
        operationKey: '12345678-1234-4234-9234-123456789abc',
        autoInitiate: true,
        ...(sandboxAllocation ? { sandboxAllocation } : {}),
      };
      const output = {
        kiloSessionId: 'ses_12345678901234567890123456',
        cloudAgentSessionId: 'agent_123',
        replayed: true,
      };
      const mutate = jest
        .fn<
          (
            input: PrepareSessionInput,
            options?: { signal?: AbortSignal; context?: { organizationId: string } }
          ) => Promise<typeof output>
        >()
        .mockResolvedValue(output);
      mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });

      await expect(new CloudAgentNextClient('auth-token').prepareSession(input)).resolves.toEqual(
        output
      );
      expect(mutate).toHaveBeenCalledWith(input, {
        context: { organizationId: kilocodeOrganizationId },
      });
    }
  );
  it.each([
    {},
    { egressMode: 'unrestricted' as const },
    { egressMode: 'allowlist' as const },
    { egressMode: 'allowlist' as const, egressAllowlist: [] },
    { egressMode: 'allowlist' as const, egressAllowlist: ['example.com'] },
    { egressAudit: false },
    { egressMode: 'unrestricted' as const, egressAudit: false },
    { egressMode: 'allowlist' as const, egressAudit: true },
    { egressMode: 'allowlist' as const, egressAllowlist: ['example.com'], egressAudit: true },
  ])('forwards prepare egress policy unchanged: %j', async policy => {
    const input: PrepareSessionInput = {
      githubRepo: 'acme/repo',
      prompt: 'Build',
      mode: 'code',
      model: 'kilo/test-model',
      ...policy,
    };
    const output = {
      kiloSessionId: 'ses_12345678901234567890123456',
      cloudAgentSessionId: 'workspace_test',
    };
    const mutate = jest
      .fn<CloudAgentClientModule.CloudAgentNextClient['prepareSession']>()
      .mockResolvedValue(output);
    mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });
    await new CloudAgentNextClient('auth-token').prepareSession(input);
    expect(mutate).toHaveBeenCalledWith(input);
  });

  it('relays unconfirmed split registration as unavailable without resubmitting prepare', async () => {
    const message = 'Session registration could not be confirmed.';
    const error = new TRPCClientError(message, {
      result: {
        error: { message, code: -32003, data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } },
      },
    });
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });
    const client = new CloudAgentNextClient('auth-token');

    await expect(
      client
        .prepareSession({ prompt: 'Initial prompt', mode: 'code', model: 'test/model' })
        .catch(realCloudAgentClientModule.rethrowCloudAgentError)
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', message });
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('keeps an unconfirmed message send a retryable 503', () => {
    const message = UNCONFIRMED_MESSAGE_SEND_MESSAGE;
    const error = new TRPCClientError(message, {
      result: {
        error: { message, code: -32003, data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } },
      },
    });

    let thrown: unknown;
    try {
      realCloudAgentClientModule.rethrowCloudAgentError(error);
    } catch (caught) {
      thrown = caught;
    }

    expect(thrown).not.toBe(error);
    expect(thrown).toMatchObject({
      name: 'TRPCError',
      code: 'SERVICE_UNAVAILABLE',
      message,
      cause: error,
    });
  });

  it('relays a retryable authorization-unavailable prepare rejection as unavailable', async () => {
    const message = 'Authentication unavailable';
    const error = new TRPCClientError(message, {
      result: {
        error: { message, code: -32003, data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } },
      },
    });
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });
    const client = new CloudAgentNextClient('auth-token');

    await expect(
      client
        .prepareSession({ prompt: 'Initial prompt', mode: 'code', model: 'test/model' })
        .catch(realCloudAgentClientModule.rethrowCloudAgentError)
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', message });
  });

  it('keeps a non-retryable authorization rejection a raw worker error', async () => {
    const message = 'Authentication unavailable';
    const error = new TRPCClientError(message, {
      result: {
        error: {
          message,
          code: -32603,
          data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
        },
      },
    });
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });
    const client = new CloudAgentNextClient('auth-token');

    await expect(
      client
        .prepareSession({ prompt: 'Initial prompt', mode: 'code', model: 'test/model' })
        .catch(realCloudAgentClientModule.rethrowCloudAgentError)
    ).rejects.toBe(error);
  });
});

describe('CloudAgentNextClient sensitive error reporting', () => {
  const error = new Error('Worker unavailable');

  it('captures only safe prepare metadata without prompts, credentials, environment, or callback headers', async () => {
    const input = {
      prompt: 'private customer prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'owner/repository',
      githubToken: 'github-token-secret',
      gitToken: 'git-token-secret',
      envVars: { API_KEY: 'environment-secret' },
      setupCommands: ['export PASSWORD=setup-secret'],
      mcpServers: {
        tools: {
          type: 'local',
          command: ['tool'],
          environment: { MCP_TOKEN: 'mcp-secret' },
        },
      },
      callbackTarget: {
        url: 'https://callback.example.test',
        headers: { Authorization: 'Bearer callback-secret' },
      },
      kilocodeOrganizationId: '9a283301-b75d-4375-a1ba-e319a02e18b7',
      operationKey: '12345678-1234-4234-9234-123456789abc',
      createdOnPlatform: 'cloud-agent-web',
      clientProvenance: 'browser',
    } satisfies PrepareSessionInput;
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });

    await expect(new CloudAgentNextClient('auth-token').prepareSession(input)).rejects.toBe(error);

    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'prepareSession' },
      extra: {
        kilocodeOrganizationId: input.kilocodeOrganizationId,
        cloneFromKiloSessionId: undefined,
        operationKey: input.operationKey,
        createdOnPlatform: input.createdOnPlatform,
        clientProvenance: input.clientProvenance,
        model: input.model,
        mode: input.mode,
      },
    });
    const captured = JSON.stringify(mockCaptureException.mock.calls);
    for (const sensitive of [
      'private customer prompt',
      'github-token-secret',
      'git-token-secret',
      'environment-secret',
      'setup-secret',
      'mcp-secret',
      'callback-secret',
      'auth-token',
    ]) {
      expect(captured).not.toContain(sensitive);
    }
  });

  it('captures only the session identity when prepared-session initiation fails', async () => {
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ initiateFromKilocodeSessionV2: { mutate } });

    await expect(
      new CloudAgentNextClient('auth-token').initiateFromPreparedSession({
        cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
      })
    ).rejects.toBe(error);

    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: {
        source: 'cloud-agent-next-client',
        endpoint: 'initiateFromPreparedSession',
      },
      extra: { cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc' },
    });
  });

  it('captures only message identities and payload type without prompt or Git credentials', async () => {
    const input = {
      cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
      messageId: 'msg_12345678901212345678901234',
      payload: {
        type: 'prompt',
        prompt: 'private follow-up prompt',
        mode: 'code',
        model: 'kilo/test-model',
      },
      githubToken: 'follow-up-github-secret',
      gitToken: 'follow-up-git-secret',
    } satisfies SendMessageInput;
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ sendMessageV2: { mutate } });

    await expect(new CloudAgentNextClient('auth-token').sendMessage(input)).rejects.toBe(error);

    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'sendMessage' },
      extra: {
        cloudAgentSessionId: input.cloudAgentSessionId,
        messageId: input.messageId,
        payloadType: 'prompt',
      },
    });
    const captured = JSON.stringify(mockCaptureException.mock.calls);
    expect(captured).not.toContain('private follow-up prompt');
    expect(captured).not.toContain('follow-up-github-secret');
    expect(captured).not.toContain('follow-up-git-secret');
    expect(captured).not.toContain('auth-token');
  });
});

describe('CloudAgentNextClient prepareSession model validation', () => {
  it.each(['Auto Free', 'model high', 'model@2026', ''])(
    'refuses %j with a clear message before the worker call',
    async model => {
      const input = {
        prompt: 'Initial prompt',
        mode: 'code',
        model,
      } satisfies PrepareSessionInput;
      const mutate = jest.fn();
      mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });
      const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
      let lines: string[] = [];

      try {
        await expect(new CloudAgentNextClient('auth-token').prepareSession(input)).rejects.toEqual(
          expect.objectContaining({
            code: 'BAD_REQUEST',
            httpStatus: 400,
            message: 'That model is not valid. Choose a model from the list.',
          })
        );
      } finally {
        lines = consoleLog.mock.calls.map(([line]) => String(line));
        consoleLog.mockRestore();
      }

      expect(mutate).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      const refusalLine = lines.find(line => line.includes('cloud_agent_prepare_refused'));
      expect(refusalLine).toBeDefined();
      expect(JSON.parse(refusalLine ?? '{}')).toEqual({
        type: 'cloud_agent_prepare_refused',
        endpoint: 'prepareSession',
        reason: 'invalid_model_id',
      });
      if (model.length > 0) {
        expect(refusalLine).not.toContain(model);
      }
    }
  );

  it('forwards every character the worker allows in a model ID', async () => {
    const input = {
      prompt: 'Initial prompt',
      mode: 'code',
      model: '~x-ai/grok-latest:free',
    } satisfies PrepareSessionInput;
    const output = {
      kiloSessionId: 'ses_12345678901234567890123456',
      cloudAgentSessionId: 'workspace_test',
    };
    const mutate = jest
      .fn<CloudAgentClientModule.CloudAgentNextClient['prepareSession']>()
      .mockResolvedValue(output);
    mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });

    await expect(new CloudAgentNextClient('auth-token').prepareSession(input)).resolves.toEqual(
      output
    );
    expect(mutate).toHaveBeenCalledWith(input);
  });
});

describe('CloudAgentNextClient dispatch credential failures', () => {
  const input = {
    cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    messageId: 'msg_12345678901212345678901234',
    payload: {
      type: 'prompt',
      prompt: 'fixture prompt',
      mode: 'code',
      model: 'kilo/test-model',
    },
  } satisfies SendMessageInput;

  function credentialError(kind: 'refused' | 'unavailable'): Error {
    return new TRPCClientError(`Service credential ${kind}: fixture`, {
      cause: new ServiceSenderCredentialError({
        kind,
        reason: kind === 'unavailable' ? 'unavailable' : 'invalid_auth',
      }),
    });
  }

  function rejectSend(error: Error): void {
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ sendMessageV2: { mutate } });
  }

  it('does not report a send whose credential mint is temporarily unavailable', async () => {
    const error = credentialError('unavailable');
    rejectSend(error);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(new CloudAgentNextClient('auth-token').sendMessage(input)).rejects.toMatchObject(
        {
          code: 'SERVICE_UNAVAILABLE',
          cause: error,
        }
      );

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        '[cloud-agent] Send could not mint its service credential',
        {
          event: 'cloud_agent_send_credential_unavailable',
          endpoint: 'sendMessage',
          reason: 'unavailable',
        }
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('answers a temporarily unavailable send credential with a retryable error', async () => {
    const error = credentialError('unavailable');
    rejectSend(error);

    await expect(new CloudAgentNextClient('auth-token').sendMessage(input)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Cloud Agent is temporarily unavailable. Try again.',
      cause: error,
    });
  });

  it('leaves the shared mapper unchanged for other procedures', () => {
    const error = credentialError('unavailable');
    let thrown: unknown;
    try {
      realCloudAgentClientModule.rethrowCloudAgentError(error);
    } catch (caught) {
      thrown = caught;
    }

    expect(thrown).toBe(error);
  });

  const prepareInput = {
    prompt: 'fixture prompt',
    mode: 'code',
    model: 'kilo/test-model',
  } satisfies PrepareSessionInput;

  const initiateInput = {
    cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
  };

  function rejectProcedure(
    procedure: 'prepareSession' | 'initiateFromKilocodeSessionV2',
    error: Error
  ): void {
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ [procedure]: { mutate } });
  }

  async function expectRetryableCredentialAnswer(
    call: () => Promise<unknown>,
    procedure: 'prepareSession' | 'initiateFromKilocodeSessionV2',
    endpoint: 'prepareSession' | 'initiateFromPreparedSession'
  ): Promise<void> {
    const error = credentialError('unavailable');
    rejectProcedure(procedure, error);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(call()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Cloud Agent is temporarily unavailable. Try again.',
        cause: error,
      });

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('[cloud-agent] Could not mint the service credential', {
        event: 'cloud_agent_dispatch_credential_unavailable',
        endpoint,
        reason: 'unavailable',
      });
    } finally {
      warn.mockRestore();
    }
  }

  it('answers an unavailable prepare credential as retryable without reporting it', async () => {
    await expectRetryableCredentialAnswer(
      () => new CloudAgentNextClient('auth-token').prepareSession(prepareInput),
      'prepareSession',
      'prepareSession'
    );
  });

  it('answers an unavailable initiation credential as retryable without reporting it', async () => {
    await expectRetryableCredentialAnswer(
      () => new CloudAgentNextClient('auth-token').initiateFromPreparedSession(initiateInput),
      'initiateFromKilocodeSessionV2',
      'initiateFromPreparedSession'
    );
  });

  it('still captures and rethrows a refused prepare credential', async () => {
    const error = credentialError('refused');
    rejectProcedure('prepareSession', error);

    await expect(new CloudAgentNextClient('auth-token').prepareSession(prepareInput)).rejects.toBe(
      error
    );
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'prepareSession' },
      extra: {
        kilocodeOrganizationId: undefined,
        cloneFromKiloSessionId: undefined,
        operationKey: undefined,
        createdOnPlatform: undefined,
        clientProvenance: undefined,
        model: 'kilo/test-model',
        mode: 'code',
      },
    });
  });

  it('still captures and rethrows a refused initiation credential', async () => {
    const error = credentialError('refused');
    rejectProcedure('initiateFromKilocodeSessionV2', error);

    await expect(
      new CloudAgentNextClient('auth-token').initiateFromPreparedSession(initiateInput)
    ).rejects.toBe(error);
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'initiateFromPreparedSession' },
      extra: { cloudAgentSessionId: initiateInput.cloudAgentSessionId },
    });
  });

  it('still reports and keeps a refused sender configuration', async () => {
    const error = credentialError('refused');
    rejectSend(error);
    await expect(new CloudAgentNextClient('auth-token').sendMessage(input)).rejects.toBe(error);

    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'sendMessage' },
      extra: {
        cloudAgentSessionId: input.cloudAgentSessionId,
        messageId: input.messageId,
        payloadType: 'prompt',
      },
    });
    let thrown: unknown;
    try {
      realCloudAgentClientModule.rethrowCloudAgentError(error);
    } catch (caught) {
      thrown = caught;
    }
    expect(thrown).toBe(error);
  });
});

describe('CloudAgentNextClient prepareSession rejections', () => {
  const input = {
    prompt: 'Initial prompt',
    mode: 'code',
    model: 'kilo/test-model',
  } satisfies PrepareSessionInput;

  function prepareSessionError(code: 'BAD_REQUEST' | 'INTERNAL_SERVER_ERROR', message: string) {
    return new TRPCClientError(message, {
      result: {
        error: {
          code: code === 'BAD_REQUEST' ? -32600 : -32603,
          message,
          data: { code, httpStatus: code === 'BAD_REQUEST' ? 400 : 500 },
        },
      },
    });
  }

  function rejectPrepareSession(error: Error): void {
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ prepareSession: { mutate } });
  }

  it.each(Object.values(NETWORK_SECRET_STORE_REJECTION_MESSAGES))(
    'shows the stored-secret refusal without reporting it: %s',
    async message => {
      const error = prepareSessionError('BAD_REQUEST', message);
      rejectPrepareSession(error);

      await expect(new CloudAgentNextClient('auth-token').prepareSession(input)).rejects.toBe(
        error
      );
      expect(mockCaptureException).not.toHaveBeenCalled();
    }
  );

  it('still reports an unexpected client refusal', async () => {
    const error = prepareSessionError('BAD_REQUEST', 'Session not found');
    rejectPrepareSession(error);

    await expect(new CloudAgentNextClient('auth-token').prepareSession(input)).rejects.toBe(error);
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'prepareSession' },
      extra: {
        kilocodeOrganizationId: undefined,
        cloneFromKiloSessionId: undefined,
        operationKey: undefined,
        createdOnPlatform: undefined,
        clientProvenance: undefined,
        model: input.model,
        mode: input.mode,
      },
    });
  });

  it('still reports a longer message that contains a stored-secret refusal', async () => {
    const error = prepareSessionError(
      'BAD_REQUEST',
      `${NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo} Retry later.`
    );
    rejectPrepareSession(error);

    await expect(new CloudAgentNextClient('auth-token').prepareSession(input)).rejects.toBe(error);
    expect(mockCaptureException).toHaveBeenCalledWith(error, expect.anything());
  });

  it('still reports a server failure that carries the same message', async () => {
    const error = prepareSessionError(
      'INTERNAL_SERVER_ERROR',
      NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo
    );
    rejectPrepareSession(error);

    await expect(new CloudAgentNextClient('auth-token').prepareSession(input)).rejects.toBe(error);
    expect(mockCaptureException).toHaveBeenCalledWith(error, expect.anything());
  });

  it('still reports a transport failure that carries the same message', async () => {
    const error = new Error(NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo);
    rejectPrepareSession(error);

    await expect(new CloudAgentNextClient('auth-token').prepareSession(input)).rejects.toBe(error);
    expect(mockCaptureException).toHaveBeenCalledWith(error, expect.anything());
  });
});

describe('CloudAgentNextClient.deleteSession', () => {
  const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';

  it('preserves typed Worker NOT_FOUND so ownership deletion can remain idempotent', async () => {
    const { TRPCClientError } = jest.requireActual<typeof TrpcClientModule>('@trpc/client');
    const error = new TRPCClientError('Runtime session not found', {
      result: {
        error: {
          code: -32004,
          message: 'Runtime session not found',
          data: { code: 'NOT_FOUND', httpStatus: 404 },
        },
      },
    });
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ deleteSession: { mutate } });

    await expect(new CloudAgentNextClient('auth-token').deleteSession(sessionId)).rejects.toBe(
      error
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('continues returning failed runtime deletion for genuine Worker failures', async () => {
    const error = new Error('Worker unavailable');
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ deleteSession: { mutate } });

    await expect(new CloudAgentNextClient('auth-token').deleteSession(sessionId)).resolves.toEqual({
      success: false,
    });
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'deleteSession' },
      extra: { sessionId },
    });
  });

  it('preserves an explicit unsuccessful Worker deletion response', async () => {
    const mutate = jest.fn(async () => ({ success: false }));
    mockCreateTRPCClient.mockReturnValueOnce({ deleteSession: { mutate } });

    await expect(new CloudAgentNextClient('auth-token').deleteSession(sessionId)).resolves.toEqual({
      success: false,
    });
  });

  it('forwards the Kilo session id a forwarded personal grant must name', async () => {
    const kiloSessionId = 'ses_12345678901234567890123456';
    const mutate =
      jest.fn<
        (input: { sessionId: string; kiloSessionId?: string }) => Promise<{ success: boolean }>
      >();
    mutate.mockResolvedValue({ success: true });
    mockCreateTRPCClient.mockReturnValueOnce({ deleteSession: { mutate } });

    await expect(
      new CloudAgentNextClient('auth-token').deleteSession(sessionId, kiloSessionId)
    ).resolves.toEqual({ success: true });
    expect(mutate).toHaveBeenCalledWith({ sessionId, kiloSessionId });
  });
});

describe('CloudAgentNextClient.deleteSession visible failures', () => {
  const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';

  function failure(data: { code?: string; httpStatus?: number }, message = 'delete refused') {
    const { TRPCClientError } = jest.requireActual<typeof TrpcClientModule>('@trpc/client');
    const error = new TRPCClientError(message, {
      result: { error: { code: -32000, message, data } },
    });
    mockCreateTRPCClient.mockReturnValueOnce({
      deleteSession: {
        mutate: jest.fn(async () => {
          throw error;
        }),
      },
    });
    return error;
  }

  it.each([
    'NOT_FOUND',
    'CONFLICT',
    'FORBIDDEN',
    'UNAUTHORIZED',
    'PRECONDITION_FAILED',
    'BAD_REQUEST',
    'SERVICE_UNAVAILABLE',
  ])('rethrows the worker %s code so the caller can report it', async code => {
    const error = failure({ code });
    await expect(new CloudAgentNextClient('auth-token').deleteSession(sessionId)).rejects.toBe(
      error
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('rethrows a bare 404 status with no code', async () => {
    const error = failure({ httpStatus: 404 });
    await expect(new CloudAgentNextClient('auth-token').deleteSession(sessionId)).rejects.toBe(
      error
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it.each(['PAYMENT_REQUIRED', 'TOO_MANY_REQUESTS'])(
    'swallows the worker %s code into an unsuccessful result',
    async code => {
      failure({ code });
      await expect(
        new CloudAgentNextClient('auth-token').deleteSession(sessionId)
      ).resolves.toEqual({ success: false });
      expect(mockCaptureException).toHaveBeenCalled();
    }
  );

  it('swallows a non-404 status with no code', async () => {
    failure({ httpStatus: 500 });
    await expect(new CloudAgentNextClient('auth-token').deleteSession(sessionId)).resolves.toEqual({
      success: false,
    });
    expect(mockCaptureException).toHaveBeenCalled();
  });
});

describe('CloudAgentNextClient.deleteWorktree', () => {
  const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
  const deletedSessionIds = ['ses_12345678901234567890123456', 'ses_abcdefghijklmnopqrstuvwxyz'];

  it.each([undefined, '9a283301-b75d-4375-a1ba-e319a02e18b7'])(
    'forwards the exact scope and authenticates the Worker request: %p',
    async kilocodeOrganizationId => {
      const input: DeleteWorktreeInput = {
        worktreeId,
        ...(kilocodeOrganizationId ? { kilocodeOrganizationId } : {}),
      };
      const mutate = jest
        .fn<(request: DeleteWorktreeInput) => Promise<DeleteWorktreeOutput>>()
        .mockResolvedValue({ success: true, deletedSessionIds, cleanup: 'complete' });
      mockCreateTRPCClient.mockReturnValueOnce({ deleteWorktree: { mutate } });
      const client = new CloudAgentNextClient('auth-token');

      await expect(client.deleteWorktree(input)).resolves.toEqual({
        success: true,
        deletedSessionIds,
        cleanup: 'complete',
      });
      expect(mutate).toHaveBeenCalledWith(input);
      expect(
        await mockHttpLink.mock.calls[0]?.[0].headers({ op: { path: 'deleteWorktree' } })
      ).toEqual({
        Authorization: 'Bearer auth-token',
        'x-internal-api-key': 'test-secret',
      });
    }
  );

  it('forwards onlyIfSoleSessionId to the Worker', async () => {
    const input: DeleteWorktreeInput = {
      worktreeId,
      onlyIfSoleSessionId: 'ses_12345678901234567890123456',
    };
    const mutate = jest
      .fn<(request: DeleteWorktreeInput) => Promise<DeleteWorktreeOutput>>()
      .mockResolvedValue({ success: true, deletedSessionIds, cleanup: 'complete' });
    mockCreateTRPCClient.mockReturnValueOnce({ deleteWorktree: { mutate } });

    await expect(new CloudAgentNextClient('auth-token').deleteWorktree(input)).resolves.toEqual({
      success: true,
      deletedSessionIds,
      cleanup: 'complete',
    });
    expect(mutate).toHaveBeenCalledWith(input);
  });

  it('preserves pending cleanup from the Worker', async () => {
    const mutate = jest
      .fn<(request: DeleteWorktreeInput) => Promise<DeleteWorktreeOutput>>()
      .mockResolvedValue({ success: true, deletedSessionIds, cleanup: 'pending' });
    mockCreateTRPCClient.mockReturnValueOnce({ deleteWorktree: { mutate } });

    await expect(
      new CloudAgentNextClient('auth-token').deleteWorktree({ worktreeId })
    ).resolves.toEqual({
      success: true,
      deletedSessionIds,
      cleanup: 'pending',
    });
  });

  it.each([
    ['CONFLICT', 409],
    ['SERVICE_UNAVAILABLE', 503],
    ['NOT_FOUND', 404],
    ['FORBIDDEN', 403],
  ])('preserves the original typed Worker %s error', async (code, httpStatus) => {
    const { TRPCClientError } = jest.requireActual<typeof TrpcClientModule>('@trpc/client');
    const error = new TRPCClientError('worktree_deletion_pending', {
      result: {
        error: {
          code: -32000,
          message: 'worktree_deletion_pending',
          data: { code, httpStatus },
        },
      },
    });
    const mutate = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ deleteWorktree: { mutate } });

    await expect(
      new CloudAgentNextClient('auth-token').deleteWorktree({ worktreeId })
    ).rejects.toBe(error);
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'deleteWorktree' },
      extra: { worktreeId },
    });
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain('auth-token');
  });

  it('propagates transport failures rather than returning a false success', async () => {
    const error = new Error('Worker unavailable');
    mockCreateTRPCClient.mockReturnValueOnce({
      deleteWorktree: {
        mutate: jest.fn(async () => {
          throw error;
        }),
      },
    });
    await expect(
      new CloudAgentNextClient('auth-token').deleteWorktree({ worktreeId })
    ).rejects.toBe(error);
  });

  it.each([
    { success: false, deletedSessionIds: [] },
    { success: true },
    { success: true, deletedSessionIds: [42] },
    { success: true, deletedSessionIds: [], cleanup: 'partial' },
  ])('rejects an unconfirmed or malformed cleanup result: %p', async output => {
    mockCreateTRPCClient.mockReturnValueOnce({
      deleteWorktree: { mutate: jest.fn(async () => output) },
    });
    await expect(
      new CloudAgentNextClient('auth-token').deleteWorktree({ worktreeId })
    ).rejects.toThrow();
  });

  it('returns only the public cleanup result and preserves empty idempotent responses', async () => {
    mockCreateTRPCClient.mockReturnValueOnce({
      deleteWorktree: {
        mutate: jest.fn(async () => ({
          success: true,
          deletedSessionIds: [],
          runtimeLocations: [{ workspacePath: '/private/worktree' }],
        })),
      },
    });
    await expect(
      new CloudAgentNextClient('auth-token').deleteWorktree({ worktreeId })
    ).resolves.toEqual({
      success: true,
      deletedSessionIds: [],
      cleanup: 'complete',
    });
  });
});

describe('CloudAgentNextClient.deleteHostedWorkspaceSession', () => {
  const workspaceId = 'worktree_12345678-1234-4234-9234-123456789abc';
  const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const operationKey = '12345678-1234-4234-9234-123456789abc';

  it('forwards the operation key and preserves pending cleanup', async () => {
    const input = { workspaceId, sessionId, operationKey };
    const output = { success: true as const, ...input, cleanup: 'pending' as const };
    const mutate = jest
      .fn<(request: typeof input) => Promise<typeof output>>()
      .mockResolvedValue(output);
    mockCreateTRPCClient.mockReturnValueOnce({ deleteHostedWorkspaceSession: { mutate } });

    await expect(
      new CloudAgentNextClient('auth-token').deleteHostedWorkspaceSession(input)
    ).resolves.toEqual(output);
    expect(mutate).toHaveBeenCalledWith(input);
  });
});

describe('CloudAgentNextClient.createWorktreeChat', () => {
  it('forwards the exact authenticated Worker operation and preserves replay identity', async () => {
    const uuid = '12345678-1234-4234-9234-123456789abc';
    const input = {
      sourceKiloSessionId: 'ses_12345678901234567890123456',
      sourceCloudAgentSessionId: `workspace_${uuid}`,
      operationKey: uuid,
      kilocodeOrganizationId: '9a283301-b75d-4375-a1ba-e319a02e18b7',
      clientProvenance: 'browser',
    } satisfies CreateWorktreeChatInput;
    const output = {
      kiloSessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
      cloudAgentSessionId: `workspace_${uuid}`,
      worktreeId: `worktree_${uuid}`,
      replayed: true,
    } satisfies CreateWorktreeChatOutput;
    const mutate = jest
      .fn<(request: CreateWorktreeChatInput) => Promise<CreateWorktreeChatOutput>>()
      .mockResolvedValue(output);
    mockCreateTRPCClient.mockReturnValueOnce({ createWorktreeChat: { mutate } });

    await expect(new CloudAgentNextClient('token').createWorktreeChat(input)).resolves.toEqual(
      output
    );
    expect(mutate).toHaveBeenCalledWith(input);
  });
});

describe('CloudAgentNextClient.getSandboxStatus', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const snapshot = {
    status: 'active',
    provider: 'Cloudflare',
    observedAt: 1_800_000_000_000,
    detailCode: 'sandbox_ready',
    inactivityTimeoutMs: 300_000,
    estimatedSleepAt: 1_800_000_060_000,
  } satisfies SandboxStatusSnapshot;
  const query = jest.fn<(input: { cloudAgentSessionId: string }) => Promise<unknown>>();
  const { CloudAgentNextClient } =
    jest.requireActual<typeof CloudAgentClientModule>('./cloud-agent-client');
  let client: InstanceType<typeof CloudAgentNextClient>;

  beforeEach(() => {
    jest.clearAllMocks();
    query.mockReset().mockResolvedValue(snapshot);
    jest.mocked(createTRPCClient).mockReturnValue({ getSandboxStatus: { query } } as never);
    client = new CloudAgentNextClient('test-token');
  });

  it('uses the existing transport and returns only the validated public snapshot', async () => {
    query.mockResolvedValue({
      ...snapshot,
      sandboxId: 'private-sandbox',
      providerInstanceId: 'private-instance',
      ownerId: 'private-owner',
      headers: { authorization: 'private-token' },
      error: 'private-diagnostics',
    });
    const response = await client.getSandboxStatus(cloudAgentSessionId);
    expect(query).toHaveBeenCalledWith({ cloudAgentSessionId });
    expect(response).toEqual(snapshot);
    expect(JSON.stringify(response)).not.toContain('private');
  });

  it.each([
    null,
    {},
    { ...snapshot, status: 'private-status' },
    { ...snapshot, provider: 'private-provider' },
    { ...snapshot, detailCode: 'private-details' },
    { ...snapshot, observedAt: Infinity },
    { ...snapshot, inactivityTimeoutMs: 0 },
    { ...snapshot, estimatedSleepAt: snapshot.observedAt },
  ])('bounds malformed Worker data without reporting raw diagnostics: %j', async response => {
    query.mockResolvedValue(response);
    const result = await client.getSandboxStatus(cloudAgentSessionId);
    expect(result).toEqual({
      status: 'unknown',
      provider: 'Unknown',
      observedAt: expect.any(Number),
      detailCode: 'status_unavailable',
      inactivityTimeoutMs: null,
      estimatedSleepAt: null,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    new Error('private-network-diagnostics'),
    new SyntaxError('private-upstream-html is not valid JSON'),
    new TRPCClientError('private-infrastructure-error'),
  ])('makes transport failures observation-unavailable without logging the cause', async error => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      query.mockRejectedValue(error);
      const result = await client.getSandboxStatus(cloudAgentSessionId);
      expect(result).toMatchObject({ status: 'unknown', detailCode: 'status_unavailable' });
      expect(JSON.stringify(result)).not.toContain('private');
      expect(captureException).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    { data: { code: 'UNAUTHORIZED', httpStatus: 401 }, expectedCode: 'UNAUTHORIZED' },
    { data: { code: 'FORBIDDEN', httpStatus: 403 }, expectedCode: 'FORBIDDEN' },
    { data: { code: 'NOT_FOUND', httpStatus: 404 }, expectedCode: 'FORBIDDEN' },
    { data: { httpStatus: 401 }, expectedCode: 'UNAUTHORIZED' },
    { data: { httpStatus: 403 }, expectedCode: 'FORBIDDEN' },
    { data: { httpStatus: 404 }, expectedCode: 'FORBIDDEN' },
  ])('preserves a sanitized denial for $data', async ({ data, expectedCode }) => {
    query.mockRejectedValue(
      Object.assign(new TRPCClientError('private-access-diagnostics'), { data })
    );
    await expect(client.getSandboxStatus(cloudAgentSessionId)).rejects.toMatchObject({
      code: expectedCode,
      message:
        expectedCode === 'UNAUTHORIZED'
          ? 'Authentication required'
          : 'Session not found or access denied',
      cause: undefined,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it('does not turn unavailable Worker authorization storage into a successful snapshot', async () => {
    query.mockRejectedValue(
      Object.assign(new TRPCClientError('private-authorization-storage-diagnostics'), {
        data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
      })
    );
    await expect(client.getSandboxStatus(cloudAgentSessionId)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Sandbox status is temporarily unavailable',
      cause: undefined,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it('also preserves denials supplied on the tRPC error shape', async () => {
    query.mockRejectedValue(
      Object.assign(new TRPCClientError('private-access-diagnostics'), {
        shape: { data: { code: 'FORBIDDEN', httpStatus: 403 } },
      })
    );
    await expect(client.getSandboxStatus(cloudAgentSessionId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Session not found or access denied',
      cause: undefined,
    });
  });
});

describe('CloudAgentNextClient.getPendingInteractions', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const query = jest.fn<(input: { cloudAgentSessionId: string }) => Promise<unknown>>();
  const { CloudAgentNextClient } =
    jest.requireActual<typeof CloudAgentClientModule>('./cloud-agent-client');
  let client: InstanceType<typeof CloudAgentNextClient>;

  beforeEach(() => {
    jest.clearAllMocks();
    query.mockReset();
    jest.mocked(createTRPCClient).mockReturnValue({ getPendingInteractions: { query } } as never);
    client = new CloudAgentNextClient('test-token');
  });

  it('calls the Worker procedure and unwraps the pending interactions it returns', async () => {
    const pending = {
      questions: [{ id: 'q_1', sessionID: 'ses_root' }],
      permissions: [{ id: 'perm_1', sessionID: 'ses_root' }],
    };
    query.mockResolvedValue(pending);

    await expect(client.getPendingInteractions(cloudAgentSessionId)).resolves.toEqual(pending);
    expect(query).toHaveBeenCalledWith({ cloudAgentSessionId });
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe('CloudAgentNextClient endpoint capture', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const sleeping = 'The sandbox is sleeping. Send a message to resume.';

  function trpcError(code: 'PRECONDITION_FAILED' | 'INTERNAL_SERVER_ERROR', message: string) {
    const precondition = code === 'PRECONDITION_FAILED';
    return new TRPCClientError(message, {
      result: {
        error: {
          code: precondition ? -32012 : -32603,
          message,
          data: { code, httpStatus: precondition ? 412 : 500 },
        },
      },
    });
  }

  it.each(['createTerminal', 'resizeTerminal', 'closeTerminal'] as const)(
    'propagates the sleeping precondition from %s without reporting it',
    async endpoint => {
      const error = trpcError('PRECONDITION_FAILED', sleeping);
      const mutate = jest.fn<() => Promise<never>>().mockRejectedValueOnce(error);
      mockCreateTRPCClient.mockReturnValueOnce({ [endpoint]: { mutate } });
      const input = { cloudAgentSessionId, ptyId: 'pty_test', cols: 80, rows: 24 };

      await expect(new CloudAgentNextClient('auth-token')[endpoint](input)).rejects.toBe(error);
      expect(captureException).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['PRECONDITION_FAILED', 'Terminal unavailable until the workspace is prepared'],
    ['INTERNAL_SERVER_ERROR', sleeping],
  ] as const)('reports terminal creation failures with %s and %s', async (code, message) => {
    const error = trpcError(code, message);
    const mutate = jest.fn<() => Promise<never>>().mockRejectedValueOnce(error);
    mockCreateTRPCClient.mockReturnValueOnce({ createTerminal: { mutate } });

    await expect(
      new CloudAgentNextClient('auth-token').createTerminal({ cloudAgentSessionId })
    ).rejects.toBe(error);
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'createTerminal' },
      extra: { cloudAgentSessionId },
    });
  });

  it('reports the same response from a non-terminal endpoint', async () => {
    const error = trpcError('PRECONDITION_FAILED', sleeping);
    const query = jest.fn<() => Promise<never>>().mockRejectedValueOnce(error);
    mockCreateTRPCClient.mockReturnValueOnce({ health: { query } });

    await expect(new CloudAgentNextClient('auth-token').health()).rejects.toBe(error);
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'health' },
    });
  });

  it('reports a failing endpoint without an extra payload when it has none', async () => {
    const error = new Error('Worker unavailable');
    const query = jest.fn(async () => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ health: { query } });

    await expect(new CloudAgentNextClient('auth-token').health()).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledTimes(1);
    const [capturedError, context] = captureException.mock.calls[0] ?? [];
    expect(capturedError).toBe(error);
    // A present `extra: undefined` passes toHaveBeenCalledWith, so compare the keys.
    expect(Object.keys(context ?? {})).toEqual(['tags']);
    expect(context).toEqual({
      tags: { source: 'cloud-agent-next-client', endpoint: 'health' },
    });
  });

  it('passes the endpoint extra payload through unchanged', async () => {
    const error = new Error('Worker unavailable');
    const createTerminal = jest.fn(async (_input: { cloudAgentSessionId: string }) => {
      throw error;
    });
    mockCreateTRPCClient.mockReturnValueOnce({ createTerminal: { mutate: createTerminal } });
    await expect(
      new CloudAgentNextClient('auth-token').createTerminal({ cloudAgentSessionId })
    ).rejects.toBe(error);
    expect(createTerminal).toHaveBeenCalledWith({ cloudAgentSessionId });
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'createTerminal' },
      extra: { cloudAgentSessionId },
    });
  });
});

describe('CloudAgentNextClient.getSessionIfPresent', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const query = jest.fn<(input: object, options?: object) => Promise<unknown>>();

  function workerError(code: 'NOT_FOUND' | 'FORBIDDEN' | 'INTERNAL_SERVER_ERROR', message: string) {
    const httpStatus = code === 'NOT_FOUND' ? 404 : code === 'FORBIDDEN' ? 403 : 500;
    return new TRPCClientError(message, {
      result: {
        error: {
          code: code === 'NOT_FOUND' ? -32004 : code === 'FORBIDDEN' ? -32003 : -32603,
          message,
          data: { code, httpStatus },
        },
      },
    });
  }

  beforeEach(() => {
    query.mockReset();
    mockCreateTRPCClient.mockReturnValueOnce({ getSession: { query } });
  });

  it("treats the Worker's missing-session answer as an absent session without reporting it", async () => {
    query.mockRejectedValueOnce(workerError('NOT_FOUND', 'Session not found'));

    await expect(
      new CloudAgentNextClient('auth-token').getSessionIfPresent(cloudAgentSessionId)
    ).resolves.toBeNull();

    expect(query).toHaveBeenCalledWith({ cloudAgentSessionId }, undefined);
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ['NOT_FOUND', 'Session access denied'],
    ['FORBIDDEN', 'Session not found'],
    ['INTERNAL_SERVER_ERROR', 'Session not found'],
  ] as const)('reports %s (%s) instead of an absent session', async (code, message) => {
    const error = workerError(code, message);
    query.mockRejectedValueOnce(error);

    await expect(
      new CloudAgentNextClient('auth-token').getSessionIfPresent(cloudAgentSessionId)
    ).rejects.toBe(error);

    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { source: 'cloud-agent-next-client', endpoint: 'getSession' },
      extra: { cloudAgentSessionId },
    });
  });
});

describe('CloudAgentNextClient transport', () => {
  it('retries a connect failure once through the client call path', async () => {
    const link: { fetch: typeof fetch | undefined } = { fetch: undefined };
    const query = jest.fn(
      async (_input: unknown, options?: { signal?: AbortSignal }): Promise<null> => {
        if (link.fetch === undefined) throw new Error('httpLink fetch was not captured');
        await link.fetch(
          'http://cloud-agent-next/trpc/getWakeup?input=%7B%22sessionId%22%3A%22session-1%22%7D',
          { method: 'GET', signal: options?.signal }
        );
        return null;
      }
    );
    mockCreateTRPCClient.mockReturnValueOnce({ getWakeup: { query } });

    const client = new CloudAgentNextClient('auth-token');
    link.fetch = mockHttpLink.mock.calls[0]?.[0]?.fetch;

    const response = new Response('{"wakeup":null}', { status: 200 });
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockRejectedValueOnce(
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('Connect Timeout Error'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        })
      )
      .mockResolvedValueOnce(response);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await expect(
        client.getWakeup('session-1', { replayDeadlineAt: Date.now() + 15_000 })
      ).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const dispatch = log.mock.calls
        .map(call => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .find(line => line?.type === 'worker_connect_retry' && line.event === 'dispatch');
      expect(dispatch).toMatchObject({
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        attempt: 2,
      });
    } finally {
      globalThis.fetch = originalFetch;
      log.mockRestore();
    }
  });
});
