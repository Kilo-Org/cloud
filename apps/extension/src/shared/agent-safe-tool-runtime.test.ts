import { describe, expect, it, vi } from 'vitest';
import { createSafeToolCall } from './agent-conversation';
import type { AgentMemory } from './agent-memories';

const mocks = vi.hoisted(() => ({
  loadAgentMemoriesSnapshot: vi.fn(),
  loadAgentMemoryById: vi.fn(),
  sendMessage: vi.fn(),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: {
    runtime: {
      sendMessage: mocks.sendMessage,
    },
  },
  storage: {
    getItem: vi.fn(),
    setItem: vi.fn(),
  },
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('@/src/shared/agent-memories-storage', () => ({
  loadAgentMemoriesSnapshot: mocks.loadAgentMemoriesSnapshot,
  loadAgentMemoryById: mocks.loadAgentMemoryById,
}));

// eslint-disable-next-line import/first
import { executeSafeToolCall } from '../../entrypoints/sidepanel/agent-safe-tool-runtime';

const sampleMemory = (overrides: Partial<AgentMemory> = {}): AgentMemory => ({
  createdAt: 1_700_000_000_000,
  id: 'memory-1',
  pageTitle: 'Example',
  pageUrl: 'https://example.com/',
  text: 'Remember the API key lives in settings.',
  ...overrides,
});

const snapshotOf = (memories: AgentMemory[]) => {
  const byId = new Map<string, AgentMemory>();
  for (const memory of memories) {
    if (!byId.has(memory.id)) {
      byId.set(memory.id, memory);
    }
  }
  return { byId, memories };
};

describe('safe tool runtime memory tools', () => {
  it('returns shaped search_memories results without touching the tab snapshot path', async () => {
    mocks.sendMessage.mockReset();
    mocks.loadAgentMemoriesSnapshot.mockReset();
    mocks.loadAgentMemoriesSnapshot.mockResolvedValueOnce(
      snapshotOf([
        sampleMemory({
          id: 'memory-1',
          note: 'API tip',
          text: 'Remember the API key lives in settings.',
          truncated: true,
        }),
        sampleMemory({
          createdAt: 1_700_000_000_100,
          id: 'memory-2',
          text: 'Unrelated note about weather.',
        }),
      ])
    );

    await expect(
      executeSafeToolCall(
        createSafeToolCall({
          name: 'search_memories',
          query: 'api key',
          tabId: 7,
        })
      )
    ).resolves.toStrictEqual({
      ok: true,
      value: {
        results: [
          {
            createdAt: 1_700_000_000_000,
            id: 'memory-1',
            note: 'API tip',
            pageTitle: 'Example',
            pageUrl: 'https://example.com/',
            snippet: 'Remember the API key lives in settings.',
            truncated: true,
          },
        ],
      },
    });
    // eslint-disable-next-line vitest/prefer-called-once -- exact call count is the assertion
    expect(mocks.loadAgentMemoriesSnapshot).toHaveBeenCalledTimes(1);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('returns an explicit empty search_memories result when nothing matches', async () => {
    mocks.sendMessage.mockReset();
    mocks.loadAgentMemoriesSnapshot.mockReset();
    mocks.loadAgentMemoriesSnapshot.mockResolvedValueOnce(snapshotOf([sampleMemory()]));

    await expect(
      executeSafeToolCall(
        createSafeToolCall({
          name: 'search_memories',
          query: 'zzzz-no-match',
          tabId: 7,
        })
      )
    ).resolves.toStrictEqual({
      ok: true,
      value: {
        message: 'No memories matched.',
        results: [],
      },
    });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('requires a non-empty search_memories query', async () => {
    mocks.sendMessage.mockReset();
    mocks.loadAgentMemoriesSnapshot.mockReset();

    await expect(
      executeSafeToolCall(
        createSafeToolCall({
          name: 'search_memories',
          query: '   ',
          tabId: 7,
        })
      )
    ).resolves.toStrictEqual({
      error: 'Search query is required.',
      ok: false,
    });
    expect(mocks.loadAgentMemoriesSnapshot).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('returns the full memory for get_memory', async () => {
    mocks.sendMessage.mockReset();
    mocks.loadAgentMemoryById.mockReset();
    const memory = sampleMemory({ note: 'keep', truncated: true });
    mocks.loadAgentMemoryById.mockResolvedValueOnce(memory);

    await expect(
      executeSafeToolCall(
        createSafeToolCall({
          memoryId: 'memory-1',
          name: 'get_memory',
          tabId: 7,
        })
      )
    ).resolves.toStrictEqual({
      ok: true,
      value: memory,
    });
    expect(mocks.loadAgentMemoryById).toHaveBeenCalledWith(expect.anything(), 'memory-1');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('sanitizes pageTitle without escaping markup in search_memories and get_memory results', async () => {
    mocks.sendMessage.mockReset();
    mocks.loadAgentMemoriesSnapshot.mockReset();
    mocks.loadAgentMemoryById.mockReset();
    const memory = sampleMemory({
      pageTitle: '  Evil\u202E\u0007 <script> & "stuff"  ',
      text: 'Memory text with lookup token.',
    });
    mocks.loadAgentMemoriesSnapshot.mockResolvedValue(snapshotOf([memory]));
    mocks.loadAgentMemoryById.mockResolvedValue(memory);

    await expect(
      executeSafeToolCall(
        createSafeToolCall({
          name: 'search_memories',
          query: 'lookup',
          tabId: 7,
        })
      )
    ).resolves.toMatchObject({
      ok: true,
      value: {
        results: [{ pageTitle: 'Evil <script> & "stuff"' }],
      },
    });

    await expect(
      executeSafeToolCall(
        createSafeToolCall({
          memoryId: 'memory-1',
          name: 'get_memory',
          tabId: 7,
        })
      )
    ).resolves.toMatchObject({
      ok: true,
      value: { pageTitle: 'Evil <script> & "stuff"' },
    });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('returns a tool error for an unknown get_memory id', async () => {
    mocks.sendMessage.mockReset();
    mocks.loadAgentMemoryById.mockReset();
    // eslint-disable-next-line unicorn/no-useless-undefined -- A missing memory lookup resolves to undefined.
    mocks.loadAgentMemoryById.mockResolvedValueOnce(undefined);

    await expect(
      executeSafeToolCall(
        createSafeToolCall({
          memoryId: 'missing',
          name: 'get_memory',
          tabId: 7,
        })
      )
    ).resolves.toStrictEqual({
      error: 'Memory not found.',
      ok: false,
    });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('requires a memory id for get_memory', async () => {
    mocks.sendMessage.mockReset();
    mocks.loadAgentMemoryById.mockReset();

    await expect(
      executeSafeToolCall(
        createSafeToolCall({
          name: 'get_memory',
          tabId: 7,
        })
      )
    ).resolves.toStrictEqual({
      error: 'Memory id is required.',
      ok: false,
    });
    expect(mocks.loadAgentMemoryById).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });
});
