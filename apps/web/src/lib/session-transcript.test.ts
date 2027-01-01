import { decodeJwt } from 'jose';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
} from './bounded-service-fetch';
import { v2SnapshotToLogEntries } from './code-reviews/session-log';
import { fetchCloudAgentSessionHistory } from './cloud-agent-session-history';
import { fetchSessionMessagesPage, fetchSessionSnapshot } from './session-ingest-client';
import {
  fetchSessionIngestHistory,
  fetchSessionTranscript,
  readSessionTranscriptForDisplay,
} from './session-transcript';
import { describeTranscriptFailure } from './transcript-read-failure';

jest.mock('./session-ingest-client', () => ({
  fetchSessionSnapshot: jest.fn(),
  fetchSessionMessagesPage: jest.fn(),
}));
jest.mock('./cloud-agent-session-history', () => ({
  fetchCloudAgentSessionHistory: jest.fn(),
}));
jest.mock('./web-config.server', () => ({ SESSION_SYNC_WORKER_URL: 'https://sync.test' }));

const session = {
  sessionId: 'ses_transcript',
  userId: 'oauth/test:transcript-owner',
  organizationId: '00000000-0000-4000-8000-000000000001',
  version: 2,
};
const path = `/v1/sessions/${session.sessionId}`;
const fetchMock = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const revision = 1;
const position = 4;
const entity = (kind: string, id: string, value: unknown) => ({ kind, id, revision, value });

function mockSnapshot(entities: ReturnType<typeof entity>[]) {
  const state = { version: 1, sessionID: session.sessionId, revision, position };
  fetchMock
    .mockResolvedValueOnce(Response.json({ ...state, deleted: false }))
    .mockResolvedValueOnce(
      Response.json({
        ...state,
        next: null,
        entities: [
          entity('session', session.sessionId, {
            id: session.sessionId,
            origin: { directory: '/workspace' },
            title: 'Transcript',
            time: { created: 1, updated: 2 },
          }),
          ...entities,
        ],
      })
    );
}

function readCredential(call: number) {
  const authorization = new Headers(fetchMock.mock.calls[call]?.[1]?.headers).get('Authorization');
  expect(authorization).toMatch(/^SessionTranscript /);
  return decodeJwt(authorization?.split(' ')[1] ?? '');
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(global, 'fetch').mockImplementation(fetchMock);
});

afterEach(() => jest.restoreAllMocks());

it('reconstructs ordered sync-only messages and reports incomplete messages', async () => {
  const part = (ordinal: number, text: string) =>
    entity('message-part', `msg_assistant/${ordinal}`, {
      messageID: 'msg_assistant',
      ordinal,
      position: 3,
      part: { type: 'text', text },
    });
  mockSnapshot([
    entity('message', 'msg_assistant', {
      seq: 1,
      message: { id: 'msg_assistant', type: 'assistant', time: { created: 2 } },
      parts: { count: 2, through: position },
    }),
    part(10, 'second'),
    part(2, 'first'),
    entity('message', 'msg_incomplete', {
      seq: 2,
      message: { id: 'msg_incomplete', type: 'assistant', time: { created: 3 } },
    }),
  ]);

  const transcript = await fetchSessionTranscript(session);
  expect(transcript).toMatchObject({
    source: 'sync',
    incompleteMessageCount: 1,
    messages: [
      {
        parts: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second' },
        ],
      },
    ],
  });
  if (!transcript || transcript.source !== 'sync') throw new Error('Expected a sync transcript');
  expect(v2SnapshotToLogEntries(transcript).at(-1)).toMatchObject({
    eventType: 'status',
    message: 'Transcript incomplete: 1 message has missing content.',
  });
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
    `https://sync.test${path}`,
    `https://sync.test${path}/entities?revision=1&limit=100`,
  ]);
  expect(readCredential(0)).toMatchObject({
    sub: session.userId,
    aud: 'session-sync:transcript',
    sessionID: session.sessionId,
    organizationID: session.organizationId,
  });
  expect(fetchSessionSnapshot).not.toHaveBeenCalled();
});

