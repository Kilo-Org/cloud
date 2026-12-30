import { getWebhookRequestLogs } from './webhook-request-logs';
import { getWorkerRequest } from '@/lib/webhook-agent/webhook-agent-client';
import { fetchSessionMessagesPage, fetchSessionSnapshot } from '@/lib/session-ingest-client';
import { fetchCloudAgentSessionHistory } from '@/lib/cloud-agent-session-history';
import { getBlobContent } from '@/lib/r2/cli-sessions';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { cliSessions, cli_sessions_v2 } from '@kilocode/db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { convertToCloudMessages } from '@/components/cloud-agent-next/legacy-session-types';

let mockSessionSyncWorkerUrl = '';

jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({ getWorkerRequest: jest.fn() }));
jest.mock('@/lib/session-ingest-client', () => ({
  fetchSessionMessagesPage: jest.fn(),
  fetchSessionSnapshot: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-session-history', () => ({
  fetchCloudAgentSessionHistory: jest.fn(),
}));
jest.mock('@/lib/r2/cli-sessions', () => ({ getBlobContent: jest.fn() }));
jest.mock('@/lib/web-config.server', () => ({
  get SESSION_SYNC_WORKER_URL() {
    return mockSessionSyncWorkerUrl;
  },
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
}));
jest.mock('@/components/cloud-agent-next/legacy-session-types', () => {
  const actual = jest.requireActual('@/components/cloud-agent-next/legacy-session-types');
  return { ...actual, convertToCloudMessages: jest.fn(actual.convertToCloudMessages) };
});
const mockLimit = jest.fn();
const mockWhere = jest.fn((_where: SQL) => ({ limit: mockLimit }));
const mockFrom = jest.fn((_table: typeof cliSessions | typeof cli_sessions_v2) => ({
  where: mockWhere,
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: () => ({ from: mockFrom }) },
}));

const requestId = '00000000-0000-4000-8000-000000000001';
const readLogs = () => getWebhookRequestLogs('oauth/owner', undefined, 'trigger', requestId);

beforeEach(() => {
  jest.clearAllMocks();
  mockSessionSyncWorkerUrl = '';
  jest.mocked(getWorkerRequest).mockResolvedValue({
    success: true,
    status: 200,
    data: { id: requestId, processStatus: 'inprogress', cloudAgentSessionId: 'cloud-session' },
  });
  jest.mocked(fetchSessionMessagesPage).mockResolvedValue(null);
  jest.mocked(fetchCloudAgentSessionHistory).mockResolvedValue(null);
  mockLimit.mockResolvedValue([]);
});

it('looks up the request in the supplied trigger namespace', async () => {
  await readLogs();
  expect(getWorkerRequest).toHaveBeenCalledWith('oauth/owner', undefined, 'trigger', requestId);
});

it('returns empty logs without a session lookup for an unstarted request', async () => {
  jest.mocked(getWorkerRequest).mockResolvedValue({
    success: true,
    status: 200,
    data: { id: requestId, processStatus: 'captured', cloudAgentSessionId: null },
  });
  expect(await readLogs()).toEqual({
    logs: [],
    transcript: null,
    processStatus: 'captured',
    logsReady: false,
  });
  expect(mockFrom).not.toHaveBeenCalled();
});

it.each([404, 500])('surfaces worker failure %s without session access', async status => {
  jest.mocked(getWorkerRequest).mockResolvedValue({ success: false, status, error: 'failure' });
  await expect(readLogs()).rejects.toMatchObject({
    code: status === 404 ? 'NOT_FOUND' : 'INTERNAL_SERVER_ERROR',
  });
  expect(mockFrom).not.toHaveBeenCalled();
});

it('constrains personal v1 and v2 lookups to owner and null organization', async () => {
  expect(await readLogs()).toEqual({
    logs: [],
    transcript: null,
    processStatus: 'inprogress',
    logsReady: false,
  });
  expect(mockFrom.mock.calls).toEqual([[cliSessions], [cli_sessions_v2]]);
  for (const [where] of mockWhere.mock.calls) {
    const query = new PgDialect().sqlToQuery(where);
    expect(query.sql).toContain('"organization_id" is null');
    expect(query.sql).toContain('"kilo_user_id" =');
    expect(query.params).toEqual(['cloud-session', 'oauth/owner']);
  }
});

it('constrains organization lookups without restricting the bot owner', async () => {
  await getWebhookRequestLogs(undefined, 'org-id', 'trigger', requestId);
  expect(mockFrom.mock.calls).toEqual([[cliSessions], [cli_sessions_v2]]);
  for (const [where] of mockWhere.mock.calls) {
    const query = new PgDialect().sqlToQuery(where);
    expect(query.sql).toContain('"organization_id" =');
    expect(query.sql).not.toContain('"kilo_user_id"');
    expect(query.params).toEqual(['cloud-session', 'org-id']);
  }
});

