import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  type KiloSdkMessageHistory,
  type KiloSdkMessageHistoryPage,
  type KiloSdkStoredMessage,
  type KiloSessionId,
  type CloudAgentSessionId,
} from '@kilocode/cloud-agent-sdk';
import type * as SessionPageAdapter from './session-page-adapter';
import type {
  CloudSessionPageRead,
  CloudSessionPageTrpcClient,
  SessionPageTrpcClient,
} from './session-page-adapter';

const mockCaptureException = jest.fn();
jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));

let fetchWebCloudSessionSnapshotPage: typeof SessionPageAdapter.fetchWebCloudSessionSnapshotPage;
let fetchWebSessionSnapshotPage: typeof SessionPageAdapter.fetchWebSessionSnapshotPage;

beforeAll(async () => {
  ({ fetchWebCloudSessionSnapshotPage, fetchWebSessionSnapshotPage } =
    await import('./session-page-adapter'));
});

const unbatched = { context: { skipBatch: true } };

/** Narrow a Cloud Agent read to an accepted page, so the assertions read its fields. */
function successPage(read: CloudSessionPageRead) {
  if (read === null || read.kind !== 'success') throw new Error('Expected a session history page');
  return read;
}

function kiloSessionId(id: string): KiloSessionId {
  return id as KiloSessionId;
}

function storedMessage(
  overrides: {
    id?: string;
    sessionID?: string;
    created?: number;
    text?: string;
  } = {}
): KiloSdkStoredMessage {
  const id = overrides.id ?? 'msg_user_01';
  const sessionID = overrides.sessionID ?? 'ses_123';
  const created = overrides.created ?? 1_761_000_000_100;
  const text = overrides.text ?? 'hello';

  return {
    info: {
      id,
      sessionID,
      role: 'user',
      time: { created },
      agent: 'build',
      model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
    },
    parts: [
      {
        id: `${id}-text`,
        sessionID,
        messageID: id,
        type: 'text',
        text,
      },
    ],
  };
}

function historyPage(
  overrides: Partial<KiloSdkMessageHistoryPage> = {}
): KiloSdkMessageHistoryPage {
  return {
    messages: [],
    nextCursor: null,
    omittedItemCount: 0,
    ...overrides,
  };
}

function createClient(
  query: SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']
): SessionPageTrpcClient {
  return {
    cliSessionsV2: {
      getSessionMessagesPage: { query },
    },
  };
}

