/* eslint-disable jest/no-hooks, max-lines, sort-keys -- beforeEach clears the shared image store; fixture literals mirror SDK field order */
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssistantMessage, Part, StoredMessage, UserMessage } from '@kilocode/cloud-agent-sdk';
import {
  clearToolImages,
  MAX_TOOL_IMAGES,
  rememberToolImage,
} from '@/src/shared/agent-tool-images';
import {
  getStreamingTextPartId,
  isMessageStreaming,
  isSnapshotOnlyMessage,
  shouldShowWorkingIndicator,
  toAgentConversationItems,
} from './agents-conversation-adapter';

const userInfo = (id: string, overrides: Partial<UserMessage> = {}): UserMessage => ({
  agent: '',
  id,
  model: { modelID: 'test', providerID: 'kilo' },
  role: 'user',
  sessionID: 'ses-1',
  time: { created: 1000 },
  ...overrides,
});

const assistantInfo = (
  id: string,
  overrides: Partial<AssistantMessage> = {}
): AssistantMessage => ({
  agent: '',
  cost: 0,
  id,
  modelID: 'test',
  mode: 'code',
  parentID: 'msg-parent',
  path: { cwd: '/', root: '/' },
  providerID: 'kilo',
  role: 'assistant',
  sessionID: 'ses-1',
  time: { created: 2000 },
  tokens: { cache: { read: 0, write: 0 }, input: 0, output: 0, reasoning: 0 },
  ...overrides,
});