it('constrains organization lookups to the execution user when provided', async () => {
  await getWebhookRequestLogs(undefined, 'org-id', 'trigger', requestId, {
    executionUserId: 'creator-id',
  });
  expect(mockFrom.mock.calls).toEqual([[cliSessions], [cli_sessions_v2]]);
  for (const [where] of mockWhere.mock.calls) {
    const query = new PgDialect().sqlToQuery(where);
    expect(query.sql).toContain('"organization_id" =');
    expect(query.sql).toContain('"kilo_user_id" =');
    expect(query.params).toEqual(['cloud-session', 'org-id', 'creator-id']);
  }
});

it('converts v1 persisted UI messages into logs and a structured transcript', async () => {
  mockLimit.mockResolvedValueOnce([{ blobUrl: 'blob-key' }]);
  jest.mocked(getBlobContent).mockResolvedValue([
    { ts: 1, type: 'say', say: 'user_feedback', text: 'review this' },
    { ts: 2, type: 'say', say: 'text', text: 'looking' },
    {
      ts: 3,
      type: 'ask',
      ask: 'tool',
      text: JSON.stringify({ tool: 'readFile', path: 'src/app.ts' }),
    },
  ]);
  const result = await readLogs();
  expect(result.logsReady).toBe(true);
  expect(result.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ message: 'review this' }),
      expect.objectContaining({ message: 'looking' }),
      expect.objectContaining({ message: 'Tool: readFile', content: 'src/app.ts' }),
    ])
  );
  expect(result.transcript).toEqual({
    version: 'v1',
    messages: [
      expect.objectContaining({
        ts: 1,
        type: 'user',
        say: 'user_feedback',
        text: 'review this',
      }),
      expect.objectContaining({ ts: 2, type: 'assistant', say: 'text', text: 'looking' }),
      expect.objectContaining({
        ts: 3,
        type: 'assistant',
        ask: 'tool',
        metadata: { tool: 'readFile', path: 'src/app.ts' },
      }),
    ],
  });
  expect(getBlobContent).toHaveBeenCalledWith('blob-key');
  expect(fetchSessionSnapshot).not.toHaveBeenCalled();
});

it('returns only error logs for v1 blobs when errorsOnly is set', async () => {
  mockLimit.mockResolvedValueOnce([{ blobUrl: 'blob-key' }]);
  jest.mocked(getBlobContent).mockResolvedValue([
    { ts: 1, type: 'say', say: 'user_feedback', text: 'review this' },
    { ts: 2, type: 'say', say: 'text', text: 'looking' },
    { ts: 3, type: 'say', say: 'error', text: 'boom' },
  ]);
  const result = await getWebhookRequestLogs('oauth/owner', undefined, 'trigger', requestId, {
    errorsOnly: true,
  });
  expect(result.logsReady).toBe(true);
  expect(result.logs).toEqual([
    { timestamp: new Date(3).toISOString(), eventType: 'error', message: 'Error: boom' },
  ]);
  expect(result.nextCursor?.startsWith('k2:')).toBe(true);
  expect(result.transcript).toEqual({
    version: 'v1',
    messages: expect.arrayContaining([
      expect.objectContaining({ type: 'user', text: 'review this' }),
      expect.objectContaining({ type: 'assistant', say: 'text', text: 'looking' }),
      expect.objectContaining({ type: 'assistant', say: 'error', text: 'boom' }),
    ]),
  });
});

it('labels v1 say:tool entries so legacy bubbles have a tool summary', async () => {
  mockLimit.mockResolvedValueOnce([{ blobUrl: 'blob-key' }]);
  jest.mocked(getBlobContent).mockResolvedValue([
    {
      ts: 1,
      type: 'say',
      say: 'tool',
      text: JSON.stringify({ tool: 'readFile', path: 'src/app.ts' }),
    },
  ]);

  const result = await getWebhookRequestLogs(undefined, 'org-id', 'trigger', requestId);

  expect(result.transcript).toEqual({
    version: 'v1',
    messages: [
      expect.objectContaining({
        ts: 1,
        type: 'assistant',
        say: 'tool',
        ask: 'tool',
        text: '',
        content: '',
        metadata: { tool: 'readFile', path: 'src/app.ts' },
      }),
    ],
  });
});

it('ignores non-record v1 blob entries in the structured transcript', async () => {
  mockLimit.mockResolvedValueOnce([{ blobUrl: 'blob-key' }]);
  jest
    .mocked(getBlobContent)
    .mockResolvedValue([null, 'ignored', { ts: 1, type: 'say', say: 'text', text: 'kept' }]);
  const result = await readLogs();
  expect(result.transcript).toEqual({
    version: 'v1',
    messages: [expect.objectContaining({ text: 'kept' })],
  });
});

