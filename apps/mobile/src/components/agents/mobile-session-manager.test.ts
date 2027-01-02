/* eslint-disable require-await, @typescript-eslint/require-await -- injectable query/sleep fakes settle without await */
/* eslint-disable max-lines -- the manager suite pins retry cadence and attachment mints in one file. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { RequestDeadlineError } from '@kilocode/event-service';

import { type AgentAttachmentSubmissionPayload } from '@/lib/agent-attachments/agent-attachment-types';
import { SPAWNED_NOT_FOUND_MAX_ATTEMPTS } from '@/lib/spawned-not-found-retry';
import {
  type CloudAgentSessionId,
  type KiloSessionId,
  type SessionInfo,
  type SessionManager,
  type SessionManagerConfig,
  type SessionSnapshotPageOutcome,
} from '@kilocode/cloud-agent-sdk';
import { type InitialCatalogSession } from '@/components/agents/mobile-session-manager';

// Keep this suite on the pure vitest project: mock every RN / Expo / SDK
// side-effect import that `mobile-session-manager.ts` pulls transitively
// before loading the module under test.
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(),
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
// Capture the config passed to createSessionManager so the getTicket closure
// can be asserted directly, mirroring the extension suite.
const { configHolder, mockCreateSessionManager } = vi.hoisted(() => {
  const holder: { current: SessionManagerConfig | null } = { current: null };
  const createSessionManagerMock = vi.fn((config: SessionManagerConfig): SessionManager => {
    holder.current = config;
    return { atoms: {}, destroy: () => undefined } as unknown as SessionManager;
  });
  return { configHolder: holder, mockCreateSessionManager: createSessionManagerMock };
});
vi.mock('@kilocode/cloud-agent-sdk', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createSessionManager: mockCreateSessionManager,
}));
// The stream-ticket read mints its authorization from the grant, which a Node test has none of.
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiAccessToken: async () => 'test-token' }));
vi.mock('@/components/agents/mobile-session-page-adapter', () => ({
  fetchMobileSessionSnapshotPage: vi.fn(),
  readMobileSessionSnapshotPage: vi.fn(),
}));
// The resolved-delivery-failure memory owns the encrypted KV (SQLCipher)
// chain; this suite is pure and only needs the call seam.
vi.mock('@/lib/persist/resolved-delivery-failures', () => ({
  readResolvedDeliveryFailures: vi.fn(async () => []),
  persistResolvedDeliveryFailure: vi.fn(async () => undefined),
}));
vi.mock('@/lib/persist/pending-send-confirmations', () => ({
  readPendingSendConfirmations: vi.fn(async () => []),
  persistPendingSendConfirmation: vi.fn(async () => undefined),
  clearPendingSendConfirmation: vi.fn(async () => undefined),
}));
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.test',
  CLOUD_AGENT_WS_URL: 'wss://ws.test',
  WEB_BASE_URL: 'https://web.test',
}));
vi.mock('@/lib/user-web-connection-lifecycle', () => ({
  createNativeUserWebConnectionLifecycleHooks: vi.fn(() => ({})),
}));
vi.mock('@/components/agents/tool-card-image-cache', () => ({
  cacheToolAttachment: vi.fn(),
}));
vi.mock('@/components/agents/file-part-cache', () => ({
  cacheFilePart: vi.fn(),
}));
// The shared answer path is a sibling module whose pure suite covers its body;
// this suite only pins the manager's wiring to it. Mocking it keeps this suite
// free of the transient native imports `approve-ask` pulls (secure store,
// widgets) and of the sibling record store.
vi.mock('@/lib/glanceable/approve-ask', () => ({ answerSessionPermission: vi.fn() }));

const mutate = vi.fn();
const prepareSessionMutate = vi.fn();
const sendMessageMutate = vi.fn();
const cancelQueuedMessageMutate = vi.fn();
const getSessionQuery = vi.fn();
const getWithRuntimeStateQuery = vi.fn();
const getSessionMessagesPageQuery = vi.fn();
const getCloudSessionQuery = vi.fn();
const getCloudSessionMessagesPageQuery = vi.fn();
const getOrganizationCloudSessionQuery = vi.fn();
const getOrganizationCloudSessionMessagesPageQuery = vi.fn();
const activeSessionsListQuery = vi.fn();
const questionMutate = vi.fn();
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    activeSessions: {
      list: { query: activeSessionsListQuery },
    },
    cliSessionsV2: {
      get: { query: getSessionQuery },
      getWithRuntimeState: { query: getWithRuntimeStateQuery },
      getSessionMessagesPage: { query: getSessionMessagesPageQuery },
    },
    cloudAgentNext: {
      getSession: { query: getCloudSessionQuery },
      getSessionMessagesPage: { query: getCloudSessionMessagesPageQuery },
      getAttachmentDownloadUrl: { mutate },
      prepareSession: { mutate: prepareSessionMutate },
      sendMessage: { mutate: sendMessageMutate },
      cancelQueuedMessage: { mutate: cancelQueuedMessageMutate },
      answerQuestion: { mutate: questionMutate },
      rejectQuestion: { mutate: questionMutate },
    },
    organizations: {
      cloudAgentNext: {
        getSession: { query: getOrganizationCloudSessionQuery },
        getSessionMessagesPage: { query: getOrganizationCloudSessionMessagesPageQuery },
        prepareSession: { mutate: prepareSessionMutate },
        sendMessage: { mutate: sendMessageMutate },
        cancelQueuedMessage: { mutate: cancelQueuedMessageMutate },
      },
    },
  },
}));

const { buildRemoteAttachmentParts } =
  await import('@/components/agents/mobile-session-manager-helpers');
const { answerSessionPermission: mockedAnswerSessionPermission } =
  await import('@/lib/glanceable/approve-ask');
const answerSessionPermissionMock = vi.mocked(mockedAnswerSessionPermission);
const { toast: sonnerToast } = await import('sonner-native');
const { fetchMobileSessionSnapshotPage, readMobileSessionSnapshotPage } =
  await import('@/components/agents/mobile-session-page-adapter');
const { cacheToolAttachment: mockedCacheToolAttachment } =
  await import('@/components/agents/tool-card-image-cache');
const cacheToolAttachmentMock = vi.mocked(mockedCacheToolAttachment);
const {
  createMobileAgentSessionManager,
  fetchSessionWithNotFoundRetry,
  isCancelQueuedUpgradeRequired,
  isCloudPrepareRetryableError,
  isStalledTransportError,
  readFetchSessionErrorCode,
  StreamTicketResponseSchema,
} = await import('@/components/agents/mobile-session-manager');

const SESSION_ID = 'ses_test_session_id_0000000001' as KiloSessionId;
// Organization ids are UUIDs: the org procedures validate them, so a fixture
// with any other shape reads as "no organization scope".
const ORGANIZATION_ID = '5b0f5a0e-8a1f-4a54-9d0d-2a1c1b3d4e5f';
const OTHER_ORGANIZATION_ID = '0c8b1e45-6d2a-4f83-9a71-7c5e2d4b1a09';

function notFoundError(): Error {
  const error = new Error('Session not found') as Error & { data: { code: string } };
  error.data = { code: 'NOT_FOUND' };
  return error;
}

function withCode(code: string, message: string): Error {
  return Object.assign(new Error(message), { data: { code } });
}

function routeSeed(row: ReturnType<typeof catalogRow>): InitialCatalogSession {
  // The fixture carries the fields the manager reads; the full router row has
  // columns the cold open never touches.
  const seed = {
    sessionId: SESSION_ID,
    row,
    updatedAt: Date.now(),
  };
  return seed as unknown as InitialCatalogSession;
}

function catalogRow(overrides: Record<string, unknown> = {}) {
  return {
    session_id: SESSION_ID,
    title: 'Catalog title',
    cloud_agent_session_id: 'agent_1',
    cloud_agent_worktree_id: null,
    profile_id: 'profile_1',
    organization_id: ORGANIZATION_ID,
    git_url: 'https://github.com/example/repo.git',
    git_branch: 'main',
    created_on_platform: 'mobile',
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
    version: 1,
    total_cost_microdollars: 42,
    latest_run_status: null,
    latest_run_failure_kind: null,
    latest_run_terminal_at: null,
    pr_url: null,
    pr_number: null,
    pr_link_verified_at: null,
    ...overrides,
  };
}

function runtimeRow(overrides: Record<string, unknown> = {}) {
  return {
    ...catalogRow(),
    title: 'Runtime title',
    git_branch: 'feature',
    total_cost_microdollars: 99,
    runtimeState: null,
    associatedPr: null,
    ...overrides,
  };
}

function withFakeFetch(response: Response) {
  const originalFetch = globalThis.fetch;
  const mock = vi.fn(async () => response);
  globalThis.fetch = mock as never;
  return {
    mock,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

describe('buildRemoteAttachmentParts', () => {
  beforeEach(() => {
    mutate.mockReset();
  });

  it('mints each download URL from the upload path and remoteName', async () => {
    mutate.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed',
      key: 'user-id/cloud-agent/msg-uuid/file',
      expiresAt: new Date().toISOString(),
    });

    const submission: AgentAttachmentSubmissionPayload = {
      messageUuid: 'msg-uuid',
      wire: {
        path: 'upload-path',
        files: ['msg-uuid.zip', 'msg-uuid.txt', 'msg-uuid.png'],
      },
      files: [
        { remoteName: 'msg-uuid.zip', originalName: 'archive.zip', size: 100 },
        { remoteName: 'msg-uuid.txt', originalName: 'notes.txt', size: 50 },
        { remoteName: 'msg-uuid.png', originalName: 'image.png', size: 200 },
      ],
    };

    const parts = await buildRemoteAttachmentParts(submission);

    expect(mutate).toHaveBeenCalledTimes(3);
    expect(mutate).toHaveBeenCalledWith({ messageUuid: 'upload-path', filename: 'msg-uuid.zip' });
    expect(mutate).toHaveBeenCalledWith({ messageUuid: 'upload-path', filename: 'msg-uuid.txt' });
    expect(mutate).toHaveBeenCalledWith({ messageUuid: 'upload-path', filename: 'msg-uuid.png' });

    expect(parts).toEqual([
      {
        type: 'file',
        mime: 'application/octet-stream',
        filename: 'archive.zip',
        url: 'https://r2.example.com/signed',
      },
      {
        type: 'file',
        mime: 'text/plain',
        filename: 'notes.txt',
        url: 'https://r2.example.com/signed',
      },
      {
        type: 'file',
        mime: 'image/png',
        filename: 'image.png',
        url: 'https://r2.example.com/signed',
      },
    ]);
  });

  it('sanitizes an unsafe original name before it reaches the wire payload', async () => {
    mutate.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed',
      key: 'user-id/cloud-agent/msg-uuid/file',
      expiresAt: new Date().toISOString(),
    });

    const submission: AgentAttachmentSubmissionPayload = {
      messageUuid: 'msg-uuid',
      wire: {
        path: 'upload-path',
        files: ['msg-uuid.bin'],
      },
      files: [{ remoteName: 'msg-uuid.bin', originalName: '../../etc/passwd', size: 100 }],
    };

    const parts = await buildRemoteAttachmentParts(submission);
    expect(parts).toHaveLength(1);
    // Basename extraction strips the directory prefix; the isolated
    // basename has no separators and is safe.
    expect(parts[0]?.filename).toBe('passwd');
    // URL and MIME still derived from remoteName
    expect(parts[0]?.url).toBe('https://r2.example.com/signed');
    expect(parts[0]?.mime).toBe('application/octet-stream');
  });

  it('maps bare traversal dot tokens to the wire-safe fallback', async () => {
    mutate.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed',
      key: 'user-id/cloud-agent/msg-uuid/file',
      expiresAt: new Date().toISOString(),
    });

    const submission: AgentAttachmentSubmissionPayload = {
      messageUuid: 'msg-uuid',
      wire: {
        path: 'upload-path',
        files: ['msg-uuid.bin', 'msg-uuid.bin', 'msg-uuid.bin'],
      },
      files: [
        { remoteName: 'msg-uuid.bin', originalName: '.', size: 100 },
        { remoteName: 'msg-uuid.bin', originalName: '..', size: 100 },
        { remoteName: 'msg-uuid.bin', originalName: 'a/..', size: 100 },
      ],
    };

    const parts = await buildRemoteAttachmentParts(submission);
    expect(parts).toHaveLength(3);
    expect(parts[0]?.filename).toBe('file.bin');
    expect(parts[1]?.filename).toBe('file.bin');
    expect(parts[2]?.filename).toBe('file.bin');
  });
});

describe('readFetchSessionErrorCode', () => {
  it('reads data.code', () => {
    expect(readFetchSessionErrorCode({ data: { code: 'NOT_FOUND' } })).toBe('NOT_FOUND');
  });

  it('reads shape.data.code', () => {
    expect(readFetchSessionErrorCode({ shape: { data: { code: 'FORBIDDEN' } } })).toBe('FORBIDDEN');
  });

  it('reads top-level code', () => {
    expect(readFetchSessionErrorCode({ code: 'TIMEOUT' })).toBe('TIMEOUT');
  });

  it('returns undefined for non-objects', () => {
    expect(readFetchSessionErrorCode(null)).toBeUndefined();
    expect(readFetchSessionErrorCode('nope')).toBeUndefined();
  });
});

describe('isStalledTransportError', () => {
  it('recognizes a bare deadline error', () => {
    expect(isStalledTransportError(new RequestDeadlineError(15_000))).toBe(true);
  });

  it('unwraps the TRPCClientError tRPC layers over the deadline error', () => {
    const deadline = new RequestDeadlineError(15_000);
    const wrapped = Object.assign(new Error(deadline.message), { cause: deadline });
    expect(isStalledTransportError(wrapped)).toBe(true);
  });

  it('walks a nested cause chain', () => {
    const deadline = new RequestDeadlineError(15_000);
    const outer = Object.assign(new Error('outer'), {
      cause: Object.assign(new Error('inner'), { cause: deadline }),
    });
    expect(isStalledTransportError(outer)).toBe(true);
  });

  it('is false for server-answered failures and plain network errors', () => {
    expect(isStalledTransportError(withCode('INTERNAL_SERVER_ERROR', 'boom'))).toBe(false);
    expect(isStalledTransportError(new Error('Network request failed'))).toBe(false);
    expect(isStalledTransportError(null)).toBe(false);
  });

  it('bounds the cause walk against cyclic chains', () => {
    const a = new Error('a');
    const b = new Error('b');
    Object.assign(a, { cause: b });
    Object.assign(b, { cause: a });
    expect(isStalledTransportError(a)).toBe(false);
  });
});

describe('isCloudPrepareRetryableError', () => {
  it('keeps the key for creation_in_progress (CONFLICT)', () => {
    expect(isCloudPrepareRetryableError(withCode('CONFLICT', 'creation_in_progress'))).toBe(true);
  });

  it('keeps the key for a network error with no tRPC code', () => {
    expect(isCloudPrepareRetryableError(new Error('Network request failed'))).toBe(true);
  });

  it('keeps the key for transient 5xx-class and rate-limit codes', () => {
    for (const code of [
      'INTERNAL_SERVER_ERROR',
      'BAD_GATEWAY',
      'SERVICE_UNAVAILABLE',
      'GATEWAY_TIMEOUT',
      'TIMEOUT',
      'TOO_MANY_REQUESTS',
    ]) {
      expect(isCloudPrepareRetryableError(withCode(code, 'boom'))).toBe(true);
    }
  });

  it('rotates the key on typed terminal rejections', () => {
    for (const code of [
      'BAD_REQUEST',
      'UNAUTHORIZED',
      'FORBIDDEN',
      'NOT_FOUND',
      'PAYMENT_REQUIRED',
      'PRECONDITION_FAILED',
    ]) {
      expect(isCloudPrepareRetryableError(withCode(code, 'nope'))).toBe(false);
    }
  });

  it('rotates the key on a CONFLICT with any other message', () => {
    expect(isCloudPrepareRetryableError(withCode('CONFLICT', 'something else'))).toBe(false);
  });
});

describe('fetchSessionWithNotFoundRetry', () => {
  // Production return type is SessionWithRuntimeState; tests inject a minimal
  // stand-in via `query` and only assert retry/cadence behavior.
  type QueryFn = NonNullable<Parameters<typeof fetchSessionWithNotFoundRetry>[1]>['query'];
  const ok = { ok: true } as unknown as Awaited<ReturnType<NonNullable<QueryFn>>>;

  it('returns on the first successful query without sleeping', async () => {
    const queryMock = vi.fn(async () => ok);
    const sleep = vi.fn(async () => undefined);
    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        sleep,
      })
    ).resolves.toBe(ok);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries NOT_FOUND up to the spawned budget then succeeds', async () => {
    const queryMock = vi
      .fn()
      .mockRejectedValueOnce(notFoundError())
      .mockRejectedValueOnce(notFoundError())
      .mockResolvedValueOnce(ok);
    const sleep = vi.fn(async (_ms: number) => undefined);
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValue(1);

    try {
      await expect(
        fetchSessionWithNotFoundRetry(SESSION_ID, {
          query: queryMock as unknown as QueryFn,
          sleep,
        })
      ).resolves.toBe(ok);
    } finally {
      random.mockRestore();
    }

    expect(queryMock).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map(([ms]) => ms)).toStrictEqual([250, 1000]);
  });

  it('exhausts SPAWNED_NOT_FOUND_MAX_ATTEMPTS retries then throws', async () => {
    const queryMock = vi.fn(async () => {
      throw notFoundError();
    });
    const sleep = vi.fn(async () => undefined);

    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        sleep,
      })
    ).rejects.toMatchObject({ data: { code: 'NOT_FOUND' } });

    // 1 initial + SPAWNED_NOT_FOUND_MAX_ATTEMPTS retries
    expect(queryMock).toHaveBeenCalledTimes(SPAWNED_NOT_FOUND_MAX_ATTEMPTS + 1);
    expect(sleep).toHaveBeenCalledTimes(SPAWNED_NOT_FOUND_MAX_ATTEMPTS);
  });

  it('fails immediately on a non-NOT_FOUND error', async () => {
    const error = Object.assign(new Error('boom'), { data: { code: 'INTERNAL_SERVER_ERROR' } });
    const queryMock = vi.fn(async () => {
      throw error;
    });
    const sleep = vi.fn(async () => undefined);

    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        sleep,
      })
    ).rejects.toBe(error);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('fails immediately when the error has no tRPC code', async () => {
    const error = new Error('network');
    const queryMock = vi.fn(async () => {
      throw error;
    });
    const sleep = vi.fn(async () => undefined);

    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        sleep,
      })
    ).rejects.toBe(error);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('StreamTicketResponseSchema', () => {
  it('parses a valid body with a numeric expiresAt', () => {
    expect(
      StreamTicketResponseSchema.parse({ ticket: 'ticket-123', expiresAt: 1_700_000_000 })
    ).toEqual({ ticket: 'ticket-123', expiresAt: 1_700_000_000 });
  });

  it('rejects a non-string ticket', () => {
    expect(() => StreamTicketResponseSchema.parse({ ticket: 123, expiresAt: 1 })).toThrow();
  });

  it('rejects a non-numeric expiresAt', () => {
    expect(() =>
      StreamTicketResponseSchema.parse({ ticket: 'ticket-123', expiresAt: 'soon' })
    ).toThrow();
  });

  it('permits missing optional fields — the required-field check runs after parse', () => {
    expect(StreamTicketResponseSchema.parse({})).toEqual({});
  });

  it('ignores extra fields', () => {
    expect(
      StreamTicketResponseSchema.parse({ ticket: 'ticket-123', expiresAt: 1, extra: true })
    ).toEqual({
      ticket: 'ticket-123',
      expiresAt: 1,
    });
  });
});

describe('mobile workspace DO callbacks', () => {
  const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc' as CloudAgentSessionId;
  const organizationId = ORGANIZATION_ID;

  beforeEach(() => {
    configHolder.current = null;
    vi.clearAllMocks();
  });

  function setup(scope?: string): SessionManagerConfig {
    const options = { store: {}, userWebConnection: {}, organizationId: scope };
    createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (!config) {
      throw new Error('Missing session manager config');
    }
    return config;
  }

  it.each([undefined, organizationId])(
    'routes metadata and initial/older pages through DO APIs for scope %s',
    async scope => {
      const config = setup(scope);
      expect(config.toolDisplay).toBe('preview');
      await config.fetchCloudSession?.(sessionId);
      await config.fetchCloudSnapshotPage?.(sessionId, {});
      await config.fetchCloudSnapshotPage?.(sessionId, { cursor: 'older', limit: 20 });
      const childPageOptions = {
        kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
        cursor: 'child-older',
        limit: 10,
      };
      await config.fetchCloudSnapshotPage?.(sessionId, childPageOptions);

      if (scope) {
        expect(getOrganizationCloudSessionQuery).toHaveBeenCalledWith({
          cloudAgentSessionId: sessionId,
          organizationId: scope,
        });
        expect(getOrganizationCloudSessionMessagesPageQuery).toHaveBeenNthCalledWith(1, {
          sessionId,
          toolDisplay: 'preview',
          organizationId,
        });
        expect(getOrganizationCloudSessionMessagesPageQuery).toHaveBeenNthCalledWith(2, {
          sessionId,
          toolDisplay: 'preview',
          organizationId,
          cursor: 'older',
          limit: 20,
        });
        expect(getOrganizationCloudSessionMessagesPageQuery).toHaveBeenNthCalledWith(3, {
          sessionId,
          toolDisplay: 'preview',
          organizationId,
          ...childPageOptions,
        });
        expect(getCloudSessionMessagesPageQuery).not.toHaveBeenCalled();
      } else {
        expect(getCloudSessionQuery).toHaveBeenCalledWith({ cloudAgentSessionId: sessionId });
        expect(getCloudSessionMessagesPageQuery).toHaveBeenNthCalledWith(1, {
          sessionId,
          toolDisplay: 'preview',
        });
        expect(getCloudSessionMessagesPageQuery).toHaveBeenNthCalledWith(2, {
          sessionId,
          toolDisplay: 'preview',
          cursor: 'older',
          limit: 20,
        });
        expect(getCloudSessionMessagesPageQuery).toHaveBeenNthCalledWith(3, {
          sessionId,
          toolDisplay: 'preview',
          ...childPageOptions,
        });
        expect(getOrganizationCloudSessionMessagesPageQuery).not.toHaveBeenCalled();
      }
      expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
      expect(getSessionMessagesPageQuery).not.toHaveBeenCalled();
    }
  );

  it('adopts organization scope from catalog discovery before requesting DO metadata', async () => {
    getSessionQuery.mockResolvedValueOnce({
      session_id: SESSION_ID,
      cloud_agent_session_id: sessionId,
      organization_id: organizationId,
    });
    const config = setup();
    await config.resolveSession(SESSION_ID);
    await config.fetchCloudSession?.(sessionId);
    await config.fetchCloudSnapshotPage?.(sessionId, {});
    expect(getOrganizationCloudSessionQuery).toHaveBeenCalledWith({
      cloudAgentSessionId: sessionId,
      organizationId,
    });
    expect(getOrganizationCloudSessionMessagesPageQuery).toHaveBeenCalledWith({
      sessionId,
      toolDisplay: 'preview',
      organizationId,
    });
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
    expect(getSessionMessagesPageQuery).not.toHaveBeenCalled();
  });

  it('keeps an invalid organization scope off the org procedures', async () => {
    // A hand-built link (or a navigation that lost its param) can carry a value
    // the org procedures reject as a non-UUID: every request would answer a
    // permanent BAD_REQUEST, so the scope must read as "personal" instead.
    getSessionQuery.mockResolvedValueOnce({
      session_id: SESSION_ID,
      cloud_agent_session_id: sessionId,
      organization_id: 'undefined',
    });
    const config = setup('personal');
    await config.resolveSession(SESSION_ID);
    await config.fetchCloudSession?.(sessionId);

    expect(getOrganizationCloudSessionQuery).not.toHaveBeenCalled();
    expect(getCloudSessionQuery).toHaveBeenCalledWith({ cloudAgentSessionId: sessionId });
  });

  it('treats a blank cloud agent id as not a cloud session', async () => {
    getSessionQuery.mockResolvedValueOnce({
      session_id: SESSION_ID,
      cloud_agent_session_id: '  ',
    });
    activeSessionsListQuery.mockResolvedValueOnce({ sessions: [] });
    const config = setup();

    await expect(config.resolveSession(SESSION_ID)).resolves.toEqual({
      type: 'read-only',
      kiloSessionId: SESSION_ID,
    });
  });

  it('refuses cloud metadata for a blank session id without a request', async () => {
    const config = setup();
    const fetchCloudSession = config.fetchCloudSession;
    if (!fetchCloudSession) {
      throw new Error('expected fetchCloudSession');
    }

    await expect(fetchCloudSession('' as CloudAgentSessionId)).rejects.toThrow(
      'Cloud Agent session metadata requires a session id'
    );
    expect(getCloudSessionQuery).not.toHaveBeenCalled();
    expect(getOrganizationCloudSessionQuery).not.toHaveBeenCalled();
  });
});

describe('getTicket', () => {
  const CLOUD_AGENT_ID = 'agent_12345678-1234-1234-1234-123456789abc';

  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
  });

  function setup(): SessionManagerConfig {
    const options = {
      store: {},
      userWebConnection: {},
    };
    createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (config === null) {
      throw new Error('createSessionManager did not capture a config');
    }
    return config;
  }

  it('returns the ticket and expiresAt from the stream-ticket response', async () => {
    const { mock, restore } = withFakeFetch(
      Response.json({ ticket: 'ticket-123', expiresAt: 1_700_000_000 }, { status: 200 })
    );
    try {
      const config = setup();
      await expect(config.getTicket(CLOUD_AGENT_ID as never)).resolves.toEqual({
        ticket: 'ticket-123',
        expiresAt: 1_700_000_000,
      });
      expect(mock).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('throws when expiresAt is missing from the response', async () => {
    const { restore } = withFakeFetch(
      Response.json({ ticket: 'ticket-noexpiry' }, { status: 200 })
    );
    try {
      const config = setup();
      await expect(config.getTicket(CLOUD_AGENT_ID as never)).rejects.toThrow(
        'Missing expiresAt in stream-ticket response'
      );
    } finally {
      restore();
    }
  });

  it('throws when ticket is missing from the response', async () => {
    const { restore } = withFakeFetch(Response.json({ expiresAt: 1_700_000_000 }, { status: 200 }));
    try {
      const config = setup();
      await expect(config.getTicket(CLOUD_AGENT_ID as never)).rejects.toThrow(
        'Missing ticket in stream-ticket response'
      );
    } finally {
      restore();
    }
  });
});

describe('createMobileAgentSessionManager api.send', () => {
  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
  });

  function setup(): SessionManagerConfig {
    const options = {
      store: {},
      userWebConnection: {},
    };
    createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (config === null) {
      throw new Error('createSessionManager did not capture a config');
    }
    return config;
  }

  it('omits autoCommit from the send payload', async () => {
    sendMessageMutate.mockReset();
    sendMessageMutate.mockResolvedValue(undefined);
    const config = setup();
    const input = { sessionId: 'c-1', payload: 'hi', messageId: 'm-1' };
    await config.api.send(input as never);

    expect(sendMessageMutate).toHaveBeenCalledTimes(1);
    const payload = sendMessageMutate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('autoCommit');
    expect(payload).toMatchObject({
      cloudAgentSessionId: 'c-1',
      payload: 'hi',
      messageId: 'm-1',
    });
  });
});

describe('createMobileAgentSessionManager onSendFailed', () => {
  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
    vi.mocked(sonnerToast.error).mockClear();
  });

  function setup(): SessionManagerConfig {
    const options = {
      store: {},
      userWebConnection: {},
    };
    createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (config === null) {
      throw new Error('createSessionManager did not capture a config');
    }
    return config;
  }

  it('leaves the failed send to the SDK status indicator instead of toasting developer text', () => {
    const config = setup();
    const error = Object.assign(new Error('Insufficient credits: $1 minimum required'), {
      data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 },
    });

    config.onSendFailed?.('hello', 'Insufficient credits: $1 minimum required', error);

    expect(vi.mocked(sonnerToast.error)).not.toHaveBeenCalled();
  });
});

describe('createMobileAgentSessionManager api.cancelQueuedMessage', () => {
  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
  });

  function setup(organizationId?: string): SessionManagerConfig {
    const options = {
      store: {},
      userWebConnection: {},
      ...(organizationId ? { organizationId } : {}),
    };
    createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (config === null) {
      throw new Error('createSessionManager did not capture a config');
    }
    return config;
  }

  it('calls the personal mutation with { sessionId, messageId } when no organizationId is set', async () => {
    cancelQueuedMessageMutate.mockReset();
    cancelQueuedMessageMutate.mockResolvedValue({ dropped: true });
    const config = setup();
    const cancel = config.api.cancelQueuedMessage;
    if (!cancel) {
      throw new Error('expected cancelQueuedMessage api');
    }
    const input = { sessionId: 'c-1', messageId: 'm-1' };
    await expect(cancel(input as never)).resolves.toEqual({ dropped: true });

    expect(cancelQueuedMessageMutate).toHaveBeenCalledTimes(1);
    expect(cancelQueuedMessageMutate).toHaveBeenCalledWith(
      { sessionId: 'c-1', messageId: 'm-1' },
      { context: { skipBatch: true } }
    );
  });

  it('adds organizationId to the org mutation payload', async () => {
    cancelQueuedMessageMutate.mockReset();
    cancelQueuedMessageMutate.mockResolvedValue({ dropped: false });
    const config = setup(ORGANIZATION_ID);
    const cancel = config.api.cancelQueuedMessage;
    if (!cancel) {
      throw new Error('expected cancelQueuedMessage api');
    }
    const input = { sessionId: 'c-1', messageId: 'm-1' };
    await expect(cancel(input as never)).resolves.toEqual({ dropped: false });

    expect(cancelQueuedMessageMutate).toHaveBeenCalledTimes(1);
    expect(cancelQueuedMessageMutate).toHaveBeenCalledWith(
      { sessionId: 'c-1', messageId: 'm-1', organizationId: ORGANIZATION_ID },
      { context: { skipBatch: true } }
    );
  });
});

describe('createMobileAgentSessionManager organization adoption', () => {
  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
    getWithRuntimeStateQuery.mockReset();
    cancelQueuedMessageMutate.mockReset();
  });

  function setup(organizationId?: string): SessionManagerConfig {
    const options = {
      store: {},
      userWebConnection: {},
      ...(organizationId ? { organizationId } : {}),
    };
    createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (config === null) {
      throw new Error('createSessionManager did not capture a config');
    }
    return config;
  }

  async function expectCancelOrganization(
    config: SessionManagerConfig,
    organizationId: string
  ): Promise<void> {
    cancelQueuedMessageMutate.mockResolvedValue({ dropped: true });
    const cancel = config.api.cancelQueuedMessage;
    if (!cancel) {
      throw new Error('expected cancelQueuedMessage api');
    }
    const input = { sessionId: 'c-1', messageId: 'm-1' };
    await cancel(input as never);

    expect(cancelQueuedMessageMutate).toHaveBeenCalledWith(
      { sessionId: 'c-1', messageId: 'm-1', organizationId },
      { context: { skipBatch: true } }
    );
  }

  it('adopts the organization its metadata read resolves when the route supplied none', async () => {
    // The route mounted before its metadata read settled (offline or stalled)
    // and handed in no scope. The manager's own read resolves it a beat later;
    // org-scoped requests must carry it without recreating the manager.
    getWithRuntimeStateQuery.mockResolvedValue({
      organization_id: ORGANIZATION_ID,
      runtimeState: null,
    });
    const config = setup();

    await config.fetchSession(SESSION_ID);

    await expectCancelOrganization(config, ORGANIZATION_ID);
  });

  it('keeps the explicit route organization over the one its read names', async () => {
    getWithRuntimeStateQuery.mockResolvedValue({
      organization_id: OTHER_ORGANIZATION_ID,
      runtimeState: null,
    });
    const config = setup(ORGANIZATION_ID);

    await config.fetchSession(SESSION_ID);

    await expectCancelOrganization(config, ORGANIZATION_ID);
  });
});

describe('createMobileAgentSessionManager api.respondToPermission', () => {
  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
    answerSessionPermissionMock.mockReset().mockResolvedValue({ success: true });
    questionMutate.mockReset();
  });

  function setup(organizationId?: string): SessionManagerConfig {
    const options = {
      store: {},
      userWebConnection: {},
      ...(organizationId ? { organizationId } : {}),
    };
    createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (config === null) {
      throw new Error('createSessionManager did not capture a config');
    }
    return config;
  }

  it('answers through the shared answerSessionPermission body', async () => {
    const config = setup();
    const input = { sessionId: 'c-1', requestId: 'p-1', response: 'once' };
    await config.api.respondToPermission(input as never);

    expect(answerSessionPermissionMock).toHaveBeenCalledTimes(1);
    expect(answerSessionPermissionMock).toHaveBeenCalledWith({
      cloudAgentSessionId: 'c-1',
      requestId: 'p-1',
      response: 'once',
      organizationId: undefined,
    });
  });

  it('passes the manager organization through to the shared body', async () => {
    const config = setup(ORGANIZATION_ID);
    const input = { sessionId: 'c-1', requestId: 'p-1', response: 'always' };
    await config.api.respondToPermission(input as never);

    expect(answerSessionPermissionMock).toHaveBeenCalledWith({
      cloudAgentSessionId: 'c-1',
      requestId: 'p-1',
      response: 'always',
      organizationId: ORGANIZATION_ID,
    });
  });

  it('rejects with not_pending when the shared body reports success false', async () => {
    answerSessionPermissionMock.mockResolvedValue({ success: false });
    const config = setup();
    await expect(
      config.api.respondToPermission({
        sessionId: 'c-1' as CloudAgentSessionId,
        requestId: 'p-1',
        response: 'once',
      })
    ).rejects.toMatchObject({ name: 'PermissionNotPendingError', kind: 'not_pending' });
  });

  it.each(['answer', 'reject'] as const)(
    'does not report an unapplied question %s as success',
    async action => {
      const config = setup();
      const input = {
        sessionId: 'c-1' as CloudAgentSessionId,
        requestId: 'q-1',
        answers: [['answer']],
      };
      questionMutate
        .mockResolvedValueOnce({ success: false })
        .mockResolvedValueOnce({ success: true });
      await expect(config.api[action](input)).rejects.toMatchObject({ kind: 'not_pending' });
      await expect(config.api[action](input)).resolves.toBeUndefined();
    }
  );
});

describe('isCancelQueuedUpgradeRequired', () => {
  it('returns true for a CLI_UPGRADE_REQUIRED code', () => {
    expect(
      isCancelQueuedUpgradeRequired(
        Object.assign(new Error('old cli'), { code: 'CLI_UPGRADE_REQUIRED' })
      )
    ).toBe(true);
  });

  it('returns false for another code', () => {
    expect(
      isCancelQueuedUpgradeRequired(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }))
    ).toBe(false);
  });

  it('returns false for an error with no code', () => {
    expect(isCancelQueuedUpgradeRequired(new Error('network'))).toBe(false);
  });
});

describe('createMobileAgentSessionManager metadata memo', () => {
  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
    getSessionQuery.mockReset();
    getWithRuntimeStateQuery.mockReset();
    getSessionMessagesPageQuery.mockReset();
  });

  function setup(): SessionManagerConfig {
    const options = {
      store: {},
      userWebConnection: {},
    };
    createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (config === null) {
      throw new Error('createSessionManager did not capture a config');
    }
    return config;
  }

  it('resolves a cloud-agent session from the fetchSession metadata without a duplicate get', async () => {
    getWithRuntimeStateQuery.mockResolvedValue({
      cloud_agent_session_id: 'agent_1',
      runtimeState: null,
    });
    getSessionQuery.mockResolvedValue({ cloud_agent_session_id: 'agent_1' });
    const config = setup();

    await config.fetchSession(SESSION_ID);
    const resolved = await config.resolveSession(SESSION_ID);

    expect(getWithRuntimeStateQuery).toHaveBeenCalledTimes(1);
    expect(resolved).toMatchObject({
      type: 'cloud-agent',
      kiloSessionId: SESSION_ID,
      cloudAgentSessionId: 'agent_1',
    });
    expect(getSessionQuery).not.toHaveBeenCalled();
  });

  it('falls back to cliSessionsV2.get when resolveSession runs without a prior fetchSession', async () => {
    getSessionQuery.mockResolvedValue({ cloud_agent_session_id: 'agent_1' });
    const config = setup();

    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      type: 'cloud-agent',
      cloudAgentSessionId: 'agent_1',
    });
    expect(getSessionQuery).toHaveBeenCalledTimes(1);
  });
});

describe('createMobileAgentSessionManager cold open', () => {
  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
    getWithRuntimeStateQuery.mockReset();
    getSessionQuery.mockReset();
    getCloudSessionQuery.mockReset();
    getSessionMessagesPageQuery.mockReset();
    activeSessionsListQuery.mockReset();
  });

  function setup(
    extra: {
      initialCatalogSession?: {
        sessionId: KiloSessionId;
        row: ReturnType<typeof catalogRow> | ReturnType<typeof runtimeRow>;
        updatedAt: number;
      };
    } = {}
  ) {
    const options = { store: {}, userWebConnection: {}, ...extra };
    const manager = createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (config === null) {
      throw new Error('createSessionManager did not capture a config');
    }
    return { config, manager };
  }

  it('normalizes initial command payloads through the shared SDK normalizer', async () => {
    prepareSessionMutate.mockResolvedValue({
      cloudAgentSessionId: 'agent_00000000-0000-4000-8000-000000000001',
      kiloSessionId: SESSION_ID,
    });
    const { config } = setup();

    await config.prepare({
      prompt: 'compact',
      mode: 'code',
      model: 'gpt-4',
      initialPayload: {
        type: 'command',
        command: 'compact',
        arguments: '--aggressive',
        mode: 'architect',
        model: { providerID: 'kilo', modelID: 'gpt-4' },
        variant: 'high',
      },
    });

    expect(prepareSessionMutate.mock.calls[0]?.[0]).toMatchObject({
      initialPayload: {
        type: 'command',
        command: 'compact',
        arguments: '--aggressive',
        mode: 'architect',
        model: 'gpt-4',
        variant: 'high',
      },
    });
  });

  it('requests only the resolved session from activeSessions.list', async () => {
    getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: null }));
    activeSessionsListQuery.mockResolvedValue({
      sessions: [
        {
          id: SESSION_ID,
          status: 'idle',
          title: 'Remote session',
          connectionId: 'cli-1',
          capabilities: { attachments: true },
        },
      ],
    });
    const { config } = setup();

    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      type: 'remote',
      kiloSessionId: SESSION_ID,
      capabilities: { attachments: true },
    });
    expect(activeSessionsListQuery).toHaveBeenCalledWith({ sessionId: SESSION_ID });
  });

  it('reuses the catalog metadata from resolveSession for the following fetchSession', async () => {
    getSessionQuery.mockResolvedValue(catalogRow());
    getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
    const { config } = setup();

    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      type: 'cloud-agent',
      cloudAgentSessionId: 'agent_1',
    });
    const fetched = await config.fetchSession(SESSION_ID);

    expect(getSessionQuery).toHaveBeenCalledTimes(1);
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
    expect(fetched).toMatchObject({
      kiloSessionId: SESSION_ID,
      cloudAgentSessionId: 'agent_1',
      title: 'Catalog title',
      organizationId: ORGANIZATION_ID,
      profileId: 'profile_1',
      gitUrl: 'https://github.com/example/repo.git',
      gitBranch: 'main',
      createdOnPlatform: 'mobile',
      totalCostMicrodollars: 42,
      associatedPr: null,
    });
  });

  it('uses route metadata as the cold-open catalog without a duplicate get', async () => {
    getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
    getSessionQuery.mockRejectedValue(new Error('catalog should not be queried'));
    const { config } = setup({
      initialCatalogSession: {
        sessionId: SESSION_ID,
        row: catalogRow(),
        updatedAt: Date.now(),
      },
    });

    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      type: 'cloud-agent',
      cloudAgentSessionId: 'agent_1',
    });
    const fetched = await config.fetchSession(SESSION_ID);

    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
    expect(fetched).toMatchObject({
      kiloSessionId: SESSION_ID,
      cloudAgentSessionId: 'agent_1',
      title: 'Catalog title',
    });
  });

  it('uses route metadata for a non-reusable row without repeating the catalog read', async () => {
    const row = catalogRow({
      pr_url: 'https://github.com/example/repo/pull/7',
      pr_link_verified_at: '2026-01-01T00:00:00.000Z',
    });
    getWithRuntimeStateQuery.mockResolvedValue(
      runtimeRow({ cloud_agent_session_id: row.cloud_agent_session_id })
    );
    getSessionQuery.mockRejectedValue(new Error('catalog should not be queried'));
    const { config } = setup({
      initialCatalogSession: { sessionId: SESSION_ID, row, updatedAt: Date.now() },
    });

    await config.resolveSession(SESSION_ID);
    await config.fetchSession(SESSION_ID);

    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(getWithRuntimeStateQuery).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a workspace session', { cloud_agent_session_id: 'workspace_0001' }],
    ['a worktree session', { cloud_agent_worktree_id: '00000000-0000-4000-8000-000000000001' }],
    [
      'a PR-linked session',
      {
        pr_url: 'https://github.com/example/repo/pull/7',
        pr_link_verified_at: '2026-01-01T00:00:00.000Z',
      },
    ],
  ])(
    'returns seeded runtime-state metadata directly for %s without a second read',
    async (_label, overrides: Record<string, unknown>) => {
      const associatedPr = { number: 7, url: 'https://github.com/example/repo/pull/7' };
      const runtimeAgents = [{ id: 'agent-1' }];
      const row = runtimeRow({
        ...overrides,
        runtimeState: {
          upstreamBranch: 'runtime-branch',
          mode: 'code',
          model: 'model-x',
          variant: 'high',
          githubRepo: 'example/repo',
          initiatedAt: '2026-01-01T00:00:00.000Z',
          preparedAt: '2026-01-01T00:01:00.000Z',
          prompt: 'Fix the issue',
          initialMessageId: 'msg_1',
          runtimeAgents,
        },
        associatedPr,
      });
      getSessionQuery.mockRejectedValue(new Error('catalog should not be queried'));
      getWithRuntimeStateQuery.mockRejectedValue(new Error('runtime state should not be queried'));
      const { config } = setup({
        initialCatalogSession: { sessionId: SESSION_ID, row, updatedAt: Date.now() },
      });

      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        type: 'cloud-agent',
        kiloSessionId: SESSION_ID,
        cloudAgentSessionId: row.cloud_agent_session_id,
      });
      const fetched = await config.fetchSession(SESSION_ID);

      expect(getSessionQuery).not.toHaveBeenCalled();
      expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
      expect(fetched).toMatchObject({
        kiloSessionId: SESSION_ID,
        cloudAgentSessionId: row.cloud_agent_session_id,
        title: 'Runtime title',
        organizationId: ORGANIZATION_ID,
        gitBranch: 'runtime-branch',
        mode: 'code',
        model: 'model-x',
        variant: 'high',
        repository: 'example/repo',
        isInitiated: true,
        isPreparingAsync: false,
        prompt: 'Fix the issue',
        initialMessageId: 'msg_1',
        associatedPr,
        runtimeAgents,
        totalCostMicrodollars: 99,
        createdOnPlatform: 'mobile',
      });
    }
  );

  it('serves workspace metadata from the route seed through fetchCloudSession', async () => {
    const cloudAgentSessionId = 'workspace_0001' as CloudAgentSessionId;
    const associatedPr = { number: 7, url: 'https://github.com/example/repo/pull/7' };
    const runtimeAgents = [{ id: 'agent-1' }];
    const row = runtimeRow({
      cloud_agent_session_id: cloudAgentSessionId,
      runtimeState: {
        upstreamBranch: 'runtime-branch',
        mode: 'code',
        model: 'model-x',
        variant: 'high',
        githubRepo: 'example/repo',
        initiatedAt: 1767225600000,
        preparedAt: 1767225660000,
        prompt: 'Fix the issue',
        initialMessageId: 'msg_1',
        runtimeAgents,
      },
      associatedPr,
    });
    getSessionQuery.mockRejectedValue(new Error('catalog should not be queried'));
    getWithRuntimeStateQuery.mockRejectedValue(new Error('runtime state should not be queried'));
    getCloudSessionQuery.mockRejectedValue(new Error('cloud session should not be queried'));
    const { config } = setup({
      initialCatalogSession: { sessionId: SESSION_ID, row, updatedAt: Date.now() },
    });

    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      type: 'cloud-agent',
      kiloSessionId: SESSION_ID,
      cloudAgentSessionId,
    });
    const fetchCloudSession = config.fetchCloudSession;
    if (!fetchCloudSession) {
      throw new Error('expected fetchCloudSession');
    }
    const metadata = await fetchCloudSession(cloudAgentSessionId);

    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
    expect(getCloudSessionQuery).not.toHaveBeenCalled();
    expect(metadata).toMatchObject({
      sessionId: cloudAgentSessionId,
      kiloSessionId: SESSION_ID,
      orgId: ORGANIZATION_ID,
      title: 'Runtime title',
      githubRepo: 'example/repo',
      gitUrl: 'https://github.com/example/repo.git',
      branchName: 'feature',
      upstreamBranch: 'runtime-branch',
      mode: 'code',
      model: 'model-x',
      variant: 'high',
      initiatedAt: 1767225600000,
      preparedAt: 1767225660000,
      prompt: 'Fix the issue',
      initialMessageId: 'msg_1',
      associatedPr,
      runtimeAgents,
      totalCostMicrodollars: 99,
      createdOnPlatform: 'mobile',
      profileId: 'profile_1',
    });
  });

  it('prefers runtime-state PR, profile, cost, and platform metadata on a seeded hosted row', async () => {
    const cloudAgentSessionId = 'workspace_0002' as CloudAgentSessionId;
    const runtimePr = { number: 9, url: 'https://example.test/org/repo/pull/9' };
    const row = runtimeRow({
      cloud_agent_session_id: cloudAgentSessionId,
      profile_id: null,
      total_cost_microdollars: null,
      created_on_platform: 'unknown',
      associatedPr: null,
      runtimeState: {
        associatedPr: runtimePr,
        profileId: 'profile_runtime',
        totalCostMicrodollars: 321,
        createdOnPlatform: 'runtime-platform',
      },
    });
    getSessionQuery.mockRejectedValue(new Error('catalog should not be queried'));
    getWithRuntimeStateQuery.mockRejectedValue(new Error('runtime state should not be queried'));
    getCloudSessionQuery.mockRejectedValue(new Error('cloud session should not be queried'));
    const { config } = setup({
      initialCatalogSession: { sessionId: SESSION_ID, row, updatedAt: Date.now() },
    });

    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      type: 'cloud-agent',
      kiloSessionId: SESSION_ID,
      cloudAgentSessionId,
    });
    const fetchCloudSession = config.fetchCloudSession;
    if (!fetchCloudSession) {
      throw new Error('expected fetchCloudSession');
    }
    const metadata = await fetchCloudSession(cloudAgentSessionId);

    expect(getCloudSessionQuery).not.toHaveBeenCalled();
    expect(metadata).toMatchObject({
      sessionId: cloudAgentSessionId,
      associatedPr: runtimePr,
      profileId: 'profile_runtime',
      totalCostMicrodollars: 321,
      createdOnPlatform: 'runtime-platform',
    });
  });

  it('prefers runtime-state profile, cost, platform, and PR when seeding fetchSession', async () => {
    const runtimePr = { number: 11, url: 'https://example.test/org/repo/pull/11' };
    const row = runtimeRow({
      profile_id: null,
      total_cost_microdollars: null,
      created_on_platform: 'unknown',
      associatedPr: null,
      runtimeState: {
        associatedPr: runtimePr,
        profileId: 'profile_runtime',
        totalCostMicrodollars: 456,
        createdOnPlatform: 'runtime-platform',
      },
    });
    getSessionQuery.mockRejectedValue(new Error('catalog should not be queried'));
    getWithRuntimeStateQuery.mockRejectedValue(new Error('runtime state should not be queried'));
    const { config } = setup({
      initialCatalogSession: { sessionId: SESSION_ID, row, updatedAt: Date.now() },
    });

    await config.resolveSession(SESSION_ID);
    const fetched = await config.fetchSession(SESSION_ID);

    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
    expect(fetched).toMatchObject({
      profileId: 'profile_runtime',
      totalCostMicrodollars: 456,
      createdOnPlatform: 'runtime-platform',
      associatedPr: runtimePr,
    });
  });

  it.each([
    [
      'expired',
      (now: number) => ({
        row: catalogRow(),
        updatedAt: now - 10 * 60 * 1000,
      }),
    ],
    ['zero updatedAt', () => ({ row: catalogRow(), updatedAt: 0 })],
    [
      'mismatched row session',
      (now: number) => ({
        row: catalogRow({ session_id: 'ses_other_session_id_00000001' }),
        updatedAt: now,
      }),
    ],
  ])('ignores %s route metadata and queries the catalog', async (_label, makeSeed) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const now = Date.now();
      getSessionQuery.mockResolvedValue(catalogRow());
      const seed = makeSeed(now);
      const { config } = setup({
        initialCatalogSession: { sessionId: SESSION_ID, ...seed },
      });

      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        cloudAgentSessionId: 'agent_1',
      });
      expect(getSessionQuery).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('seeds route metadata into a mounted manager before consumption', async () => {
    getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
    getSessionQuery.mockRejectedValue(new Error('catalog should not be queried'));
    const { config, manager } = setup();

    manager.seedCatalogSession(routeSeed(catalogRow()));
    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      type: 'cloud-agent',
      cloudAgentSessionId: 'agent_1',
    });
    await config.fetchSession(SESSION_ID);

    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
  });

  it('ignores a late route seed once the manager has started its own read', async () => {
    getSessionQuery.mockResolvedValue(catalogRow());
    const { config, manager } = setup();

    await config.resolveSession(SESSION_ID);
    manager.seedCatalogSession(routeSeed(catalogRow({ title: 'Late route title' })));
    const fetched = await config.fetchSession(SESSION_ID);

    expect(getSessionQuery).toHaveBeenCalledTimes(1);
    expect(fetched).toMatchObject({ title: 'Catalog title' });
  });

  it('expires an aged route seed at its original deadline', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const updatedAt = Date.now() - 20_000;
      const row = catalogRow({ cloud_agent_session_id: null });
      getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: 'agent_2' }));
      activeSessionsListQuery.mockResolvedValue({ sessions: [] });
      const { config } = setup({
        initialCatalogSession: { sessionId: SESSION_ID, row, updatedAt },
      });

      vi.advanceTimersByTime(5_000);
      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        type: 'read-only',
      });
      await config.fetchSession(SESSION_ID);
      expect(getSessionQuery).not.toHaveBeenCalled();

      // The seed's deadline was 10s after creation; 11s has now elapsed.
      vi.advanceTimersByTime(6_000);
      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        cloudAgentSessionId: 'agent_2',
      });

      expect(getSessionQuery).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps a future-dated route seed at the current TTL', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const updatedAt = Date.now() + 60_000;
      const row = catalogRow({ cloud_agent_session_id: null });
      getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: 'agent_2' }));
      activeSessionsListQuery.mockResolvedValue({ sessions: [] });
      const { config } = setup({
        initialCatalogSession: { sessionId: SESSION_ID, row, updatedAt },
      });

      vi.advanceTimersByTime(29_000);
      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        type: 'read-only',
      });
      await config.fetchSession(SESSION_ID);
      expect(getSessionQuery).not.toHaveBeenCalled();

      vi.advanceTimersByTime(2_000);
      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        cloudAgentSessionId: 'agent_2',
      });

      expect(getSessionQuery).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors an expired supplied deadline instead of starting a fresh TTL', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-01-01T00:00:00.000Z').getTime();
      vi.setSystemTime(start);
      const row = catalogRow({ cloud_agent_session_id: null });
      getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: 'agent_2' }));
      activeSessionsListQuery.mockResolvedValue({ sessions: [] });
      const { config } = setup({
        initialCatalogSession: { sessionId: SESSION_ID, row, updatedAt: start - 29_999 },
      });

      // The entry is valid when peeked, then its deadline passes before the
      // read-only transfer records it.
      let peeked = false;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
        if (!peeked) {
          peeked = true;
          return start;
        }
        return start + 1;
      });
      try {
        await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
          type: 'read-only',
        });
      } finally {
        nowSpy.mockRestore();
      }

      vi.setSystemTime(start + 2);
      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        cloudAgentSessionId: 'agent_2',
      });
      expect(getSessionQuery).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not slide the seeded deadline when transferred to read-only metadata', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const updatedAt = Date.now();
      const row = catalogRow({ cloud_agent_session_id: null });
      getSessionQuery.mockResolvedValue(row);
      activeSessionsListQuery.mockResolvedValue({ sessions: [] });
      const { config } = setup({
        initialCatalogSession: { sessionId: SESSION_ID, row, updatedAt },
      });

      vi.advanceTimersByTime(20_000);
      await config.resolveSession(SESSION_ID);
      await config.fetchSession(SESSION_ID);
      expect(getSessionQuery).not.toHaveBeenCalled();

      vi.advanceTimersByTime(15_000);
      getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: 'agent_2' }));
      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        cloudAgentSessionId: 'agent_2',
      });

      expect(getSessionQuery).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards seeded route metadata on destroy', async () => {
    getSessionQuery.mockResolvedValue(catalogRow());
    const { config, manager } = setup({
      initialCatalogSession: {
        sessionId: SESSION_ID,
        row: catalogRow(),
        updatedAt: Date.now(),
      },
    });

    manager.destroy();
    await config.resolveSession(SESSION_ID);

    expect(getSessionQuery).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight catalog lookup between concurrent resolve and fetch', async () => {
    const pending = Promise.withResolvers<unknown>();
    getSessionQuery.mockReturnValue(pending.promise);
    getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
    const { config } = setup();

    const resolved = config.resolveSession(SESSION_ID);
    const fetched = config.fetchSession(SESSION_ID);
    pending.resolve(catalogRow());

    await expect(resolved).resolves.toMatchObject({
      type: 'cloud-agent',
      cloudAgentSessionId: 'agent_1',
    });
    await expect(fetched).resolves.toMatchObject({
      title: 'Catalog title',
      cloudAgentSessionId: 'agent_1',
    });
    expect(getSessionQuery).toHaveBeenCalledTimes(1);
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a verified PR link',
      catalogRow({
        pr_url: 'https://github.com/example/repo/pull/7',
        pr_link_verified_at: '2026-01-01T00:00:00.000Z',
      }),
    ],
    ['a worktree', catalogRow({ cloud_agent_worktree_id: '00000000-0000-4000-8000-000000000001' })],
    ['a workspace session', catalogRow({ cloud_agent_session_id: 'workspace_0001' })],
    ['an incomplete catalog row', catalogRow({ created_on_platform: undefined })],
  ])('falls back to runtime state for %s', async (_label, row) => {
    getSessionQuery.mockResolvedValue(row);
    getWithRuntimeStateQuery.mockResolvedValue(
      runtimeRow({ cloud_agent_session_id: row.cloud_agent_session_id })
    );
    const { config } = setup();

    await config.resolveSession(SESSION_ID);
    await config.fetchSession(SESSION_ID);

    expect(getWithRuntimeStateQuery).toHaveBeenCalledTimes(1);
  });

  it('consumes metadata once so the next fetch reads fresh runtime state', async () => {
    getSessionQuery.mockResolvedValue(catalogRow());
    getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
    const { config } = setup();

    await config.resolveSession(SESSION_ID);
    await config.fetchSession(SESSION_ID);
    await config.fetchSession(SESSION_ID);

    expect(getSessionQuery).toHaveBeenCalledTimes(1);
    expect(getWithRuntimeStateQuery).toHaveBeenCalledTimes(1);
  });

  it('reads fresh catalog metadata on reopen instead of reusing consumed metadata', async () => {
    getSessionQuery.mockResolvedValue(catalogRow());
    getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
    const { config } = setup();

    await config.resolveSession(SESSION_ID);
    await config.fetchSession(SESSION_ID);
    await config.resolveSession(SESSION_ID);
    await config.fetchSession(SESSION_ID);

    expect(getSessionQuery).toHaveBeenCalledTimes(2);
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
  });

  it('expires the resolved catalog row after the TTL', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      getSessionQuery.mockResolvedValue(catalogRow());
      getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
      const { config } = setup();

      await config.resolveSession(SESSION_ID);
      vi.advanceTimersByTime(10 * 60 * 1000);
      await config.fetchSession(SESSION_ID);

      expect(getWithRuntimeStateQuery).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not repopulate metadata caches when a lookup settles after destroy', async () => {
    const pending = Promise.withResolvers<unknown>();
    getSessionQuery.mockReturnValue(pending.promise);
    getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
    const { config, manager } = setup();

    const resolved = config.resolveSession(SESSION_ID);
    manager.destroy();
    pending.resolve(catalogRow());

    await expect(resolved).resolves.toMatchObject({ cloudAgentSessionId: 'agent_1' });
    await config.fetchSession(SESSION_ID);
    expect(getWithRuntimeStateQuery).toHaveBeenCalledTimes(1);
  });

  it('propagates catalog lookup errors without caching the rejection', async () => {
    getSessionQuery
      .mockRejectedValueOnce(withCode('INTERNAL_SERVER_ERROR', 'catalog unavailable'))
      .mockResolvedValueOnce(catalogRow());
    const { config } = setup();

    await expect(config.resolveSession(SESSION_ID)).rejects.toThrow('catalog unavailable');
    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      cloudAgentSessionId: 'agent_1',
    });

    expect(getSessionQuery).toHaveBeenCalledTimes(2);
    expect(activeSessionsListQuery).not.toHaveBeenCalled();
  });

  it('re-reads the catalog when the fetched metadata memo expires', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
      getSessionQuery.mockResolvedValue(catalogRow());
      const { config } = setup();

      await config.fetchSession(SESSION_ID);
      vi.advanceTimersByTime(10 * 60 * 1000);
      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        type: 'cloud-agent',
        cloudAgentSessionId: 'agent_1',
      });

      expect(getSessionQuery).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('consumes fetched metadata on the first resolve so a repeat resolve reads catalog', async () => {
    getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
    getSessionQuery.mockResolvedValue(catalogRow());
    const { config } = setup();

    await config.fetchSession(SESSION_ID);
    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      cloudAgentSessionId: 'agent_1',
    });
    expect(getSessionQuery).not.toHaveBeenCalled();
    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      cloudAgentSessionId: 'agent_1',
    });

    expect(getSessionQuery).toHaveBeenCalledTimes(1);
  });

  it('falls back to the runtime retry path when the shared catalog lookup rejects', async () => {
    const pending = Promise.withResolvers<unknown>();
    getSessionQuery.mockReturnValue(pending.promise);
    getWithRuntimeStateQuery.mockResolvedValue(runtimeRow());
    const { config } = setup();

    const resolved = config.resolveSession(SESSION_ID);
    const fetched = config.fetchSession(SESSION_ID);
    pending.reject(new Error('catalog unavailable'));

    await expect(resolved).rejects.toThrow('catalog unavailable');
    await expect(fetched).resolves.toMatchObject({
      kiloSessionId: SESSION_ID,
      cloudAgentSessionId: 'agent_1',
      title: 'Runtime title',
    });
    expect(getWithRuntimeStateQuery).toHaveBeenCalledTimes(1);
  });

  it('reuses catalog metadata across repeated resolveSession calls before fetch', async () => {
    getSessionQuery.mockResolvedValue(catalogRow());
    const { config } = setup();

    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      cloudAgentSessionId: 'agent_1',
    });
    await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
      cloudAgentSessionId: 'agent_1',
    });

    expect(getSessionQuery).toHaveBeenCalledTimes(1);
  });

  it('reuses read-only metadata across watcher re-resolves without re-reading the catalog', async () => {
    getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: null }));
    activeSessionsListQuery.mockResolvedValue({ sessions: [] });
    const { config } = setup();

    await expect(config.resolveSession(SESSION_ID)).resolves.toEqual({
      type: 'read-only',
      kiloSessionId: SESSION_ID,
    });
    const fetched = await config.fetchSession(SESSION_ID);
    expect(fetched).toMatchObject({ cloudAgentSessionId: null, title: 'Catalog title' });
    await expect(config.resolveSession(SESSION_ID)).resolves.toEqual({
      type: 'read-only',
      kiloSessionId: SESSION_ID,
    });
    await expect(config.resolveSession(SESSION_ID)).resolves.toEqual({
      type: 'read-only',
      kiloSessionId: SESSION_ID,
    });

    expect(getSessionQuery).toHaveBeenCalledTimes(1);
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
    expect(activeSessionsListQuery).toHaveBeenCalledTimes(3);
  });

  it('does not surface a transient catalog failure on a repeat read-only resolve', async () => {
    getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: null }));
    activeSessionsListQuery.mockResolvedValue({ sessions: [] });
    const { config } = setup();

    await config.resolveSession(SESSION_ID);
    await config.fetchSession(SESSION_ID);
    getSessionQuery.mockRejectedValue(new Error('catalog unavailable'));

    await expect(config.resolveSession(SESSION_ID)).resolves.toEqual({
      type: 'read-only',
      kiloSessionId: SESSION_ID,
    });
    expect(getSessionQuery).toHaveBeenCalledTimes(1);
  });

  it('keeps the next fetch on the catalog fast path after a cached read-only resolve', async () => {
    getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: null }));
    activeSessionsListQuery.mockResolvedValue({ sessions: [] });
    const { config } = setup();

    await config.resolveSession(SESSION_ID);
    await config.fetchSession(SESSION_ID);
    await config.resolveSession(SESSION_ID);
    await config.fetchSession(SESSION_ID);

    expect(getSessionQuery).toHaveBeenCalledTimes(1);
    expect(getWithRuntimeStateQuery).not.toHaveBeenCalled();
  });

  it('does not extend cached read-only metadata expiry across reopen cycles', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: null }));
      activeSessionsListQuery.mockResolvedValue({ sessions: [] });
      const { config } = setup();

      await config.resolveSession(SESSION_ID);
      await config.fetchSession(SESSION_ID);
      vi.advanceTimersByTime(20_000);
      await config.resolveSession(SESSION_ID);
      await config.fetchSession(SESSION_ID);
      expect(getSessionQuery).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(20_000);
      getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: 'agent_2' }));
      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        type: 'cloud-agent',
        cloudAgentSessionId: 'agent_2',
      });

      expect(getSessionQuery).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires cached read-only metadata after the TTL', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: null }));
      activeSessionsListQuery.mockResolvedValue({ sessions: [] });
      const { config } = setup();

      await config.resolveSession(SESSION_ID);
      vi.advanceTimersByTime(10 * 60 * 1000);
      getSessionQuery.mockResolvedValue(catalogRow({ cloud_agent_session_id: 'agent_2' }));
      await expect(config.resolveSession(SESSION_ID)).resolves.toMatchObject({
        type: 'cloud-agent',
        cloudAgentSessionId: 'agent_2',
      });

      expect(getSessionQuery).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the transcript empty while the live page has not landed', async () => {
    const store = createStore();
    // The live metadata read never settles: the open is still in flight, so the
    // screen keeps its full-page skeleton instead of painting rows.
    const pending = Promise.withResolvers<unknown>();
    getWithRuntimeStateQuery.mockReturnValue(pending.promise);
    const options = { store, userWebConnection: {} };
    createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (config === null) {
      throw new Error('createSessionManager did not capture a config');
    }
    const { createSessionManager } = await import('@kilocode/cloud-agent-sdk/session-manager');
    const manager = createSessionManager(config);

    void manager.switchSession(SESSION_ID);

    expect(store.get(manager.atoms.messagesList)).toHaveLength(0);
    expect(store.get(manager.atoms.isLoading)).toBe(true);
    expect(store.get(manager.atoms.isRefreshingCachedTranscript)).toBe(false);
  });
});

describe('tool attachment session scoping', () => {
  const attachment = {
    mime: 'image/png',
    filename: 'shot.png',
    dataUrl: 'data:image/png;base64,QUJD',
  };

  beforeEach(() => {
    configHolder.current = null;
    vi.clearAllMocks();
  });

  it('scopes attachment writes to the opened root session and clears on destroy', async () => {
    const options = { store: {}, userWebConnection: {} };
    const manager = createMobileAgentSessionManager(options as never);
    const config = configHolder.current;
    if (!config) {
      throw new Error('createSessionManager did not capture a config');
    }
    const otherSessionId = 'ses_other_session_id_0000001' as KiloSessionId;

    // No session captured yet: attachment writes fail closed.
    config.onToolAttachment?.('part-1', attachment);
    expect(cacheToolAttachmentMock).not.toHaveBeenCalled();

    await config.readResolvedDeliveryFailures?.(SESSION_ID);
    config.onToolAttachment?.('part-1', attachment);
    expect(cacheToolAttachmentMock).toHaveBeenCalledWith(SESSION_ID, 'part-1', attachment);

    await config.readResolvedDeliveryFailures?.(otherSessionId);
    config.onToolAttachment?.('part-1', attachment);
    expect(cacheToolAttachmentMock).toHaveBeenLastCalledWith(otherSessionId, 'part-1', attachment);

    cacheToolAttachmentMock.mockClear();
    manager.destroy();
    config.onToolAttachment?.('part-1', attachment);
    expect(cacheToolAttachmentMock).not.toHaveBeenCalled();
  });
});

describe('createMobileAgentSessionManager cloned session first page', () => {
  const fetchPage = vi.mocked(fetchMobileSessionSnapshotPage);
  const emptyPage = {
    kind: 'success' as const,
    info: { id: SESSION_ID },
    messages: [],
    nextCursor: null,
    omittedItemCount: 0,
  };
  const syncedPage = { ...emptyPage, messages: [{ info: { id: 'msg_1' }, parts: [] }] };

  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
    fetchPage.mockReset();
  });

  function setup(clonedSessionId?: KiloSessionId): {
    reader: NonNullable<SessionManagerConfig['fetchSnapshotPage']>;
    manager: SessionManager;
  } {
    const options = { store: {}, userWebConnection: {}, clonedSessionId };
    const manager = createMobileAgentSessionManager(options as never);
    const reader = configHolder.current?.fetchSnapshotPage;
    if (reader === undefined) {
      throw new Error('createSessionManager did not capture a page reader');
    }
    return { reader, manager };
  }

  it('re-reads an empty first page until the CLI sync of the clone lands', async () => {
    vi.useFakeTimers();
    try {
      fetchPage
        .mockResolvedValueOnce(emptyPage as never)
        .mockResolvedValueOnce(emptyPage as never)
        .mockResolvedValueOnce(syncedPage as never);
      const { reader: fetchSnapshotPage } = setup(SESSION_ID);

      const result = fetchSnapshotPage(SESSION_ID, {});
      await vi.advanceTimersByTimeAsync(2000);

      await expect(result).resolves.toBe(syncedPage);
      expect(fetchPage).toHaveBeenCalledTimes(3);

      // A later replay (reconnect) reads once, even when empty.
      fetchPage.mockResolvedValueOnce(emptyPage as never);
      await expect(fetchSnapshotPage(SESSION_ID, {})).resolves.toBe(emptyPage);
      expect(fetchPage).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops re-reading after the spawned budget and keeps the empty page', async () => {
    vi.useFakeTimers();
    try {
      fetchPage.mockResolvedValue(emptyPage as never);
      const { reader: fetchSnapshotPage } = setup(SESSION_ID);

      const result = fetchSnapshotPage(SESSION_ID, {});
      await vi.advanceTimersByTimeAsync(SPAWNED_NOT_FOUND_MAX_ATTEMPTS * 1000);

      await expect(result).resolves.toBe(emptyPage);
      expect(fetchPage).toHaveBeenCalledTimes(SPAWNED_NOT_FOUND_MAX_ATTEMPTS + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops re-reading an empty first page once the manager is destroyed', async () => {
    vi.useFakeTimers();
    try {
      fetchPage.mockResolvedValue(emptyPage as never);
      const { reader, manager } = setup(SESSION_ID);

      const result = reader(SESSION_ID, {});
      // The first delay elapses, so the loop is on its second read.
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetchPage).toHaveBeenCalledTimes(2);

      manager.destroy();
      await vi.advanceTimersByTimeAsync(SPAWNED_NOT_FOUND_MAX_ATTEMPTS * 1000);

      await expect(result).resolves.toBe(emptyPage);
      expect(fetchPage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends the wait as soon as the manager is destroyed mid-delay', async () => {
    vi.useFakeTimers();
    try {
      fetchPage.mockResolvedValue(emptyPage as never);
      const { reader, manager } = setup(SESSION_ID);

      const result = reader(SESSION_ID, {});
      await vi.advanceTimersByTimeAsync(250);
      manager.destroy();

      // The read settles on the abort instead of at the end of the delay.
      await expect(result).resolves.toBe(emptyPage);
      expect(fetchPage).toHaveBeenCalledTimes(1);
      // No timer from the abandoned budget is left to fire a request.
      await vi.advanceTimersByTimeAsync(SPAWNED_NOT_FOUND_MAX_ATTEMPTS * 1000);
      expect(fetchPage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads an ordinary session, a child, and an older page once', async () => {
    fetchPage.mockResolvedValue(emptyPage as never);
    await setup().reader(SESSION_ID, {});
    const cloned = setup(SESSION_ID).reader;
    await cloned('ses_child' as KiloSessionId, {});
    await cloned(SESSION_ID, { cursor: 'older' });

    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('forwards the SDK-supplied signal to the page read', async () => {
    fetchPage.mockResolvedValueOnce(emptyPage as never);
    const controller = new AbortController();
    const { reader: fetchSnapshotPage } = setup();

    await fetchSnapshotPage('ses_other' as KiloSessionId, { signal: controller.signal });

    expect(fetchPage).toHaveBeenCalledWith('ses_other', { signal: controller.signal });
  });

  it('passes the read-scope signal on cloned first-page reads and aborts them on destroy', async () => {
    let resolveFirst: (value: SessionSnapshotPageOutcome) => void = () => {
      throw new Error('resolveFirst called before assignment');
    };
    fetchPage.mockImplementationOnce(
      () =>
        new Promise<SessionSnapshotPageOutcome>(resolve => {
          resolveFirst = resolve;
        })
    );
    const { reader, manager } = setup(SESSION_ID);

    const result = reader(SESSION_ID, {});
    const firstOptions = fetchPage.mock.calls[0]?.[1];
    expect(firstOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(firstOptions?.signal?.aborted).toBe(false);

    manager.destroy();
    expect(firstOptions?.signal?.aborted).toBe(true);

    resolveFirst(emptyPage as never);
    await expect(result).resolves.toBe(emptyPage);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('cuts the cloned first-page retry wait short when the SDK signal aborts', async () => {
    vi.useFakeTimers();
    try {
      fetchPage.mockResolvedValue(emptyPage as never);
      const controller = new AbortController();
      const { reader: fetchSnapshotPage } = setup(SESSION_ID);

      const result = fetchSnapshotPage(SESSION_ID, { signal: controller.signal });
      const firstSignal = fetchPage.mock.calls[0]?.[1]?.signal;
      expect(firstSignal).toBeInstanceOf(AbortSignal);
      expect(firstSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(250);
      controller.abort();

      await expect(result).resolves.toBe(emptyPage);
      expect(firstSignal?.aborted).toBe(true);
      expect(fetchPage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(SPAWNED_NOT_FOUND_MAX_ATTEMPTS * 1000);
      expect(fetchPage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts cloned first-page reads on destroy even with an SDK signal', async () => {
    let resolveFirst: (value: SessionSnapshotPageOutcome) => void = () => {
      throw new Error('resolveFirst called before assignment');
    };
    fetchPage.mockImplementationOnce(
      () =>
        new Promise<SessionSnapshotPageOutcome>(resolve => {
          resolveFirst = resolve;
        })
    );
    const controller = new AbortController();
    const { reader, manager } = setup(SESSION_ID);

    const result = reader(SESSION_ID, { signal: controller.signal });
    const firstSignal = fetchPage.mock.calls[0]?.[1]?.signal;
    expect(firstSignal).toBeInstanceOf(AbortSignal);
    expect(firstSignal?.aborted).toBe(false);

    manager.destroy();
    expect(firstSignal?.aborted).toBe(true);

    resolveFirst(emptyPage as never);
    await expect(result).resolves.toBe(emptyPage);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });
});

describe('createMobileAgentSessionManager fetchSnapshot', () => {
  const readPage = vi.mocked(readMobileSessionSnapshotPage);

  function pageWith(info: SessionInfo): Extract<SessionSnapshotPageOutcome, { kind: 'success' }> {
    return {
      kind: 'success',
      info,
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    };
  }

  beforeEach(() => {
    configHolder.current = null;
    mockCreateSessionManager.mockClear();
    getSessionQuery.mockReset();
    getWithRuntimeStateQuery.mockReset();
    readPage.mockReset();
  });

  function setup(): NonNullable<SessionManagerConfig['fetchSnapshot']> {
    const options = { store: {}, userWebConnection: {} };
    createMobileAgentSessionManager(options as never);
    const reader = configHolder.current?.fetchSnapshot;
    if (reader === undefined) {
      throw new Error('createSessionManager did not capture a snapshot reader');
    }
    return reader;
  }

  it('reads one page and takes the parent id from it, without a session query', async () => {
    readPage.mockResolvedValueOnce({
      parentSessionId: 'ses_parent_from_page_0000000001',
      outcome: pageWith({ id: SESSION_ID }),
    });

    await expect(setup()(SESSION_ID)).resolves.toMatchObject({
      info: { id: SESSION_ID, parentID: 'ses_parent_from_page_0000000001' },
    });
    expect(readPage).toHaveBeenCalledTimes(1);
    expect(readPage).toHaveBeenCalledWith(SESSION_ID, { signal: expect.any(AbortSignal) });
    expect(getSessionQuery).not.toHaveBeenCalled();
  });

  it('keeps a root session root without a session query', async () => {
    readPage.mockResolvedValueOnce({
      parentSessionId: null,
      outcome: pageWith({ id: SESSION_ID }),
    });

    await expect(setup()(SESSION_ID)).resolves.toMatchObject({ info: { id: SESSION_ID } });
    expect(getSessionQuery).not.toHaveBeenCalled();
  });

  it('falls back to the session query when the page payload cannot answer the parent', async () => {
    readPage.mockResolvedValueOnce({
      parentSessionId: undefined,
      outcome: pageWith({ id: SESSION_ID }),
    });
    getSessionQuery.mockResolvedValue({ parent_session_id: 'ses_parent_from_query_00000001' });

    await expect(setup()(SESSION_ID)).resolves.toMatchObject({
      info: { id: SESSION_ID, parentID: 'ses_parent_from_query_00000001' },
    });
    expect(readPage).toHaveBeenCalledTimes(1);
    expect(getSessionQuery).toHaveBeenCalledWith({ session_id: SESSION_ID });
  });
});
