import { storage } from '#imports';
import type { StorageItemKey } from '#imports';
import type { AgentMemory, PendingAgentMemoryDraft } from '@/src/shared/agent-memories';
import { scopedStoreKey } from '@/src/shared/account-scope';
import {
  AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY,
  AGENT_MEMORIES_INDEX_STORAGE_KEY,
  AGENT_MEMORIES_STORAGE_KEY,
  PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY,
  loadAgentMemories,
  loadPendingAgentMemoryDraft,
} from '@/src/shared/agent-memories-storage';
import { useWatchedStorage } from './use-watched-storage';

interface MemoriesData {
  readonly memories: AgentMemory[];
  readonly pendingDraft: PendingAgentMemoryDraft | undefined;
}

const EMPTY_MEMORIES_DATA: MemoriesData = {
  memories: [],
  pendingDraft: undefined,
};

const loadMemoriesData = async (): Promise<MemoriesData> => {
  const [memories, pendingDraft] = await Promise.all([
    loadAgentMemories(storage),
    loadPendingAgentMemoryDraft(storage),
  ]);
  return { memories, pendingDraft };
};

const getMemoryWatchKeys = (): readonly StorageItemKey[] => [
  scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY),
  scopedStoreKey(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY),
  scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY),
  scopedStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY),
];

export interface UseAgentMemoriesResult {
  readonly memories: AgentMemory[];
  readonly pendingDraft: PendingAgentMemoryDraft | undefined;
  readonly isLoaded: boolean;
  readonly loadError: boolean;
  readonly reload: () => void;
}

export const useAgentMemories = ({
  enabled = true,
}: {
  readonly enabled?: boolean;
} = {}): UseAgentMemoriesResult => {
  const { isLoaded, loadError, reload, value } = useWatchedStorage<MemoriesData>({
    enabled,
    getWatchKeys: getMemoryWatchKeys,
    initialValue: EMPTY_MEMORIES_DATA,
    load: loadMemoriesData,
  });

  return {
    isLoaded,
    loadError,
    memories: value.memories,
    pendingDraft: value.pendingDraft,
    reload,
  };
};