it('issues v1 and v2 session lookups concurrently', async () => {
  let resolveV1!: (rows: unknown[]) => void;
  const v1Rows = new Promise<unknown[]>(resolve => {
    resolveV1 = resolve;
  });
  let v2Requested = false;
  mockLimit.mockImplementationOnce(() => v1Rows);
  mockLimit.mockImplementationOnce(() => {
    v2Requested = true;
    return Promise.resolve([]);
  });

  const resultPromise = readLogs();
  await new Promise(resolve => setImmediate(resolve));
  const requestedConcurrently = v2Requested;
  resolveV1([]);
  const result = await resultPromise;

  expect(requestedConcurrently).toBe(true);
  expect(result.logsReady).toBe(false);
});

it('converts v1 blob content into CloudMessages only once', async () => {
  mockLimit.mockResolvedValueOnce([{ blobUrl: 'blob-key' }]);
  jest
    .mocked(getBlobContent)
    .mockResolvedValue([{ ts: 1, type: 'say', say: 'text', text: 'hello' }]);

  const result = await readLogs();

  expect(result.logs).toEqual([expect.objectContaining({ message: 'hello' })]);
  expect(convertToCloudMessages).toHaveBeenCalledTimes(1);
});

it('converts v2 snapshots using the stored owner for storage access', async () => {
  mockLimit
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ sessionId: 'ses_123', userId: 'bot' }]);
  jest.mocked(fetchSessionSnapshot).mockResolvedValue({
    info: { id: 'ses_123' },
    messages: [
      {
        info: {
          id: 'msg_1',
          sessionID: 'ses_123',
          role: 'user',
          time: { created: 1 },
          agent: 'build',
          model: { providerID: 'anthropic', modelID: 'claude' },
        },
        parts: [
          {
            id: 'prt_1',
            sessionID: 'ses_123',
            messageID: 'msg_1',
            type: 'text',
            text: 'prompt',
          },
        ],
      },
      {
        info: {
          id: 'msg_2',
          sessionID: 'ses_123',
          parentID: 'msg_1',
          role: 'assistant',
          time: { created: 2 },
          modelID: 'claude',
          providerID: 'anthropic',
          mode: 'build',
          agent: 'build',
          path: { cwd: '/workspace', root: '/workspace' },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: 'prt_2',
            sessionID: 'ses_123',
            messageID: 'msg_2',
            type: 'text',
            text: 'Reading the file',
          },
          {
            id: 'prt_3',
            sessionID: 'ses_123',
            messageID: 'msg_2',
            type: 'tool',
            callID: 'call_1',
            tool: 'read',
            state: {
              status: 'completed',
              input: { filePath: 'src/index.ts' },
              output: 'contents',
              title: 'read',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          },
        ],
      },
    ],
  });
  const result = await readLogs();
  expect(fetchSessionSnapshot).toHaveBeenCalledWith('ses_123', 'bot');
  expect(result.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ message: 'prompt' }),
      expect.objectContaining({ message: 'Reading the file' }),
      expect.objectContaining({ message: 'Tool: read', content: 'src/index.ts' }),
    ])
  );
  expect(result.transcript).toEqual({
    version: 'v2',
    messages: [
      expect.objectContaining({
        info: expect.objectContaining({ id: 'msg_1', role: 'user' }),
        parts: [expect.objectContaining({ type: 'text', text: 'prompt' })],
      }),
      expect.objectContaining({
        info: expect.objectContaining({ id: 'msg_2', role: 'assistant' }),
        parts: expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: 'Reading the file' }),
          expect.objectContaining({
            type: 'tool',
            tool: 'read',
            state: expect.objectContaining({
              status: 'completed',
              input: { filePath: 'src/index.ts' },
              output: 'contents',
            }),
          }),
        ]),
      }),
    ],
  });
  expect(result.logsReady).toBe(true);
});

