/* eslint-disable jest/no-hooks, max-lines, sort-keys, vitest/max-expects -- beforeEach clears the shared image store; fixture literals mirror SDK field order */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage, Part, StoredMessage, UserMessage } from '@kilocode/cloud-agent-sdk';
import {
  clearToolImages,
  MAX_TOOL_IMAGES,
  rememberToolImage,
  TOOL_IMAGE_CHANGE_JOURNAL_MAX_ENTRIES,
  TOOL_IMAGE_CHANGE_JOURNAL_TTL_MS,
} from '@/src/shared/agent-tool-images';
import {
  AGENT_CONVERSATION_CACHE_MAX_ENTRIES,
  AGENT_CONVERSATION_CACHE_TTL_MS,
  clearAgentConversationCache,
  getStreamingTextPartId,
  isMessageStreaming,
  isSnapshotOnlyMessage,
  shouldShowWorkingIndicator,
  toAgentConversationItemList,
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

const completedToolPart = (
  id: string,
  counter?: { reads: number }
): Extract<Part, { type: 'tool' }> => {
  const state = {
    input: { path: `src/${id}.ts` },
    metadata: {},
    output: `output-${id}`,
    status: 'completed' as const,
    time: { end: 2100, start: 2000 },
    title: 'read',
  };
  return {
    callID: `call-${id}`,
    id,
    get state() {
      if (counter !== undefined) {
        counter.reads += 1;
      }
      return state;
    },
    messageID: `msg-${id}`,
    sessionID: 'ses-1',
    tool: 'read',
    type: 'tool' as const,
  } as Extract<Part, { type: 'tool' }>;
};

describe('agent conversation mapping', () => {
  beforeEach(() => {
    clearToolImages();
    clearAgentConversationCache();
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
  const hasImageDataUrl = (
    item: ReturnType<typeof toAgentConversationItems>[number] | undefined
  ): boolean => item?.type === 'tool-exchange' && item.result?.imageDataUrl !== undefined;

  const countArrayReads = (
    messages: StoredMessage[]
  ): { messages: StoredMessage[]; reads: () => number } => {
    let reads = 0;
    const proxy = new Proxy(messages, {
      get(target, property, receiver) {
        reads += 1;
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    return { messages: proxy, reads: () => reads };
  };

  beforeEach(() => {
    clearToolImages();
    clearAgentConversationCache();
  });

  it('reuses historical messages without re-reading their parts on streaming frames', () => {
    let historicalPartReads = 0;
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
        historicalPartReads += 1;
        return Reflect.get(target, property, receiver) as unknown;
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
    expect(readsAfterFirst).toBeGreaterThan(0);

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
    expect(hasImageDataUrl(initial[0])).toBe(false);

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
    expect(hasImageDataUrl(cleared[0])).toBe(false);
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
    expect(hasImageDataUrl(afterEviction[0])).toBe(false);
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

  it('returns an immutable indexed item list across streaming appends', () => {
    const staticMessage: StoredMessage = {
      info: assistantInfo('msg-static', { time: { completed: 2100, created: 2000 } }),
      parts: [
        {
          id: 'p-static',
          messageID: 'msg-static',
          sessionID: 'ses-1',
          text: 'static',
          type: 'text' as const,
        },
      ],
    };
    const staticMessages = [staticMessage];
    const info = assistantInfo('msg-stream');
    const firstPart = {
      id: 'p-one',
      messageID: 'msg-stream',
      sessionID: 'ses-1',
      text: 'one',
      type: 'text' as const,
    };
    const first = toAgentConversationItemList(staticMessages, [{ info, parts: [firstPart] }]);

    expect(first).toHaveLength(2);
    expect(first.at(0)).toMatchObject({
      event: { id: 'p-static', role: 'assistant', text: 'static' },
    });
    expect(first.at(1)).toBe(first.at(-1));
    expect(first.at(2)).toBeUndefined();
    expect(first.at(-3)).toBeUndefined();
    expect(first.at(0.5)).toBeUndefined();

    const firstStatic = first.at(0);
    const firstTail = first.at(1);
    const secondPart = {
      id: 'p-two',
      messageID: 'msg-stream',
      sessionID: 'ses-1',
      text: 'two',
      type: 'text' as const,
    };
    const second = toAgentConversationItemList(staticMessages, [
      { info, parts: [firstPart, secondPart] },
    ]);

    expect(second).toHaveLength(3);
    expect(second.at(0)).toBe(firstStatic);
    expect(second.at(1)).toBe(firstTail);
    expect(second.at(2)).toMatchObject({ event: { id: 'p-two', text: 'two' } });
    expect(first).toHaveLength(2);
    expect(first.at(1)).toBe(firstTail);
    expect(first.at(2)).toBeUndefined();
  });

  it('reuses static prefix and multi-part tail without touching historical or stable part data', () => {
    let stableReads = 0;
    const stablePart = {
      get text() {
        stableReads += 1;
        return 'stable';
      },
      get type() {
        stableReads += 1;
        return 'text' as const;
      },
      id: 'p-stable',
      messageID: 'msg-live',
      sessionID: 'ses-1',
    } as Extract<Part, { type: 'text' }>;
    const historicalMessage: StoredMessage = {
      info: assistantInfo('msg-history', { time: { completed: 2100, created: 2000 } }),
      parts: [
        {
          id: 'p-history',
          messageID: 'msg-history',
          sessionID: 'ses-1',
          text: 'history',
          type: 'text',
        },
      ],
    };
    const countedStatic = countArrayReads([historicalMessage]);
    const info = assistantInfo('msg-live');
    const activePart = {
      id: 'p-active',
      messageID: 'msg-live',
      sessionID: 'ses-1',
      text: 'one',
      type: 'text' as const,
    };
    const first = toAgentConversationItemList(countedStatic.messages, [
      { info, parts: [stablePart, activePart] },
    ]);
    const staticReadsAfterFirst = countedStatic.reads();
    const stableReadsAfterFirst = stableReads;
    expect(staticReadsAfterFirst).toBeGreaterThan(0);
    expect(stableReadsAfterFirst).toBeGreaterThan(0);

    let activeReads = 0;
    const activePartTwo = {
      get text() {
        activeReads += 1;
        return 'two';
      },
      get type() {
        activeReads += 1;
        return 'text' as const;
      },
      id: 'p-active',
      messageID: 'msg-live',
      sessionID: 'ses-1',
    } as Extract<Part, { type: 'text' }>;
    const second = toAgentConversationItemList(countedStatic.messages, [
      { info, parts: [stablePart, activePartTwo] },
    ]);
    expect(countedStatic.reads()).toBe(staticReadsAfterFirst);
    expect(stableReads).toBe(stableReadsAfterFirst);
    expect(second.at(0)).toBe(first.at(0));
    expect(second.at(1)).toBe(first.at(1));
    expect(second.at(2)).toMatchObject({ event: { id: 'p-active', text: 'two' } });

    const activeReadsAfterSecond = activeReads;
    const thirdPart = {
      id: 'p-third',
      messageID: 'msg-live',
      sessionID: 'ses-1',
      text: 'three',
      type: 'text' as const,
    };
    const third = toAgentConversationItemList(countedStatic.messages, [
      { info, parts: [stablePart, activePartTwo, thirdPart] },
    ]);
    expect(countedStatic.reads()).toBe(staticReadsAfterFirst);
    expect(stableReads).toBe(stableReadsAfterFirst);
    expect(activeReads).toBe(activeReadsAfterSecond);
    expect(third).toHaveLength(4);
    expect(third.at(2)).toBe(second.at(2));
    expect(third.at(3)).toMatchObject({ event: { id: 'p-third', text: 'three' } });
  });

  it('falls back to exact items on middle edits, deletions, prepends, and role changes', () => {
    const info = assistantInfo('msg-edit');
    const p1 = {
      id: 'p-1',
      messageID: 'msg-edit',
      sessionID: 'ses-1',
      text: 'one',
      type: 'text' as const,
    };
    const p2 = {
      id: 'p-2',
      messageID: 'msg-edit',
      sessionID: 'ses-1',
      text: 'middle',
      type: 'text' as const,
    };
    const p3 = {
      id: 'p-3',
      messageID: 'msg-edit',
      sessionID: 'ses-1',
      text: 'three',
      type: 'text' as const,
    };
    const first = toAgentConversationItemList([], [{ info, parts: [p1, p2, p3] }]);
    const edited = toAgentConversationItemList(
      [],
      [{ info, parts: [p1, { ...p2, text: 'middle changed' }, p3] }]
    );
    expect(edited.at(1)).toMatchObject({ event: { id: 'p-2', text: 'middle changed' } });
    expect(first.at(1)).toMatchObject({ event: { id: 'p-2', text: 'middle' } });
    expect(edited).toHaveLength(3);

    const deleted = toAgentConversationItemList([], [{ info, parts: [p1] }]);
    expect(deleted).toHaveLength(1);
    expect(deleted.at(0)).toMatchObject({ event: { id: 'p-1' } });

    const roleChanged = toAgentConversationItemList(
      [],
      [{ info: userInfo('msg-edit'), parts: [p1] }]
    );
    expect(roleChanged.at(0)).toMatchObject({ event: { id: 'p-1', role: 'user' } });

    const laterStatic: StoredMessage = {
      info: assistantInfo('msg-later', { time: { completed: 2100, created: 2000 } }),
      parts: [p2],
    };
    const prependedStatic: StoredMessage = {
      info: assistantInfo('msg-older', { time: { completed: 2000, created: 1900 } }),
      parts: [p3],
    };
    const initialStatic = toAgentConversationItemList([laterStatic]);
    const prepended = toAgentConversationItemList([prependedStatic, laterStatic]);
    expect(prepended).toHaveLength(2);
    expect(prepended.at(0)).toMatchObject({ event: { id: 'p-3' } });
    expect(prepended.at(1)).toMatchObject({ event: { id: 'p-2' } });
    expect(initialStatic).toHaveLength(1);
  });

  it('invalidates completed tool items in cached lists on image updates and eviction', () => {
    const toolMessage: StoredMessage = {
      info: assistantInfo('msg-list-tool', { time: { completed: 2100, created: 2000 } }),
      parts: [
        {
          callID: 'call-list-tool',
          id: 'p-list-tool',
          messageID: 'msg-list-tool',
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
    const toolMessages = [toolMessage];
    const initial = toAgentConversationItemList(toolMessages);
    expect(hasImageDataUrl(initial.at(0))).toBe(false);

    rememberToolImage('p-list-tool', {
      dataUrl: 'data:image/png;base64,LIST',
      mime: 'image/png',
    });
    const withImage = toAgentConversationItemList(toolMessages);
    expect(withImage.at(0)).not.toBe(initial.at(0));
    expect(withImage.at(0)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,LIST' },
    });

    for (let index = 0; index < MAX_TOOL_IMAGES; index += 1) {
      rememberToolImage(`p-list-filler-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    const afterEviction = toAgentConversationItemList(toolMessages);
    expect(afterEviction.at(0)).not.toBe(withImage.at(0));
    expect(hasImageDataUrl(afterEviction.at(0))).toBe(false);

    rememberToolImage('p-list-tool', {
      dataUrl: 'data:image/png;base64,AGAIN',
      mime: 'image/png',
    });
    const withImageAgain = toAgentConversationItemList(toolMessages);
    clearToolImages();
    const cleared = toAgentConversationItemList(toolMessages);
    expect(cleared.at(0)).not.toBe(withImageAgain.at(0));
    expect(hasImageDataUrl(cleared.at(0))).toBe(false);
  });

  it('invalidates completed tool items in cached tail messages on image updates', () => {
    const tailMessage: StoredMessage = {
      info: assistantInfo('msg-tail-tool', { time: { completed: 2100, created: 2000 } }),
      parts: [
        {
          callID: 'call-tail-tool',
          id: 'p-tail-tool',
          messageID: 'msg-tail-tool',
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
    const tailMessages = [tailMessage];
    const initial = toAgentConversationItemList([], tailMessages);
    expect(hasImageDataUrl(initial.at(0))).toBe(false);

    rememberToolImage('p-tail-tool', {
      dataUrl: 'data:image/png;base64,TAIL',
      mime: 'image/png',
    });
    const withImage = toAgentConversationItemList([], tailMessages);
    expect(withImage.at(0)).not.toBe(initial.at(0));
    expect(withImage.at(0)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,TAIL' },
    });

    clearToolImages();
    const cleared = toAgentConversationItemList([], tailMessages);
    expect(cleared.at(0)).not.toBe(withImage.at(0));
    expect(hasImageDataUrl(cleared.at(0))).toBe(false);
  });

  it('keeps cached prefix and tail entries without completed tools across tool image updates', () => {
    const staticMessage: StoredMessage = {
      info: assistantInfo('msg-preserved-static', { time: { completed: 2100, created: 2000 } }),
      parts: [
        {
          id: 'p-preserved-static',
          messageID: 'msg-preserved-static',
          sessionID: 'ses-1',
          text: 'static',
          type: 'text',
        },
      ],
    };
    const countedStatic = countArrayReads([staticMessage]);
    let tailReads = 0;
    const tailPart = {
      get text() {
        tailReads += 1;
        return 'live';
      },
      id: 'p-preserved-tail',
      messageID: 'msg-preserved-tail',
      sessionID: 'ses-1',
      type: 'text' as const,
    } as Extract<Part, { type: 'text' }>;
    const tailInfo = assistantInfo('msg-preserved-tail');
    const initial = toAgentConversationItemList(countedStatic.messages, [
      { info: tailInfo, parts: [tailPart] },
    ]);
    const staticReadsAfter = countedStatic.reads();
    const tailReadsAfter = tailReads;

    rememberToolImage('p-unrelated-list', {
      dataUrl: 'data:image/png;base64,OTHER',
      mime: 'image/png',
    });
    const afterRemember = toAgentConversationItemList(countedStatic.messages, [
      { info: tailInfo, parts: [tailPart] },
    ]);
    expect(countedStatic.reads()).toBe(staticReadsAfter);
    expect(tailReads).toBe(tailReadsAfter);
    expect(afterRemember.at(0)).toBe(initial.at(0));
    expect(afterRemember.at(1)).toBe(initial.at(1));

    clearToolImages();
    const afterClear = toAgentConversationItemList(countedStatic.messages, [
      { info: tailInfo, parts: [tailPart] },
    ]);
    expect(countedStatic.reads()).toBe(staticReadsAfter);
    expect(tailReads).toBe(tailReadsAfter);
    expect(afterClear.at(1)).toBe(initial.at(1));
  });

  it('expires cached prefixes after TTL and clears them explicitly', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const staticMessage: StoredMessage = {
        info: assistantInfo('msg-ttl', { time: { completed: 2100, created: 2000 } }),
        parts: [
          {
            id: 'p-ttl',
            messageID: 'msg-ttl',
            sessionID: 'ses-1',
            text: 'ttl',
            type: 'text',
          },
        ],
      };
      const countedStatic = countArrayReads([staticMessage]);
      const tailMessage: StoredMessage = {
        info: assistantInfo('msg-ttl-tail'),
        parts: [
          {
            id: 'p-ttl-tail',
            messageID: 'msg-ttl-tail',
            sessionID: 'ses-1',
            text: 'tail',
            type: 'text',
          },
        ],
      };
      toAgentConversationItemList(countedStatic.messages, [tailMessage]);
      const readsAfterFirst = countedStatic.reads();
      expect(readsAfterFirst).toBeGreaterThan(0);

      toAgentConversationItemList(countedStatic.messages, [tailMessage]);
      expect(countedStatic.reads()).toBe(readsAfterFirst);

      nowSpy.mockReturnValue(1000 + AGENT_CONVERSATION_CACHE_TTL_MS);
      toAgentConversationItemList(countedStatic.messages, [tailMessage]);
      const readsAfterTtl = countedStatic.reads();
      expect(readsAfterTtl).toBeGreaterThan(readsAfterFirst);

      clearAgentConversationCache();
      toAgentConversationItemList(countedStatic.messages, [tailMessage]);
      expect(countedStatic.reads()).toBeGreaterThan(readsAfterTtl);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('sweeps expired entries that are never queried again', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const makeStaticMessage = (id: string): StoredMessage => ({
        info: assistantInfo(id, { time: { completed: 2100, created: 2000 } }),
        parts: [
          {
            id: `p-${id}`,
            messageID: id,
            sessionID: 'ses-1',
            text: id,
            type: 'text',
          },
        ],
      });
      const makeTailMessage = (id: string): StoredMessage => ({
        info: assistantInfo(id),
        parts: [
          {
            id: `p-${id}`,
            messageID: id,
            sessionID: 'ses-1',
            text: id,
            type: 'text',
          },
        ],
      });
      const retiredStatic = countArrayReads([makeStaticMessage('msg-retired')]);
      const retiredTail = makeTailMessage('msg-retired-tail');
      toAgentConversationItemList(retiredStatic.messages, [retiredTail]);
      const readsAfterFirst = retiredStatic.reads();
      expect(readsAfterFirst).toBeGreaterThan(0);

      nowSpy.mockReturnValue(1000 + AGENT_CONVERSATION_CACHE_TTL_MS);
      toAgentConversationItemList(countArrayReads([makeStaticMessage('msg-fresh')]).messages, [
        makeTailMessage('msg-fresh-tail'),
      ]);

      nowSpy.mockReturnValue(1000);
      toAgentConversationItemList(retiredStatic.messages, [retiredTail]);
      expect(retiredStatic.reads()).toBeGreaterThan(readsAfterFirst);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('evicts the oldest cached prefix past the entry bound', () => {
    const firstMessage: StoredMessage = {
      info: assistantInfo('msg-bound-first', { time: { completed: 2100, created: 2000 } }),
      parts: [
        {
          id: 'p-bound-first',
          messageID: 'msg-bound-first',
          sessionID: 'ses-1',
          text: 'first',
          type: 'text',
        },
      ],
    };
    const firstStatic = countArrayReads([firstMessage]);
    const tailMessage: StoredMessage = {
      info: assistantInfo('msg-bound-tail'),
      parts: [
        {
          id: 'p-bound-tail',
          messageID: 'msg-bound-tail',
          sessionID: 'ses-1',
          text: 'tail',
          type: 'text',
        },
      ],
    };
    toAgentConversationItemList(firstStatic.messages, [tailMessage]);
    const readsAfterFirst = firstStatic.reads();

    for (let index = 0; index < AGENT_CONVERSATION_CACHE_MAX_ENTRIES; index += 1) {
      const message: StoredMessage = {
        info: assistantInfo(`msg-bound-${index}`),
        parts: [
          {
            id: `p-bound-${index}`,
            messageID: `msg-bound-${index}`,
            sessionID: 'ses-1',
            text: `bound ${index}`,
            type: 'text',
          },
        ],
      };
      const staticArray = countArrayReads([message]);
      toAgentConversationItemList(staticArray.messages, [tailMessage]);
    }

    toAgentConversationItemList(firstStatic.messages, [tailMessage]);
    expect(firstStatic.reads()).toBeGreaterThan(readsAfterFirst);
  });

  it('updates only completed tools whose images changed and preserves unrelated tool identity', () => {
    const changedReads = { reads: 0 };
    const unrelatedReads = { reads: 0 };
    const message: StoredMessage = {
      info: assistantInfo('msg-tool-images', { time: { completed: 2100, created: 2000 } }),
      parts: [
        completedToolPart('p-changed', changedReads),
        completedToolPart('p-unrelated', unrelatedReads),
      ],
    };
    const initial = toAgentConversationItems([message]);
    const unrelatedReadsAfterInitial = unrelatedReads.reads;
    expect(unrelatedReadsAfterInitial).toBeGreaterThan(0);

    rememberToolImage('p-changed', {
      dataUrl: 'data:image/png;base64,ONE',
      mime: 'image/png',
    });
    const withImage = toAgentConversationItems([message]);
    expect(withImage[0]).toMatchObject({ result: { imageDataUrl: 'data:image/png;base64,ONE' } });
    expect(withImage[0]).not.toBe(initial[0]);
    expect(withImage[1]).toBe(initial[1]);
    expect(hasImageDataUrl(initial[0])).toBe(false);
    expect(unrelatedReads.reads).toBe(unrelatedReadsAfterInitial);

    const changedReadsAfterAttach = changedReads.reads;
    rememberToolImage('p-changed', {
      dataUrl: 'data:image/png;base64,TWO',
      mime: 'image/png',
    });
    const replaced = toAgentConversationItems([message]);
    expect(replaced[0]).toMatchObject({ result: { imageDataUrl: 'data:image/png;base64,TWO' } });
    expect(withImage[0]).toMatchObject({ result: { imageDataUrl: 'data:image/png;base64,ONE' } });
    expect(replaced[1]).toBe(initial[1]);
    expect(unrelatedReads.reads).toBe(unrelatedReadsAfterInitial);
    expect(changedReads.reads).toBeGreaterThan(changedReadsAfterAttach);

    clearToolImages();
    const cleared = toAgentConversationItems([message]);
    expect(hasImageDataUrl(cleared[0])).toBe(false);
    expect(cleared[1]).toBe(initial[1]);
    expect(unrelatedReads.reads).toBe(unrelatedReadsAfterInitial);
  });

  it('keeps cached tool items for invalid and identical image writes', () => {
    const reads = { reads: 0 };
    const message: StoredMessage = {
      info: assistantInfo('msg-same-image', { time: { completed: 2100, created: 2000 } }),
      parts: [completedToolPart('p-same', reads)],
    };
    const initial = toAgentConversationItems([message]);
    const readsAfterInitial = reads.reads;
    expect(readsAfterInitial).toBeGreaterThan(0);

    rememberToolImage('p-same', {
      dataUrl: 'data:text/plain;base64,AA==',
      mime: 'text/plain',
    });
    rememberToolImage('p-same', {
      dataUrl: 'https://example.com/shot.png',
      mime: 'image/png',
    });
    expect(toAgentConversationItems([message])[0]).toBe(initial[0]);
    expect(reads.reads).toBe(readsAfterInitial);

    rememberToolImage('p-same', {
      dataUrl: 'data:image/png;base64,SAME',
      mime: 'image/png',
    });
    const withImage = toAgentConversationItems([message]);
    expect(withImage[0]).toMatchObject({ result: { imageDataUrl: 'data:image/png;base64,SAME' } });
    const readsAfterAttach = reads.reads;
    expect(readsAfterAttach).toBeGreaterThan(readsAfterInitial);

    rememberToolImage('p-same', {
      dataUrl: 'data:image/png;base64,SAME',
      mime: 'image/png',
    });
    const repeated = toAgentConversationItems([message]);
    expect(repeated[0]).toBe(withImage[0]);
    expect(reads.reads).toBe(readsAfterAttach);
  });

  it('updates only the affected historical tool and keeps other historical items stable', () => {
    const changedReads = { reads: 0 };
    const stableReads = { reads: 0 };
    const staticMessages: StoredMessage[] = [
      {
        info: assistantInfo('msg-static-a', { time: { completed: 2100, created: 2000 } }),
        parts: [completedToolPart('p-static-a', changedReads)],
      },
      {
        info: assistantInfo('msg-static-b', { time: { completed: 2100, created: 2000 } }),
        parts: [completedToolPart('p-static-b', stableReads)],
      },
    ];
    const initial = toAgentConversationItemList(staticMessages);
    const stableReadsAfterInitial = stableReads.reads;
    const stableItem = initial.at(1);
    expect(initial.at(0)).toBeDefined();
    expect(stableItem).toBeDefined();

    rememberToolImage('p-static-a', {
      dataUrl: 'data:image/png;base64,STATIC',
      mime: 'image/png',
    });
    const withImage = toAgentConversationItemList(staticMessages);
    expect(withImage.at(0)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,STATIC' },
    });
    expect(withImage.at(0)).not.toBe(initial.at(0));
    expect(withImage.at(1)).toBe(stableItem);
    expect(hasImageDataUrl(initial.at(0))).toBe(false);
    expect(stableReads.reads).toBe(stableReadsAfterInitial);

    for (let index = 0; index < MAX_TOOL_IMAGES; index += 1) {
      rememberToolImage(`p-static-filler-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    const afterEviction = toAgentConversationItemList(staticMessages);
    expect(hasImageDataUrl(afterEviction.at(0))).toBe(false);
    expect(afterEviction.at(1)).toBe(stableItem);
    expect(stableReads.reads).toBe(stableReadsAfterInitial);
    expect(withImage.at(0)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,STATIC' },
    });
  });

  it('updates committed and tail tool images in streaming messages, including duplicate part ids', () => {
    const otherReads = { reads: 0 };
    const committedDupReads = { reads: 0 };
    const tailDupReads = { reads: 0 };
    const info = assistantInfo('msg-stream-images');
    const otherPart = completedToolPart('p-stream-other', otherReads);
    const committedDup = completedToolPart('p-stream-dup', committedDupReads);
    const tailDup = completedToolPart('p-stream-dup', tailDupReads);
    const firstText = {
      id: 'p-stream-text',
      messageID: info.id,
      sessionID: 'ses-1',
      text: 'one',
      type: 'text' as const,
    };
    const makeMessage = (parts: Part[]): StoredMessage => ({ info, parts });
    const initial = toAgentConversationItemList(
      [],
      [makeMessage([otherPart, committedDup, tailDup])]
    );
    const otherReadsAfterInitial = otherReads.reads;
    const otherItem = initial.at(0);
    expect(otherReadsAfterInitial).toBeGreaterThan(0);
    expect(initial.at(1)).toBeDefined();
    expect(initial.at(2)).toBeDefined();
    expect(hasImageDataUrl(initial.at(1))).toBe(false);
    expect(hasImageDataUrl(initial.at(2))).toBe(false);

    rememberToolImage('p-stream-dup', {
      dataUrl: 'data:image/png;base64,DUP',
      mime: 'image/png',
    });
    const withDupImage = toAgentConversationItemList(
      [],
      [makeMessage([otherPart, committedDup, tailDup])]
    );
    expect(withDupImage.at(0)).toBe(otherItem);
    expect(withDupImage.at(1)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,DUP' },
    });
    expect(withDupImage.at(2)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,DUP' },
    });
    expect(withDupImage.at(1)).not.toBe(initial.at(1));
    expect(withDupImage.at(2)).not.toBe(initial.at(2));
    expect(otherReads.reads).toBe(otherReadsAfterInitial);
    expect(hasImageDataUrl(initial.at(1))).toBe(false);
    expect(hasImageDataUrl(initial.at(2))).toBe(false);

    const appended = toAgentConversationItemList(
      [],
      [makeMessage([otherPart, committedDup, tailDup, firstText])]
    );
    expect(appended.at(0)).toBe(otherItem);
    expect(appended.at(1)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,DUP' },
    });
    expect(appended.at(2)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,DUP' },
    });
    const textItem = appended.at(3);
    expect(textItem).toMatchObject({ event: { id: 'p-stream-text', text: 'one' } });

    rememberToolImage('p-stream-dup', {
      dataUrl: 'data:image/png;base64,DUP-NEXT',
      mime: 'image/png',
    });
    const replaced = toAgentConversationItemList(
      [],
      [makeMessage([otherPart, committedDup, tailDup, firstText])]
    );
    expect(replaced.at(0)).toBe(otherItem);
    expect(replaced.at(1)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,DUP-NEXT' },
    });
    expect(replaced.at(2)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,DUP-NEXT' },
    });
    expect(replaced.at(3)).toBe(textItem);
    expect(otherReads.reads).toBe(otherReadsAfterInitial);

    clearToolImages();
    const cleared = toAgentConversationItemList(
      [],
      [makeMessage([otherPart, committedDup, tailDup, firstText])]
    );
    expect(cleared.at(0)).toBe(otherItem);
    expect(hasImageDataUrl(cleared.at(1))).toBe(false);
    expect(hasImageDataUrl(cleared.at(2))).toBe(false);
    expect(cleared.at(3)).toBe(textItem);
    expect(otherReads.reads).toBe(otherReadsAfterInitial);
    expect(withDupImage.at(1)).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,DUP' },
    });
  });

  it('reuses historical and streaming completed tools when unrelated images change', () => {
    const historyReads = { reads: 0 };
    const tailToolReads = { reads: 0 };
    const historyMessage: StoredMessage = {
      info: assistantInfo('msg-history-tool', { time: { completed: 2100, created: 2000 } }),
      parts: [completedToolPart('p-history-tool', historyReads)],
    };
    const countedStatic = countArrayReads([historyMessage]);
    const info = assistantInfo('msg-stream-tool');
    const tailTool = completedToolPart('p-tail-tool', tailToolReads);
    const makeStreamingMessage = (text: string): StoredMessage => ({
      info,
      parts: [
        tailTool,
        {
          id: 'p-stream-tail-text',
          messageID: info.id,
          sessionID: 'ses-1',
          text,
          type: 'text' as const,
        },
      ],
    });
    const first = toAgentConversationItemList(countedStatic.messages, [
      makeStreamingMessage('one'),
    ]);
    const staticReadsAfterFirst = countedStatic.reads();
    const historyReadsAfterFirst = historyReads.reads;
    const tailToolReadsAfterFirst = tailToolReads.reads;
    const historyItem = first.at(0);
    const tailToolItem = first.at(1);
    expect(staticReadsAfterFirst).toBeGreaterThan(0);
    expect(historyReadsAfterFirst).toBeGreaterThan(0);
    expect(tailToolReadsAfterFirst).toBeGreaterThan(0);

    rememberToolImage('p-unrelated-stream-image', {
      dataUrl: 'data:image/png;base64,OTHER',
      mime: 'image/png',
    });
    const second = toAgentConversationItemList(countedStatic.messages, [
      makeStreamingMessage('two'),
    ]);
    expect(second.at(0)).toBe(historyItem);
    expect(second.at(1)).toBe(tailToolItem);
    expect(second.at(2)).toMatchObject({ event: { id: 'p-stream-tail-text', text: 'two' } });
    expect(countedStatic.reads()).toBe(staticReadsAfterFirst);
    expect(historyReads.reads).toBe(historyReadsAfterFirst);
    expect(tailToolReads.reads).toBe(tailToolReadsAfterFirst);

    for (let index = 0; index < MAX_TOOL_IMAGES; index += 1) {
      rememberToolImage(`p-stream-filler-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    const third = toAgentConversationItemList(countedStatic.messages, [
      makeStreamingMessage('three'),
    ]);
    expect(third.at(0)).toBe(historyItem);
    expect(third.at(1)).toBe(tailToolItem);
    expect(third.at(2)).toMatchObject({ event: { id: 'p-stream-tail-text', text: 'three' } });
    expect(countedStatic.reads()).toBe(staticReadsAfterFirst);
    expect(historyReads.reads).toBe(historyReadsAfterFirst);
    expect(tailToolReads.reads).toBe(tailToolReadsAfterFirst);
    expect(first.at(2)).toMatchObject({ event: { id: 'p-stream-tail-text', text: 'one' } });
  });

  it('rebuilds completed tools when the change journal overflows', () => {
    const counter = { reads: 0 };
    const message: StoredMessage = {
      info: assistantInfo('msg-journal-tool', { time: { completed: 2100, created: 2000 } }),
      parts: [completedToolPart('p-journal-target', counter)],
    };
    rememberToolImage('p-journal-target', {
      dataUrl: 'data:image/png;base64,INITIAL',
      mime: 'image/png',
    });
    const initial = toAgentConversationItems([message]);
    expect(initial[0]).toMatchObject({
      result: { imageDataUrl: 'data:image/png;base64,INITIAL' },
    });

    for (let index = 0; index < TOOL_IMAGE_CHANGE_JOURNAL_MAX_ENTRIES + 1; index += 1) {
      rememberToolImage(`p-journal-filler-${index}`, {
        dataUrl: `data:image/png;base64,${index}`,
        mime: 'image/png',
      });
    }
    const afterOverflow = toAgentConversationItems([message]);
    expect(hasImageDataUrl(afterOverflow[0])).toBe(false);
    expect(hasImageDataUrl(initial[0])).toBe(true);
  });

  it('rebuilds completed tools when the change journal TTL expires', () => {
    const counter = { reads: 0 };
    const message: StoredMessage = {
      info: assistantInfo('msg-ttl-tool', { time: { completed: 2100, created: 2000 } }),
      parts: [completedToolPart('p-ttl-tool', counter)],
    };
    const base = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base);
    try {
      rememberToolImage('p-ttl-tool', {
        dataUrl: 'data:image/png;base64,TTL-ONE',
        mime: 'image/png',
      });
      const initial = toAgentConversationItems([message]);
      expect(initial[0]).toMatchObject({
        result: { imageDataUrl: 'data:image/png;base64,TTL-ONE' },
      });
      rememberToolImage('p-ttl-tool', {
        dataUrl: 'data:image/png;base64,TTL-TWO',
        mime: 'image/png',
      });
      nowSpy.mockReturnValue(base + TOOL_IMAGE_CHANGE_JOURNAL_TTL_MS + 1);
      const refreshed = toAgentConversationItems([message]);
      expect(refreshed[0]).toMatchObject({
        result: { imageDataUrl: 'data:image/png;base64,TTL-TWO' },
      });
    } finally {
      nowSpy.mockRestore();
    }
  });
});
