import { describe, expect, it } from 'vitest';
import {
  createAssistantMessage,
  createSafeToolCall,
  createToolCall,
  createToolResult,
  createUserMessage,
  createWebMcpToolCall,
} from './agent-conversation';
import {
  KEEP_RECENT_EXCHANGES_MANUAL,
  hasCompactableHistory,
  renderEventsAsTranscript,
  splitEventsForCompaction,
} from './agent-context-compaction';

describe('split events for compaction', () => {
  it('keeps the last N exchanges and summarizes the rest', () => {
    const events = [
      createAssistantMessage('greeting'),
      createUserMessage('one'),
      createAssistantMessage('a1'),
      createUserMessage('two'),
      createAssistantMessage('a2'),
      createUserMessage('three'),
      createAssistantMessage('a3'),
    ];

    const { toKeep, toSummarize } = splitEventsForCompaction(events);

    // KEEP_RECENT_EXCHANGES = 2 → keep from the 2nd-to-last user message ('two')
    expect(toKeep[0]).toMatchObject({ role: 'user', text: 'two' });
    expect(toKeep.at(-1)).toMatchObject({ text: 'a3' });
    expect(toSummarize).toMatchObject([{ text: 'greeting' }, { text: 'one' }, { text: 'a1' }]);
  });

  it('summarizes nothing when there are too few user messages', () => {
    const events = [createAssistantMessage('greeting'), createUserMessage('one')];
    const { toKeep, toSummarize } = splitEventsForCompaction(events);
    expect(toSummarize).toStrictEqual([]);
    expect(toKeep).toStrictEqual(events);
  });

  it('summarizes the whole conversation at the manual threshold (keep 0)', () => {
    const events = [
      createAssistantMessage('greeting'),
      createUserMessage('one'),
      createAssistantMessage('a1'),
    ];

    // A single exchange has nothing to summarize at the auto threshold, but manual compacts it all.
    expect(hasCompactableHistory(events)).toBe(false);
    expect(hasCompactableHistory(events, KEEP_RECENT_EXCHANGES_MANUAL)).toBe(true);

    const { toKeep, toSummarize } = splitEventsForCompaction(events, KEEP_RECENT_EXCHANGES_MANUAL);
    expect(toKeep).toStrictEqual([]);
    expect(toSummarize).toStrictEqual(events);
  });

  it('has nothing to compact without a user message', () => {
    const events = [createAssistantMessage('greeting')];
    expect(hasCompactableHistory(events, KEEP_RECENT_EXCHANGES_MANUAL)).toBe(false);
  });
});

describe('render events as transcript', () => {
  it('renders user and assistant lines', () => {
    const text = renderEventsAsTranscript([
      createUserMessage('hello'),
      createAssistantMessage('hi there'),
    ]);
    expect(text).toContain('User: hello');
    expect(text).toContain('Assistant: hi there');
  });

  it('preserves tool inputs and result payloads', () => {
    const text = renderEventsAsTranscript([
      createToolCall({
        arguments: { url: 'https://example.com' },
        name: 'kilo_browser_navigate',
        tabId: 1,
      }),
      createToolResult({ ok: true, toolCallId: 'call-1', value: 'Example Domain' }),
      createToolResult({ error: 'boom', ok: false, toolCallId: 'call-2' }),
    ]);
    expect(text).toContain('Tool call (kilo_browser_navigate): {"url":"https://example.com"}');
    expect(text).toContain('Tool result (ok): Example Domain');
    expect(text).toContain('Tool result (error): boom');
  });

  it('keeps memoryId in compacted get_memory tool-call lines', () => {
    const text = renderEventsAsTranscript([
      createSafeToolCall({
        memoryId: 'memory-42',
        name: 'get_memory',
        tabId: 1,
      }),
    ]);
    expect(text).toContain('Tool call (get_memory): memory-42');
  });

  it('renders query for live safe search tool calls', () => {
    const text = renderEventsAsTranscript([
      createSafeToolCall({
        name: 'search_memories',
        query: 'api key',
        tabId: 1,
      }),
    ]);
    expect(text).toContain('Tool call (search_memories): api key');
  });

  it('labels a WebMCP tool call with its origin', () => {
    const text = renderEventsAsTranscript([
      createWebMcpToolCall({
        arguments: { query: 'kilo' },
        definitionSignature: '["search","Search","Find","https://example.com",{"type":"object"}]',
        documentId: 'doc-1',
        name: 'search',
        tabId: 1,
        webMcpOrigin: 'https://example.com',
      }),
    ]);
    expect(text).toContain('Tool call (search): from https://example.com: {"query":"kilo"}');
  });

  it('omits screenshot data URLs instead of dumping base64 into the transcript', () => {
    const dataUrl = `data:image/png;base64,${'A'.repeat(5000)}`;
    const text = renderEventsAsTranscript([
      createToolResult({
        ok: true,
        toolCallId: 'call-1',
        value: { dataUrl, mediaType: 'image/png' },
      }),
    ]);
    expect(text).toContain('[image/png screenshot omitted]');
    expect(text).not.toContain('AAAA');
  });

  it('omits persisted screenshot stubs instead of dumping their JSON into the transcript', () => {
    const text = renderEventsAsTranscript([
      createToolResult({
        ok: true,
        toolCallId: 'call-1',
        value: {
          mediaType: 'image/png',
          note: 'Viewport screenshot omitted from persisted history.',
        },
      }),
    ]);
    expect(text).toContain('[image/png screenshot omitted]');
    expect(text).not.toContain('note');
  });

  it('truncates oversized tool result payloads', () => {
    const text = renderEventsAsTranscript([
      createToolResult({ ok: true, toolCallId: 'call-1', value: 'x'.repeat(5000) }),
    ]);
    expect(text).toContain('[truncated 3000 chars]');
    expect(text.length).toBeLessThan(3000);
  });
});