describe('agent conversation mapping', () => {
  beforeEach(() => {
    clearToolImages();
  });

  it('drops the synthetic snapshot progress part', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-snap'),
        parts: [
          {
            id: 'p-snap',
            messageID: 'msg-snap',
            sessionID: 'ses-1',
            synthetic: true,
            text: '⠋ Initializing snapshot…',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(toAgentConversationItems(messages)).toStrictEqual([]);
  });

  it('keeps a synthetic user text part that is not snapshot progress', () => {
    const messages: StoredMessage[] = [
      {
        info: userInfo('msg-queued'),
        parts: [
          {
            id: 'p-queued',
            messageID: 'msg-queued',
            sessionID: 'ses-1',
            synthetic: true,
            text: 'queued message',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(toAgentConversationItems(messages)).toStrictEqual([
      {
        event: { id: 'p-queued', role: 'user', text: 'queued message', type: 'message' },
        type: 'event',
      },
    ]);
  });

  it('drops a blank text part', () => {
    const messages: StoredMessage[] = [
      {
        info: userInfo('msg-blank'),
        parts: [
          {
            id: 'p-blank',
            messageID: 'msg-blank',
            sessionID: 'ses-1',
            text: '   ',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(toAgentConversationItems(messages)).toStrictEqual([]);
  });

  it('drops a blank reasoning part', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-blank-think'),
        parts: [
          {
            id: 'p-blank-think',
            messageID: 'msg-blank-think',
            sessionID: 'ses-1',
            text: ' \n ',
            time: { start: 2000 },
            type: 'reasoning' as const,
          },
        ],
      },
    ];
    expect(toAgentConversationItems(messages)).toStrictEqual([]);
  });

  it('maps a non-blank reasoning part to a thinking event', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-think'),
        parts: [
          {
            id: 'p-think',
            messageID: 'msg-think',
            sessionID: 'ses-1',
            text: 'Let me think',
            time: { start: 2000 },
            type: 'reasoning' as const,
          },
        ],
      },
    ];
    expect(toAgentConversationItems(messages)).toStrictEqual([
      { event: { id: 'p-think', text: 'Let me think', type: 'thinking' }, type: 'event' },
    ]);
  });

  it('maps text, reasoning, and tool parts in stored order', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-order'),
        parts: [
          {
            id: 'p-tool',
            callID: 'call-order',
            messageID: 'msg-order',
            sessionID: 'ses-1',
            state: {
              input: {},
              metadata: {},
              output: 'done',
              status: 'completed' as const,
              time: { end: 2100, start: 2000 },
              title: 'read',
            },
            tool: 'read',
            type: 'tool' as const,
          },
          {
            id: 'p-think',
            messageID: 'msg-order',
            sessionID: 'ses-1',
            text: 'thinking',
            time: { start: 2000 },
            type: 'reasoning' as const,
          },
          {
            id: 'p-text',
            messageID: 'msg-order',
            sessionID: 'ses-1',
            text: 'result text',
            type: 'text' as const,
          },
        ],
      },
    ];
    const items = toAgentConversationItems(messages);
    expect(items[0]?.type).toBe('tool-exchange');
    expect(items[1]).toStrictEqual({
      event: { id: 'p-think', text: 'thinking', type: 'thinking' },
      type: 'event',
    });
    expect(items[2]).toStrictEqual({
      event: { id: 'p-text', role: 'assistant', text: 'result text', type: 'message' },
      type: 'event',
    });
  });

  it('drops a step-start part', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-step'),
        parts: [
          {
            id: 'p-step',
            messageID: 'msg-step',
            sessionID: 'ses-1',
            type: 'step-start' as const,
          },
        ],
      },
    ];
    expect(toAgentConversationItems(messages)).toStrictEqual([]);
  });

  it('maps a running tool to a tool-exchange with no result', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-running'),
        parts: [
          {
            id: 'p-running',
            callID: 'call-running',
            messageID: 'msg-running',
            sessionID: 'ses-1',
            state: {
              input: { filePath: 'src/a.ts' },
              status: 'running' as const,
              time: { start: 2000 },
            },
            tool: 'read',
            type: 'tool' as const,
          },
        ],
      },
    ];
    const items = toAgentConversationItems(messages);
    expect(items).toHaveLength(1);
    expect(items[0]).toStrictEqual({
      toolCall: {
        arguments: { filePath: 'src/a.ts' },
        id: 'p-running',
        name: 'read',
        source: 'agent',
        type: 'tool-call',
      },
      type: 'tool-exchange',
    });
    expect('result' in items[0]!).toBe(false);
  });

  it('maps a completed tool with its title and output', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-completed'),
        parts: [
          {
            id: 'p-completed',
            callID: 'call-completed',
            messageID: 'msg-completed',
            sessionID: 'ses-1',
            state: {
              input: { filePath: 'src/a.ts' },
              metadata: {},
              output: 'file contents',
              status: 'completed' as const,
              time: { end: 2100, start: 2000 },
              title: 'src/a.ts',
            },
            tool: 'read',
            type: 'tool' as const,
          },
        ],
      },
    ];
    expect(toAgentConversationItems(messages)).toStrictEqual([
      {
        result: {
          id: 'p-completed-result',
          ok: true,
          toolCallId: 'p-completed',
          type: 'tool-result',
          value: 'file contents',
        },
        toolCall: {
          arguments: { filePath: 'src/a.ts' },
          id: 'p-completed',
          name: 'read',
          source: 'agent',
          title: 'src/a.ts',
          type: 'tool-call',
        },
        type: 'tool-exchange',
      },
    ]);
  });

  it('maps an errored tool to a failed exchange with the error text', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-error'),
        parts: [
          {
            id: 'p-error',
            callID: 'call-error',
            messageID: 'msg-error',
            sessionID: 'ses-1',
            state: {
              error: 'command not found',
              input: {},
              status: 'error' as const,
              time: { end: 2100, start: 2000 },
            },
            tool: 'bash',
            type: 'tool' as const,
          },
        ],
      },
    ];
    expect(toAgentConversationItems(messages)).toStrictEqual([
      {
        result: {
          error: 'command not found',
          id: 'p-error-result',
          ok: false,
          toolCallId: 'p-error',
          type: 'tool-result',
        },
        toolCall: {
          arguments: {},
          id: 'p-error',
          name: 'bash',
          source: 'agent',
          type: 'tool-call',
        },
        type: 'tool-exchange',
      },
    ]);
  });

  it('adds imageDataUrl for a completed tool with a remembered image', () => {
    rememberToolImage('p-shot', {
      dataUrl: 'data:image/png;base64,AAAA',
      mime: 'image/png',
    });
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-shot'),
        parts: [
          {
            id: 'p-shot',
            callID: 'call-shot',
            messageID: 'msg-shot',
            sessionID: 'ses-1',
            state: {
              input: { fullPage: false },
              metadata: {},
              output: 'captured',
              status: 'completed' as const,
              time: { end: 2100, start: 2000 },
              title: 'viewport',
            },
            tool: 'browser_screenshot',
            type: 'tool' as const,
          },
        ],
      },
    ];
    const items = toAgentConversationItems(messages);
    expect(items[0]).toMatchObject({
      result: {
        imageDataUrl: 'data:image/png;base64,AAAA',
        ok: true,
        toolCallId: 'p-shot',
        type: 'tool-result',
        value: 'captured',
      },
    });
  });
});