it.each([
  ['staging', 'production', 'production'],
  ['staging', 'development', 'production'],
  ['production', 'development', 'production'],
  ['preview', 'development', 'production'],
  ['test', 'production', 'production'],
  [undefined, 'development', 'development'],
] as const)(
  'sets the Worker environment claim for target %s and NODE_ENV %s',
  async (target, node, env) => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_TARGET_ENV: target,
      NODE_ENV: node,
    });
    mockSnapshot([]);

    await fetchSessionTranscript(session);

    expect(readCredential(0).env).toBe(env);
  }
);

const attachmentHash = 'a'.repeat(64);
const attachmentURI = `media:${attachmentHash}`;

function mockAttachment() {
  mockSnapshot([
    entity('message', 'msg_user', {
      seq: 1,
      message: {
        id: 'msg_user',
        type: 'user',
        time: { created: 2 },
        files: [{ mime: 'image/png', uri: attachmentURI, source: { type: 'inline' } }],
      },
    }),
    entity('asset', 'asset_image', {
      entity: { kind: 'message', id: 'msg_user' },
      pointer: '/message/files/0',
      reference: attachmentURI,
      mime: 'image/png',
      blob: { hash: attachmentHash, bytes: 3 },
    }),
  ]);
}

it('reads an attachment and gives later requests a fresh one-minute credential', async () => {
  const originalTime = Date.now();
  const now = jest.spyOn(Date, 'now').mockReturnValue(originalTime);
  mockAttachment();
  fetchMock.mockResolvedValueOnce(new Response('png'));
  jest.spyOn(global, 'fetch').mockImplementation(async (...args) => {
    const response = await fetchMock(...args);
    if (String(args[0]).includes('/entities?')) {
      now.mockReturnValue(originalTime + 61_000);
    }
    return response;
  });

  await expect(fetchSessionTranscript(session)).resolves.toMatchObject({
    messages: [{ parts: [{ type: 'text' }, { type: 'file', url: 'data:image/png;base64,cG5n' }] }],
  });
  expect(String(fetchMock.mock.calls[2]?.[0])).toBe(
    `https://sync.test${path}/blobs/${attachmentHash}`
  );
  const iat = Math.floor((originalTime + 61_000) / 1000);
  expect(readCredential(2)).toMatchObject({ iat, exp: iat + 60 });
});

it('reports an unbound attachment as an incomplete message instead of rejecting', async () => {
  const unboundURI = `media:${'b'.repeat(64)}`;
  // The message is stored without its asset mapping, so this reference can never resolve.
  mockSnapshot([
    entity('message', 'msg_unbound', {
      seq: 1,
      message: {
        id: 'msg_unbound',
        type: 'user',
        time: { created: 2 },
        text: 'Summarize this screenshot',
        files: [{ mime: 'image/png', uri: unboundURI, source: { type: 'inline' } }],
      },
    }),
  ]);

  await expect(fetchSessionTranscript(session)).resolves.toMatchObject({
    source: 'sync',
    incompleteMessageCount: 1,
    messages: [{ parts: [{ type: 'text', text: 'Summarize this screenshot' }] }],
  });
  // No bytes were requested, because no authorization could bind this reference.
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
    `https://sync.test${path}`,
    `https://sync.test${path}/entities?revision=1&limit=100`,
  ]);
});

const entityBlobHash = 'c'.repeat(64);
const entityBlobBytes = new TextEncoder().encode(
  JSON.stringify({
    seq: 1,
    message: {
      id: 'msg_entity_blob',
      type: 'user',
      time: { created: 2 },
      text: 'entity blob text',
    },
  })
);

function mockEntityBlobSnapshot(response: Response, advertisedBytes: number) {
  const state = { version: 1, sessionID: session.sessionId, revision, position };
  fetchMock
    .mockResolvedValueOnce(Response.json({ ...state, deleted: false }))
    .mockResolvedValueOnce(
      Response.json({
        ...state,
        next: null,
        entities: [
          entity('session', session.sessionId, {
            id: session.sessionId,
            origin: { directory: '/workspace' },
            title: 'Transcript',
            time: { created: 1, updated: 2 },
          }),
          {
            kind: 'message',
            id: 'msg_entity_blob',
            revision,
            blob: { hash: entityBlobHash, bytes: advertisedBytes },
          },
        ],
      })
    )
    .mockResolvedValueOnce(response);
}