describe('fetchWebCloudSessionSnapshotPage', () => {
  const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc' as CloudAgentSessionId;
  const page = {
    kind: 'success',
    info: { id: 'ses_12345678901234567890123456' },
    messages: [],
    nextCursor: null,
    omittedItemCount: 0,
    updateCursor: 42,
    totalCostMicrodollars: 350_000,
  };

  function client() {
    const personal = jest.fn<
      CloudSessionPageTrpcClient['cloudAgentNext']['getSessionMessagesPage']['query']
    >(async () => page);
    const organization = jest.fn<
      CloudSessionPageTrpcClient['organizations']['cloudAgentNext']['getSessionMessagesPage']['query']
    >(async () => page);
    const ingest =
      jest.fn<SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']>();
    return {
      trpc: {
        ...createClient(ingest),
        cloudAgentNext: { getSessionMessagesPage: { query: personal } },
        organizations: { cloudAgentNext: { getSessionMessagesPage: { query: organization } } },
      },
      personal,
      organization,
      ingest,
    };
  }

  it('uses only the Cloud Agent personal endpoint for initial and older pages', async () => {
    const fixture = client();
    await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
      page
    );
    await fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, { cursor: 'older' });
    expect(fixture.personal).toHaveBeenNthCalledWith(
      1,
      { sessionId, toolDisplay: 'preview', limit: 100 },
      unbatched
    );
    expect(fixture.personal).toHaveBeenNthCalledWith(
      2,
      { sessionId, toolDisplay: 'preview', cursor: 'older' },
      unbatched
    );
    expect(fixture.organization).not.toHaveBeenCalled();
    expect(fixture.ingest).not.toHaveBeenCalled();
  });

  it.each([undefined, 'org-1'])(
    'requests 100 initial preview messages for scope %s',
    async organizationId => {
      const fixture = client();
      await fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, { organizationId });
      const query = organizationId ? fixture.organization : fixture.personal;
      expect(query.mock.calls).toEqual([
        [
          {
            sessionId,
            toolDisplay: 'preview',
            limit: 100,
            ...(organizationId ? { organizationId } : {}),
          },
          unbatched,
        ],
      ]);
    }
  );

  it.each([undefined, 'org-1'])(
    'preserves explicit initial and older-page limits for scope %s',
    async organizationId => {
      const fixture = client();
      await fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, { organizationId, limit: 7 });
      await fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {
        organizationId,
        cursor: 'older',
        limit: 12,
      });
      const query = organizationId ? fixture.organization : fixture.personal;
      expect(query.mock.calls).toEqual([
        [
          {
            sessionId,
            toolDisplay: 'preview',
            limit: 7,
            ...(organizationId ? { organizationId } : {}),
          },
          unbatched,
        ],
        [
          {
            sessionId,
            toolDisplay: 'preview',
            cursor: 'older',
            limit: 12,
            ...(organizationId ? { organizationId } : {}),
          },
          unbatched,
        ],
      ]);
    }
  );

  it('keeps organization scope on the DO proxy without calling the ingest router', async () => {
    const fixture = client();
    await fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {
      organizationId: 'org-1',
      cursor: 'older',
    });
    expect(fixture.organization).toHaveBeenCalledWith(
      {
        sessionId,
        toolDisplay: 'preview',
        cursor: 'older',
        organizationId: 'org-1',
      },
      unbatched
    );
    expect(fixture.personal).not.toHaveBeenCalled();
    expect(fixture.ingest).not.toHaveBeenCalled();
  });

  it.each([undefined, 'org-1'])(
    'requests 100 initial child preview messages without changing scope %s',
    async organizationId => {
      const fixture = client();
      const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
      const childPage = { ...page, info: { id: childId, parentID: page.info.id } };
      fixture.personal.mockResolvedValue(childPage);
      fixture.organization.mockResolvedValue(childPage);
      await expect(
        fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {
          organizationId,
          kiloSessionId: childId,
        })
      ).resolves.toEqual(childPage);
      const query = organizationId ? fixture.organization : fixture.personal;
      expect(query.mock.calls).toEqual([
        [
          {
            sessionId,
            toolDisplay: 'preview',
            kiloSessionId: childId,
            limit: 100,
            ...(organizationId ? { organizationId } : {}),
          },
          unbatched,
        ],
      ]);
    }
  );

  it.each([undefined, 'org-1'])(
    'forwards a native child selector through the root DO for scope %s',
    async organizationId => {
      const fixture = client();
      const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
      const childPage = { ...page, info: { id: childId, parentID: page.info.id } };
      fixture.personal.mockResolvedValue(childPage);
      fixture.organization.mockResolvedValue(childPage);
      await expect(
        fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {
          organizationId,
          kiloSessionId: childId,
          cursor: 'child-older',
        })
      ).resolves.toEqual(childPage);
      const input = {
        sessionId,
        toolDisplay: 'preview' as const,
        kiloSessionId: childId,
        cursor: 'child-older',
      };
      if (organizationId) {
        expect(fixture.organization).toHaveBeenCalledWith({ ...input, organizationId }, unbatched);
      } else {
        expect(fixture.personal).toHaveBeenCalledWith(input, unbatched);
      }
      expect(fixture.ingest).not.toHaveBeenCalled();
    }
  );

  it('keeps a null page and answers an invalid page with a typed failure', async () => {
    const fixture = client();
    fixture.personal
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...page, updateCursor: 'wrong' });
    await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toBeNull();
    await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual({
      kind: 'invalid_data',
      message: 'Session history is unavailable',
    });
    expect(fixture.ingest).not.toHaveBeenCalled();
  });

  it('answers a page the wire schema rejects with a typed failure instead of a rejection', async () => {
    const fixture = client();
    fixture.organization.mockResolvedValue({ ...page, messages: 'not-an-array' });
    await expect(
      fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, { organizationId: 'org-1' })
    ).resolves.toEqual({ kind: 'invalid_data', message: 'Session history is unavailable' });
    expect(fixture.organization).toHaveBeenCalledTimes(1);
    expect(fixture.personal).not.toHaveBeenCalled();
  });

  it('returns the initial page with its nextCursor in a single request', async () => {
    const fixture = client();
    mockCaptureException.mockClear();
    const first = { ...page, nextCursor: 'older' };
    fixture.personal.mockResolvedValue(first);
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
        first
      );
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
    expect(fixture.personal).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it.each(['v1', 'v2'] as const)(
    'returns the first %s page without chaining cursor requests when it has fewer than two user turns',
    async version => {
      const fixture = client();
      const source =
        version === 'v1'
          ? { version: 'v1' }
          : {
              version: 'v2',
              session: {
                id: page.info.id,
                location: { directory: '/workspace/fixture' },
                time: { created: 1, updated: 2 },
              },
            };
      const message = (id: string, role: 'user' | 'assistant') =>
        version === 'v1'
          ? { info: { id, role }, parts: [] }
          : { message: { id, type: role, time: { created: 1 } } };
      const latest = message('msg_latest', 'assistant');
      const first = {
        ...page,
        source,
        messages: [latest],
        nextCursor: 'one',
        omittedItemCount: 1,
      };
      fixture.personal.mockResolvedValue(first);

      await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
        first
      );
      expect(fixture.personal.mock.calls).toEqual([
        [{ sessionId, toolDisplay: 'preview', limit: 100 }, unbatched],
      ]);
    }
  );

  it('preserves organization and child scope on the initial request with a nextCursor', async () => {
    const fixture = client();
    const childId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const first = { ...page, info: { id: childId }, nextCursor: 'older' };
    fixture.organization.mockResolvedValue(first);
    await expect(
      fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {
        organizationId: 'org-1',
        kiloSessionId: childId,
      })
    ).resolves.toEqual(first);
    expect(fixture.organization).toHaveBeenCalledTimes(1);
    expect(fixture.organization).toHaveBeenCalledWith(
      {
        sessionId,
        kiloSessionId: childId,
        organizationId: 'org-1',
        toolDisplay: 'preview',
        limit: 100,
      },
      unbatched
    );
    expect(fixture.personal).not.toHaveBeenCalled();
  });

  it('does not read an older page when the first page already contains two user messages', async () => {
    const fixture = client();
    const first = {
      ...page,
      messages: [storedMessage({ id: 'msg_user_1' }), storedMessage({ id: 'msg_user_2' })],
      nextCursor: 'older',
    };
    fixture.personal.mockResolvedValue(first);
    await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
      first
    );
    expect(fixture.personal).toHaveBeenCalledTimes(1);
  });

  it('does not serialize the first page when no continuation is needed', async () => {
    const fixture = client();
    const stored = storedMessage({ id: 'msg_tool' });
    const first = {
      ...page,
      messages: [{ ...stored, info: { ...stored.info, role: 'assistant' as const } }],
    };
    fixture.personal.mockResolvedValue(first);
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
        first
      );
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
    expect(fixture.personal).toHaveBeenCalledTimes(1);
  });

  it('does not serialize the first page when it already has two distinct user turns', async () => {
    const fixture = client();
    const first = {
      ...page,
      messages: [storedMessage({ id: 'msg_user_1' }), storedMessage({ id: 'msg_user_2' })],
      nextCursor: 'older',
    };
    fixture.personal.mockResolvedValue(first);
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
        first
      );
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
    expect(fixture.personal).toHaveBeenCalledTimes(1);
  });

  it('returns duplicate user messages in the first page without chaining cursors', async () => {
    const fixture = client();
    const first = {
      ...page,
      messages: [storedMessage({ id: 'msg_user_1' }), storedMessage({ id: 'msg_user_1' })],
      nextCursor: 'older',
    };
    fixture.personal.mockResolvedValue(first);
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      const result = await fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {});
      expect(stringify).not.toHaveBeenCalled();
      expect(result).toEqual(first);
    } finally {
      stringify.mockRestore();
    }
    expect(fixture.personal).toHaveBeenCalledTimes(1);
  });

  it('does not merge history from another session', async () => {
    const fixture = client();
    const first = { ...page, nextCursor: 'older' };
    fixture.personal
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...page, info: { id: 'ses_another' } });
    await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
      first
    );
  });

  it('returns the initial page once even without user messages', async () => {
    const fixture = client();
    const first = { ...page, nextCursor: 'start-older' };
    fixture.personal.mockResolvedValue(first);
    const result = await fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {});
    expect(fixture.personal).toHaveBeenCalledTimes(1);
    expect(successPage(result).nextCursor).toBe('start-older');
  });

  it('keeps a usable partial page and retry cursor without reading again', async () => {
    const fixture = client();
    const first = { ...page, nextCursor: 'retry-here' };
    mockCaptureException.mockClear();
    fixture.personal.mockResolvedValue(first);
    await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
      first
    );
    expect(fixture.personal).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('returns an initial page of any size without loading additional history', async () => {
    const fixture = client();
    const messages = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        info: { id: `${prefix}_${index}`, role: 'assistant' },
        parts: [],
      }));
    const first = { ...page, messages: messages('newer', 160), nextCursor: 'one' };
    fixture.personal.mockResolvedValue(first);
    const result = successPage(await fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {}));
    expect(result.messages).toHaveLength(160);
    expect(result.nextCursor).toBe('one');
    expect(fixture.personal).toHaveBeenCalledTimes(1);
  });

  it('returns a v2 synthetic prompt page with its nextCursor in one request', async () => {
    const fixture = client();
    const source = {
      version: 'v2',
      session: {
        id: page.info.id,
        location: { directory: '/workspace/fixture' },
        time: { created: 1, updated: 2 },
      },
    };
    const message = (id: string, type: 'user' | 'synthetic') => ({
      message: { id, type, time: { created: 1 } },
    });
    const first = {
      ...page,
      source,
      messages: [message('msg_synthetic', 'synthetic')],
      nextCursor: 'one',
    };
    fixture.personal.mockResolvedValue(first);
    const result = successPage(await fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {}));
    expect(result).toEqual(first);
    expect(fixture.personal).toHaveBeenCalledTimes(1);
  });

  it('returns a large initial page without a byte-budget continuation read', async () => {
    const fixture = client();
    const first = { ...page, nextCursor: 'large' };
    fixture.personal.mockResolvedValue(first);
    await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
      first
    );
    expect(fixture.personal).toHaveBeenCalledTimes(1);
  });

  it('returns a repeated-cursor first page without reading again', async () => {
    const fixture = client();
    const first = { ...page, messages: [storedMessage()], nextCursor: 'same' };
    fixture.personal.mockResolvedValue(first);
    await expect(fetchWebCloudSessionSnapshotPage(fixture.trpc, sessionId, {})).resolves.toEqual(
      first
    );
    expect(fixture.personal).toHaveBeenCalledTimes(1);
  });
});