it('minimizes v1 organization transcripts to the content the flat logs exposed', async () => {
  mockLimit.mockResolvedValueOnce([{ blobUrl: 'blob-key' }]);
  jest.mocked(getBlobContent).mockResolvedValue([
    { ts: 1, type: 'say', say: 'user_feedback', text: 'review this' },
    { ts: 2, type: 'say', say: 'text', text: 'looking' },
    {
      ts: 3,
      type: 'ask',
      ask: 'tool',
      text: JSON.stringify({ tool: 'readFile', path: 'src/app.ts', content: 'SECRET_CONTENT' }),
      metadata: { tool: 'readFile', path: 'src/app.ts', output: 'SECRET_OUTPUT' },
    },
    {
      ts: 4,
      type: 'ask',
      ask: 'command',
      text: JSON.stringify({ command: 'npm test', output: 'SECRET_COMMAND_OUTPUT' }),
      metadata: { command: 'npm test', output: 'SECRET_COMMAND_OUTPUT', token: 'SECRET_TOKEN' },
    },
    {
      ts: 5,
      type: 'say',
      say: 'completion_result',
      text: 'done',
      metadata: { output: 'SECRET_DONE' },
    },
    {
      ts: 6,
      type: 'say',
      say: 'api_req_started',
      text: JSON.stringify({ token: 'SECRET_API' }),
      metadata: { token: 'SECRET_API' },
    },
    { ts: 7, type: 'say', say: 'error', text: 'boom' },
    { ts: 8, type: 'say', say: 'reasoning', text: 'SECRET_REASONING' },
    { ts: 9, type: 'system', text: 'SECRET_SYSTEM' },
  ]);
  const result = await getWebhookRequestLogs(undefined, 'org-id', 'trigger', requestId);
  if (!result.transcript || result.transcript.version !== 'v1') {
    throw new Error('Expected a v1 transcript');
  }

  expect(result.transcript.messages).toEqual([
    expect.objectContaining({ ts: 1, type: 'user', text: 'review this' }),
    expect.objectContaining({ ts: 2, type: 'assistant', say: 'text', text: 'looking' }),
    expect.objectContaining({
      ts: 3,
      type: 'assistant',
      ask: 'tool',
      text: '',
      content: '',
      metadata: { tool: 'readFile', path: 'src/app.ts' },
    }),
    expect.objectContaining({
      ts: 4,
      type: 'assistant',
      ask: 'command',
      text: '',
      content: '',
      metadata: { tool: 'command', command: 'npm test' },
    }),
    expect.objectContaining({ ts: 5, type: 'assistant', say: 'completion_result', text: 'done' }),
    expect.objectContaining({
      ts: 6,
      type: 'assistant',
      say: 'api_req_started',
      text: '',
      content: '',
    }),
    expect.objectContaining({ ts: 7, type: 'assistant', say: 'error', text: 'boom' }),
  ]);
  expect(JSON.stringify(result.transcript)).not.toContain('SECRET_');
  expect(result.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ message: 'review this' }),
      expect.objectContaining({ message: 'Tool: readFile', content: 'src/app.ts' }),
      expect.objectContaining({ message: 'Tool: command', content: 'npm test' }),
    ])
  );
});