it('reads an exact-size entity JSON blob', async () => {
  mockEntityBlobSnapshot(new Response(entityBlobBytes), entityBlobBytes.byteLength);

  await expect(fetchSessionTranscript(session)).resolves.toMatchObject({
    source: 'sync',
    messages: [{ parts: [{ type: 'text', text: 'entity blob text' }] }],
  });
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(
    `https://sync.test${path}/blobs/${entityBlobHash}`
  );
});

it('rejects an entity JSON blob without a response body', async () => {
  mockEntityBlobSnapshot(new Response(null, { status: 200 }), entityBlobBytes.byteLength);

  await expect(fetchSessionTranscript(session)).rejects.toMatchObject({
    code: 'blob_hash_mismatch',
    message: 'Session sync entity blob is missing a response body',
  });
});

it('rejects an entity JSON blob that exceeds its advertised size', async () => {
  mockEntityBlobSnapshot(new Response(entityBlobBytes), entityBlobBytes.byteLength - 1);

  await expect(fetchSessionTranscript(session)).rejects.toMatchObject({
    code: 'blob_hash_mismatch',
    message: 'Session sync entity blob exceeds its advertised size',
  });
});

it('rejects an entity JSON blob shorter than its advertised size', async () => {
  mockEntityBlobSnapshot(new Response(entityBlobBytes), entityBlobBytes.byteLength + 1);

  await expect(fetchSessionTranscript(session)).rejects.toMatchObject({
    code: 'blob_hash_mismatch',
    message: 'Session sync entity blob does not match its advertised size',
  });
});

it('rejects invalid UTF-8 in an entity JSON blob', async () => {
  mockEntityBlobSnapshot(new Response(new Uint8Array([0xff])), 1);

  await expect(fetchSessionTranscript(session)).rejects.toThrow(/encoded data|UTF-8/i);
});

it('preserves a non-OK entity JSON blob error instead of reading its body as JSON', async () => {
  mockEntityBlobSnapshot(
    Response.json({ error: { code: 'blob_forbidden' } }, { status: 403 }),
    entityBlobBytes.byteLength
  );

  await expect(fetchSessionTranscript(session)).rejects.toMatchObject({
    code: 'blob_forbidden',
  });
});

it.each([
  ['under', () => new Response('pn'), { code: 'blob_hash_mismatch' }],
  [
    'over',
    () => new Response('png!'),
    { message: 'Session sync attachment exceeds its advertised size' },
  ],
  [
    'failed',
    () => Response.json({ error: { code: 'blob_forbidden' } }, { status: 403 }),
    { code: 'blob_forbidden' },
  ],
])('rejects %s attachment responses', async (_label, response, error) => {
  mockAttachment();
  fetchMock.mockResolvedValueOnce(response());

  await expect(fetchSessionTranscript(session)).rejects.toMatchObject(error);
  expect(fetchSessionSnapshot).not.toHaveBeenCalled();
});

it.each([0, 1])('uses ingest for session version %i without contacting sync', async version => {
  jest.mocked(fetchSessionSnapshot).mockResolvedValue({ info: {}, messages: [] });
  await expect(fetchSessionTranscript({ ...session, version })).resolves.toEqual({
    source: 'ingest',
    messages: [],
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

it('uses ingest for older Kilo v2 sessions that were never registered with sync', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ error: { code: 'session_not_found' } }, { status: 404 })
  );
  jest.mocked(fetchSessionSnapshot).mockResolvedValue({ info: {}, messages: [] });
  await expect(fetchSessionTranscript(session)).resolves.toEqual({
    source: 'ingest',
    messages: [],
  });
  expect(fetchSessionSnapshot).toHaveBeenCalledWith(session.sessionId, session.userId);
});

it('does not use ingest if the synced session was deleted', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ error: { code: 'session_deleted' } }, { status: 410 })
  );
  await expect(fetchSessionTranscript(session)).resolves.toBeNull();
  expect(fetchSessionSnapshot).not.toHaveBeenCalled();
});