describe('fetchWebSessionSnapshotPage', () => {
  it('returns the first page with its nextCursor in a single request', async () => {
    const history = historyPage({ messages: [storedMessage()], nextCursor: 'older' });
    const query = jest
      .fn<SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']>()
      .mockResolvedValue({ kiloSessionId: 'ses_123', history });
    mockCaptureException.mockClear();
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      await expect(
        fetchWebSessionSnapshotPage(createClient(query), kiloSessionId('ses_123'), {})
      ).resolves.toEqual({ kind: 'success', info: { id: 'ses_123' }, ...history });
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith({ session_id: 'ses_123', limit: 20 }, unbatched);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('stops scanning the first page once two distinct user turns are found', async () => {
    let scannedBeyondThreshold = false;
    const messages = [storedMessage({ id: 'user-2' }), storedMessage({ id: 'user-1' })];
    Object.defineProperty(messages, 2, {
      configurable: true,
      enumerable: true,
      get() {
        scannedBeyondThreshold = true;
        return storedMessage({ id: 'user-0' });
      },
    });
    const query = jest
      .fn<SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']>()
      .mockResolvedValueOnce({
        kiloSessionId: 'ses_123',
        history: historyPage({ messages, nextCursor: 'older' }),
      });
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      await fetchWebSessionSnapshotPage(createClient(query), kiloSessionId('ses_123'), {});
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
    expect(scannedBeyondThreshold).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('returns the first CLI history page without advancing the initial watermark', async () => {
    const latest = storedMessage({ id: 'user-2' });
    const query = jest
      .fn<SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']>()
      .mockResolvedValue({
        kiloSessionId: 'ses_123',
        history: historyPage({
          messages: [latest],
          nextCursor: 'older',
          omittedItemCount: 1,
        }),
        watermarkEventId: 42,
      });
    await expect(
      fetchWebSessionSnapshotPage(createClient(query), kiloSessionId('ses_123'), {})
    ).resolves.toMatchObject({
      messages: [latest],
      nextCursor: 'older',
      omittedItemCount: 1,
      watermarkEventId: 42,
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('forwards the abort signal and stops loading continuation pages once aborted', async () => {
    const controller = new AbortController();
    const first = historyPage({ messages: [storedMessage({ id: 'user-1' })], nextCursor: 'older' });
    const query = jest
      .fn<SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']>()
      .mockImplementationOnce(async (_input, options) => {
        expect(options).toEqual({ ...unbatched, signal: controller.signal });
        controller.abort();
        return { kiloSessionId: 'ses_123', history: first };
      });
    mockCaptureException.mockClear();

    await expect(
      fetchWebSessionSnapshotPage(createClient(query), kiloSessionId('ses_123'), {
        signal: controller.signal,
      })
    ).resolves.toEqual({ kind: 'success', info: { id: 'ses_123' }, ...first });
    expect(query).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('maps a successful shared history page to SessionSnapshotPageOutcome success', async () => {
    const message = storedMessage();
    const page = historyPage({
      messages: [message],
      nextCursor: 'opaque-cursor',
      omittedItemCount: 2,
    });
    const query = jest.fn<
      SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']
    >(async () => ({
      kiloSessionId: 'ses_123',
      history: page,
      watermarkEventId: 42,
    }));

    const result = await fetchWebSessionSnapshotPage(
      createClient(query),
      kiloSessionId('ses_123'),
      {}
    );

    expect(result).toEqual({
      kind: 'success',
      info: { id: 'ses_123' },
      messages: page.messages,
      nextCursor: 'opaque-cursor',
      omittedItemCount: 2,
      watermarkEventId: 42,
    });
    expect(query).toHaveBeenCalledWith({ session_id: 'ses_123', limit: 20 }, unbatched);
  });

  it('forwards the continuation cursor to the tRPC layer as `cursor`', async () => {
    const query = jest.fn<
      SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']
    >(async () => ({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
    }));

    await fetchWebSessionSnapshotPage(createClient(query), kiloSessionId('ses_123'), {
      cursor: 'opaque-cursor',
    });

    expect(query).toHaveBeenCalledWith(
      {
        session_id: 'ses_123',
        cursor: 'opaque-cursor',
      },
      unbatched
    );
  });

  it('omits the cursor from the tRPC request when the manager has no continuation', async () => {
    const query = jest.fn<
      SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']
    >(async () => ({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
    }));

    await fetchWebSessionSnapshotPage(createClient(query), kiloSessionId('ses_123'), {
      cursor: '',
    });

    expect(query).toHaveBeenCalledWith({ session_id: 'ses_123', limit: 20 }, unbatched);
  });

  it('maps a session with no messages (history:null) to an empty success page', async () => {
    const query = jest.fn<
      SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']
    >(async () => ({
      kiloSessionId: 'ses_new',
      history: null,
    }));

    await expect(
      fetchWebSessionSnapshotPage(createClient(query), kiloSessionId('ses_new'), {})
    ).resolves.toEqual({
      kind: 'success',
      info: { id: 'ses_new' },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    });
  });

  it('passes typed retryable_failure through verbatim so the UI can offer Retry', async () => {
    const history: KiloSdkMessageHistory = {
      kind: 'retryable_failure',
      phase: 'page_parts',
    };
    const query = jest.fn<
      SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']
    >(async () => ({
      kiloSessionId: 'ses_123',
      history,
    }));

    await expect(
      fetchWebSessionSnapshotPage(createClient(query), kiloSessionId('ses_123'), {})
    ).resolves.toEqual({
      kind: 'retryable_failure',
      phase: 'page_parts',
    });
  });

  it('passes typed too_large and invalid_data failures through verbatim', async () => {
    const histories: KiloSdkMessageHistory[] = [
      {
        kind: 'too_large',
        maximumBytes: 8 * 1024 * 1024,
        phase: 'message_scan',
      },
      { kind: 'invalid_data' },
    ];
    const query =
      jest.fn<SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']>();
    for (const history of histories) {
      query.mockResolvedValueOnce({
        kiloSessionId: 'ses_123',
        history,
      });
    }
    const client = createClient(query);

    const results = await Promise.all([
      fetchWebSessionSnapshotPage(client, kiloSessionId('ses_123'), {}),
      fetchWebSessionSnapshotPage(client, kiloSessionId('ses_123'), {}),
    ]);

    expect(results).toEqual(histories);
  });

  it('uses 20 messages for the initial read, including the server-prefetch adapter', async () => {
    const query = jest.fn<
      SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']
    >(async () => ({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
    }));

    await fetchWebSessionSnapshotPage(createClient(query), kiloSessionId('ses_123'), {});

    expect(query).toHaveBeenCalledWith({ session_id: 'ses_123', limit: 20 }, unbatched);
  });

  it('carries watermarkEventId through when the web router includes it', async () => {
    const query = jest.fn<
      SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']
    >(async () => ({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
      watermarkEventId: 77,
    }));

    const result = await fetchWebSessionSnapshotPage(
      createClient(query),
      kiloSessionId('ses_123'),
      {}
    );

    expect(result).toMatchObject({ kind: 'success', watermarkEventId: 77 });
  });

  it('omits watermarkEventId from the page when the web router does not include it', async () => {
    const query = jest.fn<
      SessionPageTrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']
    >(async () => ({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
    }));

    const result = await fetchWebSessionSnapshotPage(
      createClient(query),
      kiloSessionId('ses_123'),
      {}
    );

    expect(result).toMatchObject({ kind: 'success' });
    expect((result as Record<string, unknown>).watermarkEventId).toBeUndefined();
  });
});
