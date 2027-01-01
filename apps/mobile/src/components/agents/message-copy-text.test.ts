import {
  type FilePart,
  type Part,
  type ReasoningPart,
  type TextPart,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';

import { collectCopyableText, hasCopyableText, messageTextParts } from './collect-copyable-text';

function makeTextPart(overrides: Partial<TextPart> = {}): TextPart {
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'text',
    text: '',
    ...overrides,
  };
}

function makeReasoningPart(overrides: Partial<ReasoningPart> = {}): ReasoningPart {
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'reasoning',
    text: '',
    time: { start: 0 },
    ...overrides,
  };
}

function makeFilePart(overrides: Partial<FilePart> = {}): FilePart {
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'file',
    mime: 'text/plain',
    url: 'x',
    ...overrides,
  };
}

function makeToolPart(tool: string, state: ToolPart['state']): ToolPart {
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool,
    state,
  };
}

function message(parts: Part[]): { parts: Part[] } {
  return { parts };
}

describe('collectCopyableText', () => {
  it('joins text parts and ignores non-text parts', () => {
    expect(
      collectCopyableText(
        message([makeTextPart({ text: 'Hello' }), makeFilePart(), makeTextPart({ text: 'world' })])
      )
    ).toBe('Hello\n\nworld');
  });

  it('returns empty string when no text parts', () => {
    expect(collectCopyableText(message([makeFilePart()]))).toBe('');
  });

  it('excludes synthetic snapshot-progress text parts from copy', () => {
    expect(
      collectCopyableText(
        message([
          makeTextPart({ text: '⠋ Initializing snapshot…', synthetic: true }),
          makeTextPart({ text: 'Real answer' }),
        ])
      )
    ).toBe('Real answer');
  });

  it('keeps non-synthetic text that mentions Initializing snapshot', () => {
    expect(
      collectCopyableText(
        message([makeTextPart({ text: 'Note: Initializing snapshot can take a while' })])
      )
    ).toBe('Note: Initializing snapshot can take a while');
  });

  it('keeps synthetic user optimistic text parts', () => {
    expect(
      collectCopyableText(message([makeTextPart({ text: 'User typed this', synthetic: true })]))
    ).toBe('User typed this');
  });

  it('includes reasoning text parts', () => {
    expect(
      collectCopyableText(
        message([
          makeTextPart({ text: 'First' }),
          makeReasoningPart({ text: 'I should think step by step.' }),
          makeTextPart({ text: 'Second' }),
        ])
      )
    ).toBe('First\n\nI should think step by step.\n\nSecond');
  });

  it('includes a bash tool part with command and output', () => {
    const part = makeToolPart('bash', {
      status: 'completed',
      input: { command: 'ls -la', description: 'List files' },
      output: 'total 0\ndrwxr-xr-x',
      title: 'bash',
      metadata: {},
      time: { start: 0, end: 1 },
    });
    expect(collectCopyableText(message([part]))).toBe(
      'bash\n{\n  "command": "ls -la",\n  "description": "List files"\n}\ntotal 0\ndrwxr-xr-x'
    );
  });

  it('includes a tool part with an error and no output', () => {
    const part = makeToolPart('read', {
      status: 'error',
      input: { filePath: '/missing.txt' },
      error: 'No such file or directory',
      time: { start: 0, end: 1 },
    });
    expect(collectCopyableText(message([part]))).toBe(
      `read\n{\n  "filePath": "/missing.txt"\n}\n${i18n.t('agentChat.collectCopyableText.errorPrefix', { error: 'No such file or directory' })}`
    );
  });

  it('notes truncation when a previewed tool part shortened its copied payload', () => {
    const base = makeToolPart('bash', {
      status: 'completed',
      input: { command: 'ls -la' },
      output: 'total 0',
      title: 'bash',
      metadata: {},
      time: { start: 0, end: 1 },
    });
    const part = {
      ...base,
      cloudDetail: {
        version: 1,
        revision: 2,
        omitted: ['output'],
        omittedCount: 1,
        omittedBytes: 4096,
      },
    } as unknown as ToolPart;
    expect(collectCopyableText(message([part]))).toBe(
      `bash\n{\n  "command": "ls -la"\n}\ntotal 0\n${i18n.t('common.contentTruncated')}`
    );
    const metadataOnly = {
      ...base,
      cloudDetail: {
        version: 1,
        revision: 2,
        omitted: ['metadata.extra'],
        omittedCount: 1,
        omittedBytes: 4096,
      },
    } as unknown as ToolPart;
    expect(collectCopyableText(message([metadataOnly]))).not.toContain(
      i18n.t('common.contentTruncated')
    );
    const contentOmitted = {
      ...base,
      cloudDetail: {
        version: 1,
        revision: 2,
        omitted: ['content.0.text'],
        omittedCount: 1,
        omittedBytes: 4096,
      },
    } as unknown as ToolPart;
    expect(collectCopyableText(message([contentOmitted]))).toBe(
      `bash\n{\n  "command": "ls -la"\n}\ntotal 0\n${i18n.t('common.contentTruncated')}`
    );
  });

  it('skips a tool part with no input, output, or error', () => {
    const part = makeToolPart('pending_tool', { status: 'pending', input: {}, raw: '' });
    expect(
      collectCopyableText(
        message([makeTextPart({ text: 'Hello' }), part, makeTextPart({ text: 'Goodbye' })])
      )
    ).toBe('Hello\n\nGoodbye');
  });
});