it.each([
  [403, 'forbidden'],
  [503, 'auth_unavailable'],
])('preserves sync errors (%i) without falling back to ingest', async (status, code) => {
  fetchMock.mockResolvedValueOnce(Response.json({ error: { code } }, { status }));
  await expect(fetchSessionTranscript(session)).rejects.toMatchObject({ code });
  expect(fetchSessionSnapshot).not.toHaveBeenCalled();
});

it('reads paged ingest history newest page last, keeping row order', async () => {
  const pageMessage = (id: string) => ({ info: { id }, parts: [] });
  jest
    .mocked(fetchSessionMessagesPage)
    .mockResolvedValueOnce({
      kiloSessionId: session.sessionId,
      history: {
        messages: [pageMessage('msg_newer_a'), pageMessage('msg_newer_b')],
        nextCursor: 'older',
        omittedItemCount: 1,
      },
    } as never)
    .mockResolvedValueOnce({
      kiloSessionId: session.sessionId,
      history: {
        messages: [pageMessage('msg_older')],
        nextCursor: null,
        omittedItemCount: 2,
      },
    } as never);

  await expect(fetchSessionIngestHistory(session.sessionId, session.userId)).resolves.toEqual({
    messages: [pageMessage('msg_older'), pageMessage('msg_newer_a'), pageMessage('msg_newer_b')],
    omittedItemCount: 3,
  });
  expect(fetchSessionMessagesPage).toHaveBeenNthCalledWith(
    1,
    session.sessionId,
    session.userId,
    expect.objectContaining({ limit: 100, budgetMs: expect.any(Number) })
  );
  expect(fetchSessionMessagesPage).toHaveBeenNthCalledWith(
    2,
    session.sessionId,
    session.userId,
    expect.objectContaining({ limit: 100, budgetMs: expect.any(Number), before: 'older' })
  );
});

it('returns null when paged ingest history has no session', async () => {
  jest.mocked(fetchSessionMessagesPage).mockResolvedValue({
    kiloSessionId: session.sessionId,
    history: null,
  } as never);
  await expect(fetchSessionIngestHistory(session.sessionId, session.userId)).resolves.toBeNull();
});

it('rejects a typed paged ingest history failure', async () => {
  jest.mocked(fetchSessionMessagesPage).mockResolvedValue({
    kiloSessionId: session.sessionId,
    history: { kind: 'invalid_data' },
  } as never);
  await expect(fetchSessionIngestHistory(session.sessionId, session.userId)).rejects.toThrow(
    'Session Ingest history read failed: invalid_data'
  );
});

it('replays a typed retryable page failure once', async () => {
  const pageMessage = { info: { id: 'msg_recovered' }, parts: [] };
  jest
    .mocked(fetchSessionMessagesPage)
    .mockResolvedValueOnce({
      kiloSessionId: session.sessionId,
      history: { kind: 'retryable_failure', phase: 'message_scan' },
    } as never)
    .mockResolvedValueOnce({
      kiloSessionId: session.sessionId,
      history: { messages: [pageMessage], nextCursor: null, omittedItemCount: 0 },
    } as never);

  await expect(fetchSessionIngestHistory(session.sessionId, session.userId)).resolves.toEqual({
    messages: [pageMessage],
    omittedItemCount: 0,
  });
  expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(2);
  expect(fetchSessionMessagesPage).toHaveBeenNthCalledWith(
    2,
    session.sessionId,
    session.userId,
    expect.objectContaining({ limit: 50 })
  );
});

it('keeps a page at two reads when a thrown read was already replayed', async () => {
  jest
    .mocked(fetchSessionMessagesPage)
    .mockRejectedValueOnce(
      new Error('Session ingest messages page failed: 503 Service Unavailable')
    )
    .mockResolvedValueOnce({
      kiloSessionId: session.sessionId,
      history: { kind: 'retryable_failure', phase: 'message_scan' },
    } as never)
    .mockResolvedValueOnce({
      kiloSessionId: session.sessionId,
      history: {
        messages: [{ info: { id: 'msg_third_read' }, parts: [] }],
        nextCursor: null,
        omittedItemCount: 0,
      },
    } as never);

  await expect(fetchSessionIngestHistory(session.sessionId, session.userId)).rejects.toThrow(
    'Session Ingest history read failed: retryable_failure'
  );
  expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(2);
});

