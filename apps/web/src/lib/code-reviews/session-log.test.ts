import type { CloudMessage } from '@/components/cloud-agent-next/legacy-session-types';
import {
  v1BlobToLogEntries,
  v1CloudMessagesToLogEntries,
  v2SnapshotToLogEntries,
} from './session-log';
import { applySessionLogCursor } from './session-log-cursor';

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

describe('applySessionLogCursor', () => {
  const baseEntries = [
    { timestamp: 't1', eventType: 'text', message: 'first' },
    { timestamp: 't2', eventType: 'tool', message: 'Tool: bash', content: 'ls' },
  ];

  test('returns the full transcript and a cursor when no cursor is provided', () => {
    const page = applySessionLogCursor(baseEntries);

    expect(page.incremental).toBe(false);
    expect(page.fromIndex).toBe(0);
    expect(page.entries).toBe(baseEntries);
    expect(page.nextCursor).toMatch(/^v1:2:/);
  });

  test('returns only newly appended entries when the cursor prefix matches', () => {
    const first = applySessionLogCursor(baseEntries);
    const appended = { timestamp: 't3', eventType: 'text', message: 'third' };
    const second = applySessionLogCursor([...baseEntries, appended], first.nextCursor);

    expect(second).toEqual({
      entries: [appended],
      incremental: true,
      fromIndex: 2,
      nextCursor: expect.any(String),
    });
    expect(second.nextCursor).not.toBe(first.nextCursor);
  });

  test('returns an empty delta and stable cursor when nothing changed', () => {
    const first = applySessionLogCursor(baseEntries);
    const second = applySessionLogCursor(baseEntries, first.nextCursor);

    expect(second).toEqual({
      entries: [],
      incremental: true,
      fromIndex: 2,
      nextCursor: first.nextCursor,
    });
  });

  test('includes updated entries at or after the cursor index', () => {
    const first = applySessionLogCursor([baseEntries[0]]);
    const updatedTail = { ...baseEntries[1], content: 'ls -la' };
    const second = applySessionLogCursor([baseEntries[0], updatedTail], first.nextCursor);

    expect(second.incremental).toBe(true);
    expect(second.fromIndex).toBe(1);
    expect(second.entries).toEqual([updatedTail]);

    const rewrittenPrefix = { ...baseEntries[0], message: 'changed first' };
    const third = applySessionLogCursor([rewrittenPrefix, updatedTail], first.nextCursor);
    expect(third.incremental).toBe(false);
    expect(third.fromIndex).toBe(0);
    expect(third.entries).toEqual([rewrittenPrefix, updatedTail]);
  });

  test('falls back to a full snapshot when the transcript prefix is rewritten', () => {
    const first = applySessionLogCursor(baseEntries);
    const rewritten = [{ ...baseEntries[0], message: 'rewritten first' }, baseEntries[1]];
    const page = applySessionLogCursor(rewritten, first.nextCursor);

    expect(page.incremental).toBe(false);
    expect(page.fromIndex).toBe(0);
    expect(page.entries).toBe(rewritten);
  });

  test('falls back to a full snapshot when the transcript is truncated', () => {
    const first = applySessionLogCursor(baseEntries);
    const truncated = [baseEntries[0]];
    const page = applySessionLogCursor(truncated, first.nextCursor);

    expect(page.incremental).toBe(false);
    expect(page.fromIndex).toBe(0);
    expect(page.entries).toBe(truncated);
  });

  test('falls back to a full snapshot for malformed cursors', () => {
    const page = applySessionLogCursor(baseEntries, 'not-a-cursor');

    expect(page.incremental).toBe(false);
    expect(page.fromIndex).toBe(0);
    expect(page.entries).toBe(baseEntries);
  });
});
