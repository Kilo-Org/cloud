import { describe, expect, it } from 'vitest';

import {
  formatRequestBody,
  formatRequestHeaders,
  isActiveTriggerProcessStatus,
  isTriggerLogsAccessError,
  readTriggerErrorLogs,
  readTriggerTranscript,
  shouldRetryTriggerLogs,
} from './delivery-detail';
import { type CloudTriggerRequestLogs } from './trigger-draft';

function trpcError(code: string): Error {
  return Object.assign(new Error('failed'), {
    name: 'TRPCClientError',
    data: { code },
  });
}

describe('formatRequestHeaders', () => {
  it('pretty-prints captured headers', () => {
    expect(formatRequestHeaders({ 'content-type': 'application/json', 'x-event': 'push' })).toBe(
      '{\n  "content-type": "application/json",\n  "x-event": "push"\n}'
    );
  });

  it('returns null when no headers were captured', () => {
    expect(formatRequestHeaders({})).toBeNull();
  });
});

describe('formatRequestBody', () => {
  it('pretty-prints a JSON body', () => {
    expect(formatRequestBody('{"action":"opened","nested":{"ok":true}}')).toBe(
      '{\n  "action": "opened",\n  "nested": {\n    "ok": true\n  }\n}'
    );
  });

  it('keeps a non-JSON body raw', () => {
    expect(formatRequestBody('plain text body')).toBe('plain text body');
  });

  it('returns null for an empty or whitespace-only body', () => {
    expect(formatRequestBody('')).toBeNull();
    expect(formatRequestBody('   \n')).toBeNull();
  });
});

describe('isActiveTriggerProcessStatus', () => {
  it.each(['captured', 'inprogress'])('treats %s as active', status => {
    expect(isActiveTriggerProcessStatus(status)).toBe(true);
  });

  it.each(['success', 'failed', null, undefined])('treats %s as terminal', status => {
    expect(isActiveTriggerProcessStatus(status)).toBe(false);
  });
});

describe('trigger logs access errors', () => {
  it.each(['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'])('classifies %s as an access error', code => {
    expect(isTriggerLogsAccessError(trpcError(code))).toBe(true);
  });

  it('does not classify server or non-tRPC failures as access errors', () => {
    expect(isTriggerLogsAccessError(trpcError('INTERNAL_SERVER_ERROR'))).toBe(false);
    expect(isTriggerLogsAccessError(new Error('network'))).toBe(false);
    expect(isTriggerLogsAccessError(null)).toBe(false);
  });

  it('never retries access errors or other terminal codes', () => {
    expect(shouldRetryTriggerLogs(0, trpcError('FORBIDDEN'))).toBe(false);
    expect(shouldRetryTriggerLogs(0, trpcError('BAD_REQUEST'))).toBe(false);
    expect(shouldRetryTriggerLogs(0, trpcError('INTERNAL_SERVER_ERROR'))).toBe(true);
    expect(shouldRetryTriggerLogs(3, trpcError('INTERNAL_SERVER_ERROR'))).toBe(false);
  });
});

describe('readTriggerTranscript', () => {
  it('extracts text and tool entries from a v2 transcript with its incomplete count', () => {
    const transcript = {
      version: 'v2',
      messages: [
        {
          info: { id: 'user-1', role: 'user' },
          parts: [{ type: 'text', text: 'Review the latest push.' }],
        },
        {
          info: { id: 'assistant-1', role: 'assistant' },
          parts: [
            { type: 'text', text: 'Running tests.' },
            {
              type: 'tool',
              tool: 'bash',
              state: { status: 'completed', input: { command: 'pnpm test' } },
            },
            { type: 'tool', tool: 'grep', state: { status: 'error', error: 'no match' } },
          ],
        },
      ],
      incompleteMessageCount: 2,
    } as unknown as CloudTriggerRequestLogs['transcript'];

    expect(readTriggerTranscript(transcript)).toEqual({
      entries: [
        { id: 'user-1', role: 'user', text: 'Review the latest push.' },
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Running tests.\nbash: pnpm test\ngrep: no match',
        },
      ],
      incompleteMessageCount: 2,
    });
  });

  it('extracts role and text from a v1 transcript', () => {
    const transcript = {
      version: 'v1',
      messages: [
        { type: 'user', text: 'Hello' },
        { type: 'assistant', content: 'Hi there' },
        { type: 'system', text: 'Context' },
        { type: 'assistant', text: '   ' },
      ],
    } as unknown as CloudTriggerRequestLogs['transcript'];

    expect(readTriggerTranscript(transcript)).toEqual({
      entries: [
        { id: 'v1-0', role: 'user', text: 'Hello' },
        { id: 'v1-1', role: 'assistant', text: 'Hi there' },
        { id: 'v1-2', role: 'system', text: 'Context' },
      ],
      incompleteMessageCount: 0,
    });
  });

  it('returns no entries for a missing transcript', () => {
    expect(readTriggerTranscript(null)).toEqual({ entries: [], incompleteMessageCount: 0 });
  });
});

describe('readTriggerErrorLogs', () => {
  it('keeps only error entries with their optional content', () => {
    expect(
      readTriggerErrorLogs([
        { timestamp: '2026-01-01T00:00:00.000Z', eventType: 'info', message: 'Started' },
        {
          timestamp: '2026-01-01T00:00:01.000Z',
          eventType: 'error',
          message: 'Tool failed',
          content: 'tests failed',
        },
        {
          timestamp: '2026-01-01T00:00:02.000Z',
          eventType: 'error',
          message: 'Run failed',
        },
      ])
    ).toEqual([{ message: 'Tool failed', content: 'tests failed' }, { message: 'Run failed' }]);
  });
});