it('reports a missing mirror separately from a deleted session', async () => {
  fetchMock
    .mockResolvedValueOnce(
      Response.json({
        version: 1,
        sessionID: session.sessionId,
        revision,
        position,
        deleted: false,
      })
    )
    .mockResolvedValueOnce(
      Response.json({
        version: 1,
        sessionID: session.sessionId,
        revision,
        position,
        next: null,
        entities: [],
      })
    );

  await expect(fetchSessionTranscript(session)).resolves.toEqual({ source: 'missing' });
  expect(fetchSessionSnapshot).not.toHaveBeenCalled();
});

it('reports an unknown ingest session as missing, not deleted', async () => {
  jest.mocked(fetchSessionSnapshot).mockResolvedValue(null);

  await expect(fetchSessionTranscript({ ...session, version: 0 })).resolves.toEqual({
    source: 'missing',
  });
});

it('rejects when a paged ingest read loses the session mid-pagination', async () => {
  jest
    .mocked(fetchSessionMessagesPage)
    .mockResolvedValueOnce({
      kiloSessionId: session.sessionId,
      history: {
        messages: [{ info: { id: 'msg_newer' }, parts: [] }],
        nextCursor: 'older',
        omittedItemCount: 0,
      },
    } as never)
    .mockResolvedValueOnce({
      kiloSessionId: session.sessionId,
      history: null,
    } as never);

  await expect(fetchSessionIngestHistory(session.sessionId, session.userId)).rejects.toThrow(
    'Session Ingest history disappeared mid-read'
  );
});

