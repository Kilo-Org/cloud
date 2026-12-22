import { storage } from '#imports';
import type { AgentConversationEvent, SafeToolName } from '@/src/shared/agent-conversation';
import {
  sanitizeMemoryPageTitle,
  searchAgentMemories,
  toAgentMemorySnippet,
} from '@/src/shared/agent-memories';
import { loadAgentMemories } from '@/src/shared/agent-memories-storage';
import type { EvalTabResult } from '@/src/shared/tab-debugger';
import { sanitizeTabContextText } from '@/src/shared/tab-context-sanitize';

type SafeToolCall = Extract<AgentConversationEvent, { readonly name: SafeToolName }>;

export const executeSafeToolCall = async (toolCall: SafeToolCall): Promise<EvalTabResult> => {
  if (toolCall.name === 'web_search') {
    // Web search needs the caller's auth context; the turn runners route it to executeWebSearchToolCall before this dispatch.
    return { error: 'Web search is not available in this context.', ok: false };
  }

  if (toolCall.name === 'search_memories') {
    const query = toolCall.query?.trim();

    if (query === undefined || query === '') {
      return { error: 'Search query is required.', ok: false };
    }

    const memories = await loadAgentMemories(storage);
    const matches = searchAgentMemories(memories, query);
    const results = matches.map(memory => ({
      createdAt: memory.createdAt,
      id: memory.id,
      ...(memory.note === undefined ? {} : { note: memory.note }),
      pageTitle: sanitizeTabContextText(sanitizeMemoryPageTitle(memory.pageTitle)),
      pageUrl: memory.pageUrl,
      snippet: toAgentMemorySnippet(memory),
      ...(memory.truncated === undefined ? {} : { truncated: memory.truncated }),
    }));

    return matches.length === 0
      ? { ok: true, value: { message: 'No memories matched.', results: [] } }
      : { ok: true, value: { results } };
  }

  if (toolCall.name === 'get_memory') {
    const memoryId = toolCall.memoryId?.trim();

    if (memoryId === undefined || memoryId === '') {
      return { error: 'Memory id is required.', ok: false };
    }

    const memories = await loadAgentMemories(storage);
    const memory = memories.find(entry => entry.id === memoryId);

    return memory === undefined
      ? { error: 'Memory not found.', ok: false }
      : {
          ok: true,
          value: {
            ...memory,
            pageTitle: sanitizeTabContextText(sanitizeMemoryPageTitle(memory.pageTitle)),
          },
        };
  }

  // Every `SafeToolName` has a handler above; a name added without one lands here instead of reporting a false success.
  return { error: 'This safe tool is not available.', ok: false };
};
