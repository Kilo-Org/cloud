import type { CloudMessage } from '@/components/cloud-agent-next/legacy-session-types';
import {
  v1BlobToLogEntries,
  v1CloudMessagesToLogEntries,
  v2SnapshotToLogEntries,
} from './session-log';

test('converts a well-formed v2 snapshot into timestamped log entries', () => {
  const entries = v2SnapshotToLogEntries({
    messages: [
      {
        info: { id: 'msg-1', role: 'user', time: { created: 1000 } },
        parts: [{ id: 'part-1', type: 'text', text: ' hello ' }],
      },
      {
        info: { id: 'msg-2', role: 'assistant', time: { created: 2000 } },
        parts: [
          {
            id: 'part-2',
            type: 'tool',
            tool: 'bash',
            state: { status: 'completed', input: { command: 'ls' } },
          },
          { id: 'part-3', type: 'text', text: ' Done ' },
        ],
      },
    ],
  });

  expect(entries).toEqual([
    {
      timestamp: new Date(1000).toISOString(),
      eventType: 'info',
      message: 'hello',
    },
    {
      timestamp: new Date(2000).toISOString(),
      eventType: 'tool',
      message: 'Tool: bash',
      content: 'ls',
    },
    {
      timestamp: new Date(2000).toISOString(),
      eventType: 'text',
      message: 'Done',
    },
  ]);
});

test('skips malformed v2 transcript fields instead of throwing', () => {
  const entries = v2SnapshotToLogEntries({
    messages: [
      null,
      { info: null, parts: null },
      {
        info: { role: 'user', time: { created: Number.NaN } },
        parts: [null, { type: 'text', text: 123 }, { type: 'text', text: 'ok' }],
      },
      {
        info: { role: 'assistant', time: { created: 1e20 } },
        parts: [
          null,
          { type: 'tool', tool: { bad: true }, state: null },
          { type: 'tool', state: { status: 'error', input: 'bad', error: { bad: true } } },
          { type: 'text', text: 42 },
        ],
      },
      { info: { role: 'assistant', error: 'boom' }, parts: [{ type: 'text', text: 'kept' }] },
    ],
    incompleteMessageCount: Number.NaN,
  } as unknown as Parameters<typeof v2SnapshotToLogEntries>[0]);

  expect(entries).toEqual([
    { timestamp: '', eventType: 'info', message: 'ok' },
    {
      timestamp: '',
      eventType: 'tool',
      message: 'Tool: unknown',
      content: undefined,
    },
    {
      timestamp: '',
      eventType: 'error',
      message: 'Tool: unknown — error',
      content: undefined,
    },
    { timestamp: '', eventType: 'text', message: 'kept' },
  ]);
});

test('returns no entries when v2 messages are missing or not an array', () => {
  const input = { messages: null, incompleteMessageCount: 0 } as unknown as Parameters<
    typeof v2SnapshotToLogEntries
  >[0];

  expect(v2SnapshotToLogEntries(input)).toEqual([]);
});

test('converts well-formed v1 messages unchanged', () => {
  const entries = v1CloudMessagesToLogEntries([
    { ts: 1000, type: 'user', text: 'question' },
    {
      ts: 2000,
      type: 'assistant',
      say: 'tool',
      metadata: { tool: 'read_file', path: 'README.md' },
    },
    { ts: 3000, type: 'assistant', say: 'text', text: 'answer' },
  ]);

  expect(entries).toEqual([
    { timestamp: new Date(1000).toISOString(), eventType: 'info', message: 'question' },
    {
      timestamp: new Date(2000).toISOString(),
      eventType: 'tool',
      message: 'Tool: read_file',
      content: 'README.md',
    },
    { timestamp: new Date(3000).toISOString(), eventType: 'text', message: 'answer' },
  ]);
});

test('skips malformed v1 transcript fields instead of throwing', () => {
  const entries = v1CloudMessagesToLogEntries([
    { ts: Number.NaN, type: 'assistant', say: 'text', text: 'hello' },
    { ts: 1000, type: 'user', text: 123, content: 'user text' },
    {
      ts: 2000,
      type: 'assistant',
      say: 'tool',
      metadata: { tool: 123 },
      text: 'payload',
    },
  ] as unknown as CloudMessage[]);

  expect(entries).toEqual([
    { timestamp: '', eventType: 'text', message: 'hello' },
    { timestamp: new Date(1000).toISOString(), eventType: 'info', message: 'user text' },
    {
      timestamp: new Date(2000).toISOString(),
      eventType: 'tool',
      message: 'Tool: tool',
      content: undefined,
    },
  ]);
});

test('sanitizes malformed v1 blob timestamps and text', () => {
  expect(
    v1BlobToLogEntries([
      { ts: 1e20, type: 'assistant', say: 'text', text: 'out of range' },
      { ts: 1000, type: 'assistant', say: 'text', text: 42, content: 'content text' },
    ])
  ).toEqual([
    { timestamp: '', eventType: 'text', message: 'out of range' },
    { timestamp: new Date(1000).toISOString(), eventType: 'text', message: 'content text' },
  ]);
});