describe('readSessionTranscriptForDisplay', () => {
  const readSession = { ...session, cloudAgentSessionId: `workspace_${'a'.repeat(36)}` };
  const message = {
    info: { id: 'msg_from_fallback', role: 'assistant', time: { created: 2 } },
    parts: [{ id: 'part_from_fallback', type: 'text', text: 'From a fallback mirror' }],
  };

  it('reads synced messages without contacting another mirror', async () => {
    mockSnapshot([
      entity('message', 'msg_sync', {
        seq: 1,
        message: { id: 'msg_sync', type: 'assistant', time: { created: 2 } },
        parts: { count: 1, through: position },
      }),
      entity('message-part', 'msg_sync/0', {
        messageID: 'msg_sync',
        ordinal: 0,
        position,
        part: { type: 'text', text: 'From sync' },
      }),
    ]);

    await expect(readSessionTranscriptForDisplay(readSession)).resolves.toMatchObject({
      source: 'sync',
      messages: [{ parts: [{ type: 'text', text: 'From sync' }] }],
      failures: [],
    });
    expect(fetchCloudAgentSessionHistory).not.toHaveBeenCalled();
    expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('reads the Cloud Agent DO when the synced entity has no messages', async () => {
    mockSnapshot([]);
    jest.mocked(fetchCloudAgentSessionHistory).mockResolvedValue({
      messages: [message],
      omittedItemCount: 0,
    } as never);

    const read = await readSessionTranscriptForDisplay(readSession);

    expect(read).toMatchObject({
      source: 'cloud-agent',
      messages: [message],
      incompleteMessageCount: 0,
    });
    expect(read.failures.map(failure => failure.source)).toEqual([]);
    expect(fetchCloudAgentSessionHistory).toHaveBeenCalledWith({
      ownerUserId: readSession.userId,
      organizationId: readSession.organizationId,
      cloudAgentSessionId: readSession.cloudAgentSessionId,
      kiloSessionId: readSession.sessionId,
    });
    expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('reads the paged ingest history when the export snapshot is empty', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: { code: 'session_not_found' } }, { status: 404 })
    );
    jest.mocked(fetchSessionSnapshot).mockResolvedValue({ info: {}, messages: [] });
    jest
      .mocked(fetchCloudAgentSessionHistory)
      .mockResolvedValue({ messages: [], omittedItemCount: 0 } as never);
    jest.mocked(fetchSessionMessagesPage).mockResolvedValue({
      kiloSessionId: session.sessionId,
      history: { messages: [message], nextCursor: null, omittedItemCount: 1 },
    } as never);

    const read = await readSessionTranscriptForDisplay(readSession);

    expect(read).toMatchObject({
      source: 'ingest-history',
      messages: [message],
      incompleteMessageCount: 1,
    });
    expect(read.failures.map(failure => failure.source)).toEqual([]);
    expect(fetchCloudAgentSessionHistory).toHaveBeenCalled();
    expect(fetchSessionMessagesPage).toHaveBeenCalledWith(
      session.sessionId,
      session.userId,
      expect.objectContaining({ limit: 100 })
    );
  });

  it('continues past a Cloud Agent answer with omissions and no messages', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: { code: 'session_not_found' } }, { status: 404 })
    );
    jest.mocked(fetchSessionSnapshot).mockResolvedValue({ info: {}, messages: [] });
    jest.mocked(fetchCloudAgentSessionHistory).mockResolvedValue({
      messages: [],
      omittedItemCount: 2,
    } as never);
    jest.mocked(fetchSessionMessagesPage).mockResolvedValue({
      kiloSessionId: session.sessionId,
      history: { messages: [message], nextCursor: null, omittedItemCount: 3 },
    } as never);

    const read = await readSessionTranscriptForDisplay(readSession);

    expect(read).toMatchObject({
      source: 'ingest-history',
      messages: [message],
      incompleteMessageCount: 3,
    });
    expect(read.failures.map(failure => failure.source)).toEqual([]);
    expect(fetchCloudAgentSessionHistory).toHaveBeenCalled();
    expect(fetchSessionMessagesPage).toHaveBeenCalled();
  });

  it('keeps the largest omitted count when no mirror has messages', async () => {
    mockSnapshot([
      entity('message', 'msg_incomplete', {
        seq: 1,
        message: { id: 'msg_incomplete', type: 'assistant', time: { created: 3 } },
      }),
    ]);
    jest.mocked(fetchCloudAgentSessionHistory).mockResolvedValue({
      messages: [],
      omittedItemCount: 3,
    } as never);
    jest.mocked(fetchSessionMessagesPage).mockResolvedValue({
      kiloSessionId: session.sessionId,
      history: { messages: [], nextCursor: null, omittedItemCount: 2 },
    } as never);

    const read = await readSessionTranscriptForDisplay(readSession);

    expect(read).toMatchObject({
      messages: [],
      incompleteMessageCount: 3,
      source: 'empty',
    });
    expect(read.failures.map(failure => failure.source)).toEqual([]);
  });

  it('keeps a deleted session empty without reading another mirror', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: { code: 'session_deleted' } }, { status: 410 })
    );

    await expect(readSessionTranscriptForDisplay(readSession)).resolves.toMatchObject({
      messages: [],
      source: 'empty',
      failures: [],
    });
    expect(fetchSessionSnapshot).not.toHaveBeenCalled();
    expect(fetchCloudAgentSessionHistory).not.toHaveBeenCalled();
    expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('reports mirror failures when every mirror is empty', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: { code: 'session_not_found' } }, { status: 404 })
    );
    jest.mocked(fetchSessionSnapshot).mockRejectedValue(new Error('export unavailable'));
    jest.mocked(fetchCloudAgentSessionHistory).mockRejectedValue(new Error('DO unavailable'));
    jest.mocked(fetchSessionMessagesPage).mockResolvedValue({
      kiloSessionId: session.sessionId,
      history: null,
    } as never);

    const read = await readSessionTranscriptForDisplay(readSession);

    expect(read).toMatchObject({
      messages: [],
      incompleteMessageCount: 0,
      source: 'empty',
    });
    expect(read.failures.map(failure => failure.source)).toEqual(['transcript', 'cloud-agent']);
  });

  it('keeps the omitted count when every mirror fails or reports omissions only', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: { code: 'session_not_found' } }, { status: 404 })
    );
    jest.mocked(fetchSessionSnapshot).mockRejectedValue(new Error('export unavailable'));
    jest.mocked(fetchCloudAgentSessionHistory).mockResolvedValue({
      messages: [],
      omittedItemCount: 4,
    } as never);
    jest
      .mocked(fetchSessionMessagesPage)
      .mockResolvedValue({ kiloSessionId: session.sessionId, history: null } as never);

    const read = await readSessionTranscriptForDisplay(readSession);

    expect(read).toMatchObject({
      messages: [],
      incompleteMessageCount: 4,
      source: 'empty',
    });
    expect(read.failures.map(failure => failure.source)).toEqual(['transcript']);
  });
});

