import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type KiloSdkMessageHistory,
  type KiloSdkMessageHistoryPage,
  type KiloSdkStoredMessage,
  type KiloSessionId,
  type SessionSnapshotPageOutcome,
} from '@kilocode/cloud-agent-sdk';
import {
  DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE,
  getSessionMessagesPageInputSchema,
} from '@kilocode/session-ingest-contracts';

const mocks = vi.hoisted(() => ({
  getSessionMessagesPageQuery: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cliSessionsV2: {
      getSessionMessagesPage: { query: mocks.getSessionMessagesPageQuery },
    },
  },
}));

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

async function importAdapter(): Promise<{
  fetchMobileSessionSnapshotPage: (
    kiloSessionId: KiloSessionId,
    options: { cursor?: string; signal?: AbortSignal }
  ) => Promise<SessionSnapshotPageOutcome>;
  readMobileSessionSnapshotPage: (
    kiloSessionId: KiloSessionId,
    options: { cursor?: string; signal?: AbortSignal }
  ) => Promise<{ outcome: SessionSnapshotPageOutcome; parentSessionId?: string | null }>;
}> {
  const adapter = await import('@/components/agents/mobile-session-page-adapter');
  return adapter;
}

describe('fetchMobileSessionSnapshotPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps a successful shared history page to SessionSnapshotPageOutcome success', async () => {
    const message = storedMessage();
    const page = historyPage({
      messages: [message],
      nextCursor: 'opaque-cursor',
      omittedItemCount: 2,
    });
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_123',
      history: page,
      watermarkEventId: 42,
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    const result = await fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), {});

    expect(result).toEqual({
      kind: 'success',
      info: { id: 'ses_123' },
      messages: page.messages,
      nextCursor: 'opaque-cursor',
      omittedItemCount: 2,
      watermarkEventId: 42,
    });
    // No `cursor` was supplied, so the tRPC layer must see only `session_id`
    // and let its input schema default the bounded page size to 50.
    expect(mocks.getSessionMessagesPageQuery).toHaveBeenCalledWith({ session_id: 'ses_123' });
  });

  it('forwards the continuation cursor to the tRPC layer as `cursor`', async () => {
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    await fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), { cursor: 'opaque-cursor' });

    expect(mocks.getSessionMessagesPageQuery).toHaveBeenCalledWith({
      session_id: 'ses_123',
      cursor: 'opaque-cursor',
    });
  });

  it('omits the cursor from the tRPC request when the manager has no continuation', async () => {
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    await fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), { cursor: '' });

    // An empty cursor must not be forwarded; the tRPC schema would reject
    // a non-positive length string anyway, and the manager only sets
    // `nextCursor: null` once the history is fully read.
    expect(mocks.getSessionMessagesPageQuery).toHaveBeenCalledWith({ session_id: 'ses_123' });
  });

  it('forwards the caller signal as query options without leaking it into the input', async () => {
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
    });
    const controller = new AbortController();

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    await fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), {
      cursor: 'opaque-cursor',
      signal: controller.signal,
    });

    expect(mocks.getSessionMessagesPageQuery).toHaveBeenCalledWith(
      { session_id: 'ses_123', cursor: 'opaque-cursor' },
      { signal: controller.signal }
    );
  });

  it('propagates an abort rejection unchanged', async () => {
    const abortError = new DOMException('The operation was aborted.', 'AbortError');
    mocks.getSessionMessagesPageQuery.mockRejectedValueOnce(abortError);
    const controller = new AbortController();
    controller.abort();

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    await expect(
      fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), { signal: controller.signal })
    ).rejects.toBe(abortError);
  });

  it('maps a freshly-created cloud-agent session with no messages (BUG 3, history:null) to an empty success page', async () => {
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_new',
      history: null,
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    await expect(fetchMobileSessionSnapshotPage(kiloSessionId('ses_new'), {})).resolves.toEqual({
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
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_123',
      history,
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    await expect(fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), {})).resolves.toEqual({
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

    // Queue every response up-front so the mock implementation is fully
    // deterministic regardless of which adapter call hits the mock first.
    mocks.getSessionMessagesPageQuery.mockReset();
    for (const history of histories) {
      mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
        kiloSessionId: 'ses_123',
        history,
      });
    }

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    // Two independent adapter calls; the mock queue delivers the matching
    // history to each. `Promise.all` runs them in parallel and the assertion
    // checks the collected results in call order.
    const results = await Promise.all([
      fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), {}),
      fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), {}),
    ]);

    expect(results).toEqual(histories);
  });

  it('sends no limit so the server applies its own page default', async () => {
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    await fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), {});

    expect(mocks.getSessionMessagesPageQuery).toHaveBeenCalledWith({ session_id: 'ses_123' });
  });

  it('defaults the wire limit to the shared page size when only the session id is sent', () => {
    const parsed = getSessionMessagesPageInputSchema.parse({ session_id: 'ses_123' });
    expect(parsed.limit).toBe(DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE);
    expect(parsed.cursor).toBeUndefined();
  });

  it('projects the session goal from the messages page into the snapshot info', async () => {
    const goal = { text: 'Ship p7 objective', status: 'paused' as const };
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
      sessionGoal: goal,
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    const result = await fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), {});

    // The transport replays this `info` as `session.created`, so the goal
    // must be present or the fixed goal section is lost on open/reconnect.
    expect(result).toMatchObject({ kind: 'success', info: { id: 'ses_123', goal } });
  });

  it('carries the goal into an empty (history:null) snapshot page', async () => {
    const goal = { text: 'Ship p7 objective', status: 'paused' as const };
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_empty',
      history: null,
      sessionGoal: goal,
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    const result = await fetchMobileSessionSnapshotPage(kiloSessionId('ses_empty'), {});

    expect(result).toMatchObject({
      kind: 'success',
      info: { id: 'ses_empty', goal },
      messages: [],
    });
  });

  it('carries watermarkEventId through when the web router includes it', async () => {
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
      watermarkEventId: 77,
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    const result = await fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), {});

    expect(result).toMatchObject({ kind: 'success', watermarkEventId: 77 });
  });

  it('omits watermarkEventId from the page when the web router does not include it', async () => {
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_123',
      history: historyPage({ nextCursor: null }),
    });

    const { fetchMobileSessionSnapshotPage } = await importAdapter();
    const result = await fetchMobileSessionSnapshotPage(kiloSessionId('ses_123'), {});

    expect(result).toMatchObject({ kind: 'success' });
    expect((result as Record<string, unknown>).watermarkEventId).toBeUndefined();
  });

  it('returns the parent session id the messages page carried, without folding it into info', async () => {
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_child',
      history: historyPage({ nextCursor: null }),
      parentSessionId: 'ses_parent',
    });

    const { readMobileSessionSnapshotPage } = await importAdapter();
    const { outcome, parentSessionId } = await readMobileSessionSnapshotPage(
      kiloSessionId('ses_child'),
      {}
    );

    expect(parentSessionId).toBe('ses_parent');
    // The transport replays `info` as `session.created`, where a parent id would
    // make the opened session a child of itself in the SDK's bookkeeping.
    expect(outcome).toMatchObject({ kind: 'success', info: { id: 'ses_child' } });
    const replayedInfo = outcome.kind === 'success' ? outcome.info : {};
    expect('parentID' in replayedInfo).toBe(false);
  });

  it('separates an answered root from a payload that cannot answer', async () => {
    const { readMobileSessionSnapshotPage } = await importAdapter();

    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_root',
      history: null,
      parentSessionId: null,
    });
    await expect(readMobileSessionSnapshotPage(kiloSessionId('ses_root'), {})).resolves.toEqual({
      parentSessionId: null,
      outcome: {
        kind: 'success',
        info: { id: 'ses_root' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      },
    });

    // A server that predates the projection cannot answer it: the caller must
    // keep its own fallback rather than read a missing field as "root".
    mocks.getSessionMessagesPageQuery.mockResolvedValueOnce({
      kiloSessionId: 'ses_old_server',
      history: null,
    });
    const olderServer = await readMobileSessionSnapshotPage(kiloSessionId('ses_old_server'), {});
    expect(olderServer.parentSessionId).toBeUndefined();
    expect(olderServer.outcome).toMatchObject({ kind: 'success', info: { id: 'ses_old_server' } });
  });
});