it('minimizes v2 organization transcripts without tool outputs, private inputs, reasoning, or files', async () => {
  mockLimit
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ sessionId: 'ses_org', userId: 'bot' }]);
  jest.mocked(fetchSessionSnapshot).mockResolvedValue({
    info: { id: 'ses_org' },
    messages: [
      {
        info: {
          id: 'msg_1',
          sessionID: 'ses_org',
          role: 'user',
          time: { created: 1 },
          agent: 'SECRET_AGENT',
          model: { providerID: 'SECRET_PROVIDER', modelID: 'SECRET_MODEL' },
        },
        parts: [
          {
            id: 'prt_1',
            sessionID: 'ses_org',
            messageID: 'msg_1',
            type: 'text',
            text: 'prompt',
          },
        ],
      },
      {
        info: {
          id: 'msg_2',
          sessionID: 'ses_org',
          parentID: 'msg_1',
          role: 'assistant',
          time: { created: 2, completed: 3 },
          error: {
            name: 'APIError',
            data: {
              message: 'message error',
              isRetryable: true,
              responseBody: 'SECRET_BODY',
            },
          },
          modelID: 'SECRET_MODEL',
          providerID: 'SECRET_PROVIDER',
          mode: 'SECRET_MODE',
          agent: 'SECRET_AGENT',
          path: { cwd: '/secret/cwd', root: '/secret/root' },
          cost: 42,
          tokens: {
            input: 1,
            output: 2,
            reasoning: 3,
            cache: { read: 4, write: 5 },
          },
        },
        parts: [
          {
            id: 'prt_2',
            sessionID: 'ses_org',
            messageID: 'msg_2',
            type: 'text',
            text: 'Reading',
            metadata: { secret: 'SECRET_TEXT_METADATA' },
          },
          {
            id: 'prt_3',
            sessionID: 'ses_org',
            messageID: 'msg_2',
            type: 'tool',
            callID: 'call_1',
            tool: 'read',
            metadata: { secret: 'SECRET_TOOL_METADATA' },
            state: {
              status: 'completed',
              input: {
                filePath: 'src/index.ts',
                content: 'SECRET_INPUT_CONTENT',
                oldString: 'SECRET_OLD_STRING',
              },
              output: 'SECRET_TOOL_OUTPUT',
              title: 'SECRET_TOOL_TITLE',
              metadata: { secret: 'SECRET_STATE_METADATA' },
              time: { start: 10, end: 20 },
              attachments: [
                {
                  id: 'prt_file',
                  sessionID: 'ses_org',
                  messageID: 'msg_2',
                  type: 'file',
                  mime: 'text/plain',
                  filename: 'secret.txt',
                  url: 'data:SECRET_FILE',
                },
              ],
            },
          },
          {
            id: 'prt_4',
            sessionID: 'ses_org',
            messageID: 'msg_2',
            type: 'reasoning',
            text: 'SECRET_REASONING',
            time: { start: 21, end: 22 },
          },
          {
            id: 'prt_5',
            sessionID: 'ses_org',
            messageID: 'msg_2',
            type: 'file',
            mime: 'image/png',
            filename: 'secret.png',
            url: 'data:SECRET_FILE_URL',
          },
          {
            id: 'prt_6',
            sessionID: 'ses_org',
            messageID: 'msg_2',
            type: 'tool',
            callID: 'call_plan',
            tool: 'plan_enter',
            state: {
              status: 'completed',
              input: {},
              output: 'SECRET_PLAN_OUTPUT',
              title: '',
              metadata: {},
              time: { start: 23, end: 24 },
            },
          },
          {
            id: 'prt_7',
            sessionID: 'ses_org',
            messageID: 'msg_2',
            type: 'text',
            text: 'Initializing snapshot',
            synthetic: true,
          },
          {
            id: 'prt_8',
            sessionID: 'ses_org',
            messageID: 'msg_2',
            type: 'step-start',
          },
          {
            id: 'prt_9',
            sessionID: 'ses_org',
            messageID: 'msg_2',
            type: 'tool',
            callID: 'call_2',
            tool: 'bash',
            state: {
              status: 'error',
              input: { command: 'npm test', output: 'SECRET_COMMAND_OUTPUT' },
              error: 'command failed',
              time: { start: 30, end: 40 },
            },
          },
        ],
      },
    ],
  });
  const result = await getWebhookRequestLogs(undefined, 'org-id', 'trigger', requestId);
  if (!result.transcript || result.transcript.version !== 'v2') {
    throw new Error('Expected a v2 transcript');
  }

  expect(result.transcript.messages).toHaveLength(2);
  expect(result.transcript.messages[0]?.parts).toEqual([
    expect.objectContaining({ type: 'text', text: 'prompt' }),
  ]);
  expect(result.transcript.messages[1]?.parts).toEqual([
    expect.objectContaining({ type: 'text', text: 'Reading' }),
    expect.objectContaining({
      type: 'tool',
      tool: 'read',
      state: expect.objectContaining({
        status: 'completed',
        input: { filePath: 'src/index.ts' },
        output: '',
        title: '',
        metadata: {},
        time: { start: 10, end: 20 },
      }),
    }),
    expect.objectContaining({
      type: 'tool',
      tool: 'bash',
      state: expect.objectContaining({
        status: 'error',
        input: { command: 'npm test' },
        error: 'command failed',
        time: { start: 30, end: 40 },
      }),
    }),
  ]);
  expect(result.transcript.messages[1]?.info).toMatchObject({
    role: 'assistant',
    path: { cwd: '', root: '' },
    error: { name: 'UnknownError', data: { message: 'message error' } },
  });
  const serialized = JSON.stringify(result.transcript);
  expect(serialized).not.toContain('SECRET_');
  expect(serialized).not.toContain('/secret/');
  expect(serialized).not.toContain('Initializing snapshot');
  expect(result.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ message: 'prompt' }),
      expect.objectContaining({ message: 'Tool: read', content: 'src/index.ts' }),
      expect.objectContaining({ message: 'Tool: bash — error', content: 'command failed' }),
    ])
  );
});

it.each(['v1', 'v2'])('returns empty for ambiguous %s session matches', async version => {
  if (version === 'v2') mockLimit.mockResolvedValueOnce([]);
  mockLimit.mockResolvedValueOnce([{}, {}]);
  const result = await readLogs();
  expect(result.logsReady).toBe(false);
  expect(result.transcript).toBeNull();
  expect(getBlobContent).not.toHaveBeenCalled();
  expect(fetchSessionSnapshot).not.toHaveBeenCalled();
});

it('returns empty when the v2 snapshot is not ready', async () => {
  mockLimit
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ sessionId: 'ses_123', userId: 'owner' }]);
  jest.mocked(fetchSessionSnapshot).mockResolvedValue(null);
  const result = await readLogs();
  expect(result.logsReady).toBe(false);
  expect(result.transcript).toBeNull();
});