describe('Session Sync upstream deadline', () => {
  const encoder = new TextEncoder();
  // Captured before the describe installs fake timers: WebCrypto signing settles
  // through a real event-loop turn, so the flush below must yield to the real
  // loop as well as to drained microtasks.
  const realSetTimeout = setTimeout;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function stalledResponse(init?: ResponseInit, firstChunk?: string) {
    const cancel = jest.fn(async () => undefined);
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (firstChunk !== undefined && !sent) {
          sent = true;
          controller.enqueue(encoder.encode(firstChunk));
        }
      },
      cancel,
    });
    return { response: new Response(stream, init), cancel };
  }

  function track<T>(promise: Promise<T>) {
    const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
    void promise.then(
      value => {
        state.settled = true;
        state.value = value;
      },
      error => {
        state.settled = true;
        state.error = error;
      }
    );
    return state;
  }

  async function flushMicrotasks() {
    // WebCrypto signing settles on the event loop rather than in a microtask.
    // Yield to the real loop (without moving the fake clock) so signing cannot
    // race the deadline assertions below.
    for (let index = 0; index < 10; index += 1) {
      for (let microtask = 0; microtask < 10; microtask += 1) await Promise.resolve();
      await new Promise<void>(resolve => realSetTimeout(resolve, 0));
      await jest.advanceTimersByTimeAsync(0);
    }
  }

  it('stops before dispatch when the signing credential stalls past the deadline', async () => {
    const previous = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      jest.fn<Promise<string>, [string, string]>(() => new Promise<string>(() => undefined))
    );
    try {
      const outcome = track(fetchSessionTranscript(session));
      await flushMicrotasks();
      await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
      await flushMicrotasks();
      expect(outcome.settled).toBe(true);
      expect(outcome.error).toBeInstanceOf(ServiceFetchTimeoutError);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = previous;
    }
  });

  it('bounds a Session Sync fetch whose headers stall until the deadline', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined));

    const outcome = track(fetchSessionTranscript(session));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS - 1);
    await flushMicrotasks();
    expect(outcome.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cancels a stalled OK JSON body at the deadline', async () => {
    const { response, cancel } = stalledResponse({ status: 200 }, '{"version":1');
    fetchMock.mockResolvedValueOnce(response);

    const outcome = track(fetchSessionTranscript(session));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(cancel).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cancels a stalled non-OK response body and rejects with the timeout', async () => {
    const { response, cancel } = stalledResponse({ status: 503 }, '{"error":');
    fetchMock.mockResolvedValueOnce(response);

    const outcome = track(fetchSessionTranscript(session));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(cancel).toHaveBeenCalled();
  });

  it('maps a completed non-JSON error body to no sync error code', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Service unavailable', { status: 503 }));

    const outcome = track(fetchSessionTranscript(session));
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(Error);
    expect(outcome.error).toMatchObject({
      message: 'Session sync transcript read failed (503)',
    });
    expect((outcome.error as Error & { code?: string }).code).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cancels a stalled attachment stream at the deadline', async () => {
    mockAttachment();
    const { response, cancel } = stalledResponse({ status: 200 }, 'p');
    fetchMock.mockResolvedValueOnce(response);

    const outcome = track(fetchSessionTranscript(session));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(cancel).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('cancels a stalled entity JSON blob stream at the deadline', async () => {
    const { response, cancel } = stalledResponse({ status: 200 }, '{"seq":');
    mockEntityBlobSnapshot(response, 8);

    const outcome = track(fetchSessionTranscript(session));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(cancel).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('shares one deadline across snapshot pages and cancels a stalled page body', async () => {
    const state = {
      version: 1,
      sessionID: session.sessionId,
      revision,
      position,
      deleted: false,
    };
    const firstPage = {
      version: 1,
      sessionID: session.sessionId,
      revision,
      position,
      next: 'older',
      entities: [entity('instruction-state', 'instr_1', {})],
    };
    const { response: stalled, cancel } = stalledResponse({ status: 200 }, '{"version":1');
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>(resolve => {
          setTimeout(resolve, 3_000);
        });
        return Response.json(state);
      }
      if (calls === 2) {
        await new Promise<void>(resolve => {
          setTimeout(resolve, 3_000);
        });
        return Response.json(firstPage);
      }
      return stalled;
    });

    const outcome = track(fetchSessionTranscript(session));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(3_000);
    await flushMicrotasks();
    expect(outcome.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(3_000);
    await flushMicrotasks();
    expect(outcome.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1_999);
    await flushMicrotasks();
    expect(outcome.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(cancel).toHaveBeenCalled();
    expect(calls).toBe(3);
  });

  function mockStalledSiblingAfterBlobError(code: string, status: number) {
    const firstHash = 'a'.repeat(64);
    const secondHash = 'b'.repeat(64);
    const state = { version: 1, sessionID: session.sessionId, revision, position };
    fetchMock.mockImplementation(async input => {
      const url = String(input);
      if (url === `https://sync.test${path}`) {
        return Response.json({ ...state, deleted: false });
      }
      if (url.startsWith(`https://sync.test${path}/entities?`)) {
        return Response.json({
          ...state,
          next: null,
          entities: [
            {
              kind: 'message',
              id: 'msg_before_stall',
              revision,
              blob: { hash: firstHash, bytes: 2 },
            },
            {
              kind: 'message',
              id: 'msg_after_stall',
              revision,
              blob: { hash: secondHash, bytes: 2 },
            },
          ],
        });
      }
      if (url === `https://sync.test${path}/blobs/${firstHash}`) {
        return Response.json({ error: { code } }, { status });
      }
      return new Promise<Response>(() => undefined);
    });
  }

  it('keeps a deleted session tombstone past a stalled sibling read', async () => {
    const readSession = { ...session, cloudAgentSessionId: `workspace_${'a'.repeat(36)}` };
    mockStalledSiblingAfterBlobError('session_deleted', 410);

    const outcome = track(readSessionTranscriptForDisplay(readSession));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    await flushMicrotasks();

    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({ messages: [], source: 'empty', failures: [] });
    expect(fetchCloudAgentSessionHistory).not.toHaveBeenCalled();
    expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('preserves a coded sync error recorded before a sibling stalls to the deadline', async () => {
    mockStalledSiblingAfterBlobError('blob_forbidden', 403);

    const outcome = track(fetchSessionTranscript(session));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    await flushMicrotasks();

    expect(outcome.settled).toBe(true);
    expect(outcome.error).toMatchObject({ code: 'blob_forbidden' });
    expect(outcome.error).not.toBeInstanceOf(ServiceFetchTimeoutError);
  });

  it('fails over from a stalled Session Sync read to the Cloud Agent mirror', async () => {
    const readSession = { ...session, cloudAgentSessionId: `workspace_${'a'.repeat(36)}` };
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined));
    const fallbackMessage = {
      info: { id: 'msg_from_cloud', role: 'assistant', time: { created: 2 } },
      parts: [{ id: 'part_from_cloud', type: 'text', text: 'Fallback mirror answer' }],
    };
    jest.mocked(fetchCloudAgentSessionHistory).mockResolvedValue({
      messages: [fallbackMessage],
      omittedItemCount: 0,
    } as never);

    const outcome = track(readSessionTranscriptForDisplay(readSession));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    await flushMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({
      source: 'cloud-agent',
      messages: [fallbackMessage],
    });
    expect(outcome.value?.failures.map(failure => failure.source)).toEqual(['transcript']);
    expect(describeTranscriptFailure(outcome.value?.failures[0]?.error)).toBe(
      'the transcript read timed out'
    );
  });
});