describe('messageTextParts — the Copy message payload', () => {
  it('keeps the message text alone, with no thinking or tool text around it', () => {
    const parts: Part[] = [
      makeReasoningPart({ text: 'I should think step by step.' }),
      makeTextPart({ text: 'Hello' }),
      makeToolPart('bash', {
        status: 'completed',
        input: { command: 'ls -la' },
        output: 'total 0',
        title: 'bash',
        metadata: {},
        time: { start: 0, end: 1 },
      }),
      makeTextPart({ text: 'world', id: 'part-2' }),
    ];
    expect(collectCopyableText({ parts: messageTextParts(parts) })).toBe('Hello\n\nworld');
  });

  it('drops injected server context and keeps the human prompt', () => {
    const parts: Part[] = [
      makeTextPart({
        id: 'context',
        text: '<cloud-agent-context session-id="workspace_123" />',
        synthetic: true,
      }),
      makeTextPart({ id: 'prompt', text: 'Fix the bug' }),
    ];
    expect(collectCopyableText({ parts: messageTextParts(parts) })).toBe('Fix the bug');
  });

  it('still drops the synthetic snapshot-progress text', () => {
    const parts: Part[] = [
      makeTextPart({ text: '⠋ Initializing snapshot…', synthetic: true }),
      makeTextPart({ text: 'Real answer' }),
    ];
    expect(collectCopyableText({ parts: messageTextParts(parts) })).toBe('Real answer');
  });

  it('offers no Copy message for a row whose parts are thinking and tools only', () => {
    const parts: Part[] = [
      makeReasoningPart({ text: 'thinking...' }),
      makeToolPart('read', { status: 'pending', input: {}, raw: '' }),
    ];
    expect(hasCopyableText({ parts: messageTextParts(parts) })).toBe(false);
  });
});

describe('hasCopyableText', () => {
  it('agrees with collectCopyableText for every copyable and non-copyable shape', () => {
    const cases: Part[][] = [
      [],
      [makeFilePart()],
      [makeTextPart({ text: 'Hello' })],
      [makeTextPart({ text: '' })],
      [makeTextPart({ text: '⠋ Initializing snapshot…', synthetic: true })],
      [makeTextPart({ text: 'Note: Initializing snapshot can take a while' })],
      [makeTextPart({ text: 'User typed this', synthetic: true })],
      [
        makeTextPart({ text: 'First' }),
        makeReasoningPart({ text: 'I should think step by step.' }),
        makeTextPart({ text: 'Second' }),
      ],
      [makeReasoningPart({ text: '' })],
      [
        makeToolPart('bash', {
          status: 'completed',
          input: { command: 'ls -la' },
          output: 'total 0',
          title: 'bash',
          metadata: {},
          time: { start: 0, end: 1 },
        }),
      ],
      [
        makeToolPart('read', {
          status: 'error',
          input: { filePath: '/missing.txt' },
          error: 'No such file or directory',
          time: { start: 0, end: 1 },
        }),
      ],
      [makeToolPart('pending_tool', { status: 'pending', input: {}, raw: '' })],
      [
        makeToolPart('completed_empty', {
          status: 'completed',
          input: {},
          output: '',
          title: 'completed_empty',
          metadata: {},
          time: { start: 0, end: 1 },
        }),
      ],
    ];

    for (const parts of cases) {
      expect(hasCopyableText(message(parts))).toBe(collectCopyableText(message(parts)).length > 0);
    }
  });

  it('counts a truncated-payload notice as copyable content', () => {
    const part = {
      ...makeToolPart('pending_tool', { status: 'pending', input: {}, raw: '' }),
      cloudDetail: {
        version: 1,
        revision: 2,
        omitted: ['output'],
        omittedCount: 1,
        omittedBytes: 4096,
      },
    } as unknown as ToolPart;
    const parts = [part];
    expect(collectCopyableText(message(parts)).length).toBeGreaterThan(0);
    expect(hasCopyableText(message(parts))).toBe(true);
  });

  it('is true for a long streamed reasoning part without joining it', () => {
    const long = 'x'.repeat(250_000);
    expect(hasCopyableText(message([makeReasoningPart({ text: long })]))).toBe(true);
  });
});