it('reads a workspace session from the Cloud Agent DO when the session mirrors are empty', async () => {
  mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      sessionId: 'ses_workspace',
      userId: 'bot',
      organizationId: 'org-id',
      version: 2,
      cloudAgentSessionId: 'workspace_123',
    },
  ]);
  jest.mocked(fetchSessionSnapshot).mockResolvedValue({ info: {}, messages: [] });
  jest.mocked(fetchCloudAgentSessionHistory).mockResolvedValue({
    messages: [
      {
        info: {
          id: 'msg_1',
          sessionID: 'ses_workspace',
          role: 'user',
          time: { created: 1 },
          agent: 'build',
          model: { providerID: 'kilo', modelID: 'model' },
        },
        parts: [
          {
            id: 'prt_1',
            sessionID: 'ses_workspace',
            messageID: 'msg_1',
            type: 'text',
            text: 'Run the webhook review',
          },
        ],
      },
      {
        info: {
          id: 'msg_2',
          sessionID: 'ses_workspace',
          parentID: 'msg_1',
          role: 'assistant',
          time: { created: 2 },
          path: { cwd: '/workspace', root: '/workspace' },
          modelID: 'model',
          providerID: 'kilo',
          mode: 'build',
          agent: 'build',
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: 'prt_2',
            sessionID: 'ses_workspace',
            messageID: 'msg_2',
            type: 'text',
            text: 'Review complete',
          },
        ],
      },
    ],
    omittedItemCount: 0,
  } as never);

  const result = await getWebhookRequestLogs(undefined, 'org-id', 'trigger', requestId);

  expect(fetchCloudAgentSessionHistory).toHaveBeenCalledWith({
    ownerUserId: 'bot',
    organizationId: 'org-id',
    cloudAgentSessionId: 'workspace_123',
    kiloSessionId: 'ses_workspace',
  });
  expect(result.logsReady).toBe(true);
  expect(result.transcript).toEqual({
    version: 'v2',
    messages: [
      expect.objectContaining({
        info: expect.objectContaining({ id: 'msg_1', role: 'user' }),
        parts: [expect.objectContaining({ type: 'text', text: 'Run the webhook review' })],
      }),
      expect.objectContaining({
        info: expect.objectContaining({ id: 'msg_2', role: 'assistant' }),
        parts: [expect.objectContaining({ type: 'text', text: 'Review complete' })],
      }),
    ],
  });
  expect(result.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ message: 'Run the webhook review' }),
      expect.objectContaining({ message: 'Review complete' }),
    ])
  );
});

it('returns a fallback transcript when a primary mirror fails', async () => {
  mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      sessionId: 'ses_workspace',
      userId: 'bot',
      organizationId: 'org-id',
      version: 2,
      cloudAgentSessionId: 'workspace_123',
    },
  ]);
  jest.mocked(fetchSessionSnapshot).mockRejectedValue(new Error('Snapshot worker down'));
  jest.mocked(fetchCloudAgentSessionHistory).mockResolvedValue({
    messages: [
      {
        info: {
          id: 'msg_1',
          sessionID: 'ses_workspace',
          role: 'user',
          time: { created: 1 },
          agent: 'build',
          model: { providerID: 'kilo', modelID: 'model' },
        },
        parts: [
          {
            id: 'prt_1',
            sessionID: 'ses_workspace',
            messageID: 'msg_1',
            type: 'text',
            text: 'From Cloud Agent',
          },
        ],
      },
    ],
    omittedItemCount: 0,
  } as never);

  const result = await getWebhookRequestLogs(undefined, 'org-id', 'trigger', requestId);

  expect(result.logsReady).toBe(true);
  expect(result.transcript).toEqual({
    version: 'v2',
    messages: [
      expect.objectContaining({
        info: expect.objectContaining({ id: 'msg_1', role: 'user' }),
        parts: [expect.objectContaining({ type: 'text', text: 'From Cloud Agent' })],
      }),
    ],
  });
});

it('keeps an incomplete transcript when no mirror has messages', async () => {
  mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      sessionId: 'ses_123',
      userId: 'owner',
      organizationId: null,
      version: 2,
      cloudAgentSessionId: null,
    },
  ]);
  jest.mocked(fetchSessionSnapshot).mockResolvedValue({ info: {}, messages: [] });
  jest.mocked(fetchSessionMessagesPage).mockResolvedValue({
    kiloSessionId: 'ses_123',
    history: { messages: [], nextCursor: null, omittedItemCount: 2 },
  } as never);

  const result = await readLogs();

  expect(result.logsReady).toBe(true);
  expect(result.transcript).toEqual({
    version: 'v2',
    messages: [],
    incompleteMessageCount: 2,
  });
  expect(result.logs).toEqual([
    expect.objectContaining({
      eventType: 'status',
      message: 'Transcript incomplete: 2 messages have missing content.',
    }),
  ]);
});

