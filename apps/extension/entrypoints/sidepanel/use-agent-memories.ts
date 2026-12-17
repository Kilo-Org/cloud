import { storage } from '#imports';
import type { AgentMemory, PendingAgentMemoryDraft } from '@/src/shared/agent-memories';
import {
  AGENT_MEMORIES_STORAGE_KEY,
  PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY,
  loadAgentMemories,
  loadPendingAgentMemoryDraft,
} from '@/src/shared/agent-memories-storage';
import { useWatchedStorage } from './use-watched-storage';

interface AgentMemoriesState {
  readonly memories: AgentMemory[];
  readonly pendingDraft: PendingAgentMemoryDraft | undefined;
}

const INITIAL_STATE: AgentMemoriesState = { memories: [], pendingDraft: undefined };
const WATCH_KEYS = [AGENT_MEMORIES_STORAGE_KEY, PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY] as const;
const loadMemories = async (): Promise<AgentMemoriesState> => {
  const [memories, pendingDraft] = await Promise.all([
    loadAgentMemories(storage),
    loadPendingAgentMemoryDraft(storage),
  ]);
  return { memories, pendingDraft };
};

export interface UseAgentMemoriesResult {
  readonly memories: AgentMemory[];
  readonly pendingDraft: PendingAgentMemoryDraft | undefined;
  readonly isLoaded: boolean;
  readonly loadError: boolean;
  readonly reload: () => void;
}

export const useAgentMemories = (): UseAgentMemoriesResult => {
  const { isLoaded, loadError, reload, value } = useWatchedStorage({
    initialValue: INITIAL_STATE,
    keys: WATCH_KEYS,
    load: loadMemories,
  });

  return {
    isLoaded,
    loadError,
    memories: value.memories,
    pendingDraft: value.pendingDraft,
    reload,
  };
};