describe('streaming text part id', () => {
  it('returns the last text part id of the streaming assistant tail', () => {
    const messages: StoredMessage[] = [
      {
        info: userInfo('msg-user'),
        parts: [
          {
            id: 'p-user',
            messageID: 'msg-user',
            sessionID: 'ses-1',
            text: 'hello',
            type: 'text' as const,
          },
        ],
      },
      {
        info: assistantInfo('msg-stream'),
        parts: [
          {
            id: 'p-think',
            messageID: 'msg-stream',
            sessionID: 'ses-1',
            text: 'thinking',
            type: 'text' as const,
          },
          {
            id: 'p-tail',
            messageID: 'msg-stream',
            sessionID: 'ses-1',
            text: 'final',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(getStreamingTextPartId(messages)).toBe('p-tail');
  });

  it('skips a synthetic snapshot part that follows active assistant text', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-stream'),
        parts: [
          {
            id: 'p-real',
            messageID: 'msg-stream',
            sessionID: 'ses-1',
            text: 'real output',
            type: 'text' as const,
          },
          {
            id: 'p-snap',
            messageID: 'msg-stream',
            sessionID: 'ses-1',
            synthetic: true,
            text: '⠋ Initializing snapshot…',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(getStreamingTextPartId(messages)).toBe('p-real');
  });

  it('returns undefined when the streaming message has only a synthetic snapshot part', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-snap'),
        parts: [
          {
            id: 'p-snap',
            messageID: 'msg-snap',
            sessionID: 'ses-1',
            synthetic: true,
            text: '⠋ Initializing snapshot…',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(getStreamingTextPartId(messages)).toBeUndefined();
  });

  it('returns undefined on a completed transcript', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-done', {
          time: { completed: 2100, created: 2000 },
        }),
        parts: [
          {
            id: 'p-done',
            messageID: 'msg-done',
            sessionID: 'ses-1',
            text: 'done',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(getStreamingTextPartId(messages)).toBeUndefined();
  });

  it('returns undefined for an errored assistant message with no completed time', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-errored', {
          error: { data: { isRetryable: false, message: 'boom' }, name: 'APIError' },
        }),
        parts: [
          {
            id: 'p-errored',
            messageID: 'msg-errored',
            sessionID: 'ses-1',
            text: 'partial',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(getStreamingTextPartId(messages)).toBeUndefined();
    expect(isMessageStreaming(messages[0]!)).toBe(false);
  });
});

describe('working indicator', () => {
  it('shows while streaming a message with only synthetic snapshot progress', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-snap-live'),
        parts: [
          {
            id: 'p-snap-live',
            messageID: 'msg-snap-live',
            sessionID: 'ses-1',
            synthetic: true,
            text: '⠋ Initializing snapshot…',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(shouldShowWorkingIndicator(true, messages)).toBe(true);
  });

  it('hides while streaming a message with live assistant output', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-live'),
        parts: [
          {
            id: 'p-snap',
            messageID: 'msg-live',
            sessionID: 'ses-1',
            synthetic: true,
            text: '⠋ Initializing snapshot…',
            type: 'text' as const,
          },
          {
            id: 'p-live',
            messageID: 'msg-live',
            sessionID: 'ses-1',
            text: 'real output',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(shouldShowWorkingIndicator(true, messages)).toBe(false);
  });

  it('hides when the session is not streaming', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-idle'),
        parts: [
          {
            id: 'p-idle',
            messageID: 'msg-idle',
            sessionID: 'ses-1',
            synthetic: true,
            text: '⠋ Initializing snapshot…',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(shouldShowWorkingIndicator(false, messages)).toBe(false);
  });

  it('shows while streaming before any message exists', () => {
    expect(shouldShowWorkingIndicator(true, [])).toBe(true);
  });

  it('shows when the newest message is a completed assistant message', () => {
    const messages: StoredMessage[] = [
      {
        info: assistantInfo('msg-done', {
          time: { completed: 2100, created: 2000 },
        }),
        parts: [
          {
            id: 'p-done',
            messageID: 'msg-done',
            sessionID: 'ses-1',
            text: 'done',
            type: 'text' as const,
          },
        ],
      },
    ];
    expect(shouldShowWorkingIndicator(true, messages)).toBe(true);
  });
});

describe('snapshot-only message detection', () => {
  it('is true for a message made only of snapshot progress parts', () => {
    const message: StoredMessage = {
      info: assistantInfo('msg-snap'),
      parts: [
        {
          id: 'p-snap-1',
          messageID: 'msg-snap',
          sessionID: 'ses-1',
          synthetic: true,
          text: '⠋ Initializing snapshot…',
          type: 'text' as const,
        },
      ],
    };
    expect(isSnapshotOnlyMessage(message)).toBe(true);
  });

  it('is false when a message also carries live text', () => {
    const message: StoredMessage = {
      info: assistantInfo('msg-mixed'),
      parts: [
        {
          id: 'p-snap-2',
          messageID: 'msg-mixed',
          sessionID: 'ses-1',
          synthetic: true,
          text: '⠋ Initializing snapshot…',
          type: 'text' as const,
        },
        {
          id: 'p-mixed',
          messageID: 'msg-mixed',
          sessionID: 'ses-1',
          text: 'result',
          type: 'text' as const,
        },
      ],
    };
    expect(isSnapshotOnlyMessage(message)).toBe(false);
  });

  it('is false for a message with no parts', () => {
    const message: StoredMessage = {
      info: assistantInfo('msg-empty'),
      parts: [],
    };
    expect(isSnapshotOnlyMessage(message)).toBe(false);
  });
});

describe('conversation item memoization', () => {
  beforeEach(() => {
    clearToolImages();
  });

  it('reuses historical messages without re-reading their parts on streaming frames', () => {
    let historicalPartReads = 0;
    let historicalPartIndexReads = 0;
    const historicalPart = {
      id: 'p-history',
      messageID: 'msg-history',
      sessionID: 'ses-1',
      type: 'text' as const,
      get text() {
        historicalPartReads += 1;
        return 'history';
      },
    } as Extract<Part, { type: 'text' }>;
    const historicalParts = new Proxy<StoredMessage['parts']>([historicalPart], {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          historicalPartIndexReads += 1;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const historicalMessage: StoredMessage = {
      info: assistantInfo('msg-history', { time: { completed: 2100, created: 2000 } }),
      parts: historicalParts,
    };
    const streamingInfo = assistantInfo('msg-streaming');
    const firstStreamingPart = {
      id: 'p-first',
      messageID: 'msg-streaming',
      sessionID: 'ses-1',
      text: 'first',
      type: 'text' as const,
    };
    const firstFrame: StoredMessage = {
      info: streamingInfo,
      parts: [firstStreamingPart],
    };

    const first = toAgentConversationItems([historicalMessage, firstFrame]);
    const readsAfterFirst = historicalPartReads;
    const indexReadsAfterFirst = historicalPartIndexReads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    expect(indexReadsAfterFirst).toBeGreaterThan(0);

    const secondFrame: StoredMessage = {
      info: streamingInfo,
      parts: [
        firstStreamingPart,
        {
          id: 'p-second',
          messageID: 'msg-streaming',
          sessionID: 'ses-1',
          text: 'second',
          type: 'text' as const,
        },
      ],
    };
    const second = toAgentConversationItems([historicalMessage, secondFrame]);

    expect(second[0]).toBe(first[0]);
    expect(historicalPartReads).toBe(readsAfterFirst);
    expect(historicalPartIndexReads).toBe(indexReadsAfterFirst);
  });

  it('reuses unchanged parts inside an updated streaming message', () => {
    let stablePartReads = 0;
    const stablePart = {
      id: 'p-stable',
      messageID: 'msg-live',
      sessionID: 'ses-1',
      type: 'text' as const,
      get text() {
        stablePartReads += 1;
        return 'stable';
      },
    } as Extract<Part, { type: 'text' }>;
    const info = assistantInfo('msg-live');
    const first = toAgentConversationItems([
      {
        info,
        parts: [stablePart],
      },
    ]);
    const readsAfterFirst = stablePartReads;
    expect(readsAfterFirst).toBeGreaterThan(0);

    const second = toAgentConversationItems([
      {
        info,
        parts: [
          stablePart,
          {
            id: 'p-new',
            messageID: 'msg-live',
            sessionID: 'ses-1',
            text: 'new',
            type: 'text' as const,
          },
        ],
      },
    ]);

    expect(second[0]).toBe(first[0]);
    expect(second[1]).toMatchObject({
      event: { id: 'p-new', role: 'assistant', text: 'new', type: 'message' },
      type: 'event',
    });
    expect(stablePartReads).toBe(readsAfterFirst);
  });

  it('invalidates completed tool items when tool images are remembered and cleared', () => {
    const message: StoredMessage = {
      info: assistantInfo('msg-image', { time: { completed: 2100, created: 2000 } }),
      parts: [
        {
          id: 'p-image',
          callID: 'call-image',
          messageID: 'msg-image',
          sessionID: 'ses-1',
          state: {
            input: {},
            metadata: {},
            output: 'captured',
            status: 'completed' as const,
            time: { end: 2100, start: 2000 },
            title: 'viewport',
          },
          tool: 'browser_screenshot',
          type: 'tool' as const,
        },
      ],
    };
    const initial = toAgentConversationItems([message]);
    expect('imageDataUrl' in (initial[0] as unknown as { result: object }).result).toBe(false);

    rememberToolImage('p-image', {
      dataUrl: 'data:image/png;base64,IMAGE',
      mime: 'image/png',
    });
    const withImage = toAgentConversationItems([message]);
    expect(withImage[0]).not.toBe(initial[0]);
    expect(withImage[0]).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,IMAGE' },
    });

    clearToolImages();
    const cleared = toAgentConversationItems([message]);
    expect(cleared[0]).not.toBe(withImage[0]);
    expect('imageDataUrl' in (cleared[0] as unknown as { result: object }).result).toBe(false);
  });

  it('invalidates completed tool items when their remembered image is evicted', () => {
    rememberToolImage('p-evicted', {
      dataUrl: 'data:image/png;base64,OLD',
      mime: 'image/png',
    });
    const message: StoredMessage = {
      info: assistantInfo('msg-evicted', { time: { completed: 2100, created: 2000 } }),
      parts: [
        {
          id: 'p-evicted',
          callID: 'call-evicted',
          messageID: 'msg-evicted',
          sessionID: 'ses-1',
          state: {
            input: {},
            metadata: {},
            output: 'captured',
            status: 'completed' as const,
            time: { end: 2100, start: 2000 },
            title: 'viewport',
          },
          tool: 'browser_screenshot',
          type: 'tool' as const,
        },
      ],
    };
    const withImage = toAgentConversationItems([message]);
    expect(withImage[0]).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,OLD' },
    });

    for (let index = 0; index < MAX_TOOL_IMAGES; index += 1) {
      rememberToolImage(`p-filler-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    const afterEviction = toAgentConversationItems([message]);
    expect(afterEviction[0]).not.toBe(withImage[0]);
    expect(
      'imageDataUrl' in (afterEviction[0] as unknown as { result: object }).result
    ).toBe(false);
  });

  it('keeps non-completed-tool messages cached across tool image updates', () => {
    const info = assistantInfo('msg-running-tool');
    const messages: StoredMessage[] = [
      {
        info,
        parts: [
          {
            id: 'p-running-tool',
            callID: 'call-running-tool',
            messageID: 'msg-running-tool',
            sessionID: 'ses-1',
            state: {
              input: {},
              status: 'running' as const,
              time: { start: 2000 },
            },
            tool: 'read',
            type: 'tool' as const,
          },
        ],
      },
    ];
    const initial = toAgentConversationItems(messages);
    rememberToolImage('p-unrelated', {
      dataUrl: 'data:image/png;base64,OTHER',
      mime: 'image/png',
    });
    expect(toAgentConversationItems(messages)[0]).toBe(initial[0]);
    clearToolImages();
    expect(toAgentConversationItems(messages)[0]).toBe(initial[0]);
  });
});