it('surfaces an allowlisted transcript read failure without leaking source errors', async () => {
  mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      sessionId: 'ses_123',
      userId: 'owner',
      organizationId: null,
      version: 2,
      cloudAgentSessionId: 'workspace_123',
    },
  ]);
  jest.mocked(fetchSessionSnapshot).mockRejectedValue(new Error('Snapshot worker down'));
  jest
    .mocked(fetchCloudAgentSessionHistory)
    .mockRejectedValue(new Error('Cloud Agent upstream body secret'));
  jest
    .mocked(fetchSessionMessagesPage)
    .mockRejectedValue(new Error('Session ingest messages page failed: 503 Upstream body secret'));

  const error = await readLogs().catch((thrown: unknown) => thrown);

  expect(error).toMatchObject({
    code: 'BAD_GATEWAY',
    message: 'Failed to load the session transcript: the transcript source did not answer',
  });
  expect((error as Error).message).not.toContain('Snapshot worker down');
  expect((error as Error).message).not.toContain('Cloud Agent upstream body secret');
  expect((error as Error).message).not.toContain('Upstream body secret');
  expect(errorExceptInTest).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'webhook_request_logs_transcript_source_failed',
      source: 'transcript',
      reason: 'the transcript source did not answer',
    })
  );
  expect(errorExceptInTest).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'webhook_request_logs_transcript_source_failed',
      source: 'cloud-agent',
      reason: 'the transcript source did not answer',
    })
  );
  expect(errorExceptInTest).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'webhook_request_logs_transcript_source_failed',
      source: 'ingest-history',
      reason: 'Session Ingest messages page failed: 503',
    })
  );
  const logged = JSON.stringify(jest.mocked(errorExceptInTest).mock.calls);
  expect(logged).not.toContain('Snapshot worker down');
  expect(logged).not.toContain('Cloud Agent upstream body secret');
  expect(logged).not.toContain('Upstream body secret');
});

it('preserves native Session Sync message order in the transcript and flat logs', async () => {
  mockSessionSyncWorkerUrl = 'https://sync.test';
  const state = { version: 1, sessionID: 'ses_sync', revision: 1, position: 4 };
  const fetchMock = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  fetchMock
    .mockResolvedValueOnce(Response.json({ ...state, deleted: false }))
    .mockResolvedValueOnce(
      Response.json({
        ...state,
        next: null,
        entities: [
          {
            kind: 'session',
            id: 'ses_sync',
            revision: 1,
            value: {
              id: 'ses_sync',
              origin: { directory: '/workspace' },
              title: 'Sync transcript',
              time: { created: 1, updated: 2 },
            },
          },
          {
            kind: 'message',
            id: 'msg_z',
            revision: 1,
            value: {
              seq: 1,
              message: { id: 'msg_z', type: 'user', time: { created: 2 }, text: 'first native' },
            },
          },
          {
            kind: 'message',
            id: 'msg_a',
            revision: 1,
            value: {
              seq: 2,
              message: { id: 'msg_a', type: 'user', time: { created: 2 }, text: 'second native' },
            },
          },
        ],
      })
    );
  const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(fetchMock);
  mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      sessionId: 'ses_sync',
      userId: 'owner',
      organizationId: null,
      version: 2,
      cloudAgentSessionId: null,
    },
  ]);

  try {
    const result = await readLogs();

    expect(result.logsReady).toBe(true);
    if (!result.transcript || result.transcript.version !== 'v2') {
      throw new Error('Expected a v2 transcript');
    }
    expect(result.transcript.messages.map(message => message.info.id)).toEqual(['msg_z', 'msg_a']);
    expect(result.logs.map(entry => entry.message)).toEqual(['first native', 'second native']);
  } finally {
    fetchSpy.mockRestore();
  }
});

it('returns empty when a v1 blob is missing', async () => {
  mockLimit.mockResolvedValueOnce([{ blobUrl: 'missing' }]);
  jest
    .mocked(getBlobContent)
    .mockRejectedValue(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
  const result = await readLogs();
  expect(result.logsReady).toBe(false);
  expect(result.transcript).toBeNull();
});

it('returns only error logs and an error-scoped cursor for v2 snapshots when errorsOnly is set', async () => {
  mockLimit
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ sessionId: 'ses_logs', userId: 'owner' }]);
  jest.mocked(fetchSessionSnapshot).mockResolvedValue({
    info: { id: 'ses_logs' },
    messages: [
      {
        info: {
          id: 'msg_1',
          sessionID: 'ses_logs',
          role: 'user',
          time: { created: 1 },
          agent: 'build',
          model: { providerID: 'fixture', modelID: 'fixture' },
        },
        parts: [
          {
            id: 'prt_1',
            sessionID: 'ses_logs',
            messageID: 'msg_1',
            type: 'text',
            text: 'first request',
          },
        ],
      },
      {
        info: {
          id: 'msg_2',
          sessionID: 'ses_logs',
          parentID: 'msg_1',
          role: 'assistant',
          time: { created: 2 },
          modelID: 'fixture',
          providerID: 'fixture',
          mode: 'build',
          agent: 'build',
          path: { cwd: '/workspace', root: '/workspace' },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: 'prt_2',
            sessionID: 'ses_logs',
            messageID: 'msg_2',
            type: 'text',
            text: 'first response',
          },
          {
            id: 'prt_3',
            sessionID: 'ses_logs',
            messageID: 'msg_2',
            type: 'tool',
            tool: 'read',
            callID: 'call_1',
            state: {
              status: 'error',
              input: { path: 'src/app.ts' },
              error: 'missing file',
              time: { start: 2, end: 3 },
            },
          },
        ],
      },
    ],
  } as never);

  const result = await getWebhookRequestLogs('oauth/owner', undefined, 'trigger', requestId, {
    errorsOnly: true,
  });
  expect(result.logsReady).toBe(true);
  expect(result.logs).toEqual([
    {
      timestamp: new Date(2).toISOString(),
      eventType: 'error',
      message: 'Tool: read — error',
      content: 'missing file',
    },
  ]);
  expect(result.nextCursor?.startsWith('k2:')).toBe(true);
  expect(result.transcript?.messages).toHaveLength(2);

  mockLimit
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ sessionId: 'ses_logs', userId: 'owner' }]);
  const mismatched = await getWebhookRequestLogs('oauth/owner', undefined, 'trigger', requestId, {
    cursor: result.nextCursor,
  });
  expect(mismatched.incremental).toBe(false);
  expect(mismatched.nextCursor?.startsWith('k1:')).toBe(true);
});

it('returns incremental deltas for matching cursors and falls back on invalid cursors', async () => {
  let lookup = 0;
  mockLimit.mockImplementation(async () =>
    lookup++ % 2 === 0 ? [] : [{ sessionId: 'ses_logs', userId: 'owner' }]
  );
  const firstMessage = {
    info: {
      id: 'msg_1',
      sessionID: 'ses_logs',
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'fixture', modelID: 'fixture' },
    },
    parts: [
      {
        id: 'prt_1',
        sessionID: 'ses_logs',
        messageID: 'msg_1',
        type: 'text',
        text: 'first request',
      },
    ],
  };
  const secondMessage = {
    info: {
      id: 'msg_2',
      sessionID: 'ses_logs',
      parentID: 'msg_1',
      role: 'assistant',
      time: { created: 2 },
      modelID: 'fixture',
      providerID: 'fixture',
      mode: 'build',
      agent: 'build',
      path: { cwd: '/workspace', root: '/workspace' },
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    },
    parts: [
      {
        id: 'prt_2',
        sessionID: 'ses_logs',
        messageID: 'msg_2',
        type: 'text',
        text: 'first response',
      },
    ],
  };
  const thirdMessage = {
    info: {
      id: 'msg_3',
      sessionID: 'ses_logs',
      role: 'user',
      time: { created: 3 },
      agent: 'build',
      model: { providerID: 'fixture', modelID: 'fixture' },
    },
    parts: [
      {
        id: 'prt_3',
        sessionID: 'ses_logs',
        messageID: 'msg_3',
        type: 'text',
        text: 'follow up',
      },
    ],
  };
  jest.mocked(fetchSessionSnapshot).mockResolvedValue({
    info: { id: 'ses_logs' },
    messages: [firstMessage, secondMessage],
  } as never);

  const first = await getWebhookRequestLogs('oauth/owner', undefined, 'trigger', requestId);
  expect(first.logsReady).toBe(true);
  expect(first.incremental).toBe(false);
  expect(first.nextCursor).toBeTruthy();

  jest.mocked(fetchSessionSnapshot).mockResolvedValue({
    info: { id: 'ses_logs' },
    messages: [firstMessage, secondMessage, thirdMessage],
  } as never);

  const next = await getWebhookRequestLogs('oauth/owner', undefined, 'trigger', requestId, {
    cursor: first.nextCursor,
  });
  expect(next.incremental).toBe(true);
  expect(next.fromIndex).toBe(2);
  expect(next.logFromIndex).toBe(2);
  expect(next.transcript?.messages).toEqual([thirdMessage]);
  expect(next.logs).toEqual([expect.objectContaining({ message: 'follow up' })]);

  const unchanged = await getWebhookRequestLogs('oauth/owner', undefined, 'trigger', requestId, {
    cursor: next.nextCursor,
  });
  expect(unchanged.incremental).toBe(true);
  expect(unchanged.fromIndex).toBe(3);
  expect(unchanged.transcript?.messages).toEqual([]);
  expect(unchanged.logs).toEqual([]);

  const fallback = await getWebhookRequestLogs('oauth/owner', undefined, 'trigger', requestId, {
    cursor: 'malformed',
  });
  expect(fallback.incremental).toBe(false);
  expect(fallback.fromIndex).toBe(0);
  expect(fallback.transcript?.messages).toEqual([firstMessage, secondMessage, thirdMessage]);
});

it('not-ready responses never include cursor fields on fallback', async () => {
  const result = await getWebhookRequestLogs('oauth/owner', undefined, 'trigger', requestId, {
    cursor: 'malformed',
  });
  expect(result).toEqual({
    logs: [],
    transcript: null,
    processStatus: 'inprogress',
    logsReady: false,
  });
});
