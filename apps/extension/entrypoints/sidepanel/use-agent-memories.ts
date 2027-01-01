import { storage } from '#imports';
import type { StorageItemKey } from '#imports';
import { useCallback } from 'react';
import type { AgentMemory, PendingAgentMemoryDraft } from '@/src/shared/agent-memories';
import { scopedStoreKey } from '@/src/shared/account-scope';
import {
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

const EMPTY_MEMORIES: AgentMemory[] = [];

const loadMemoriesData = async (): Promise<MemoriesData> => {
  const [memories, pendingDraft] = await Promise.all([
    loadAgentMemories(storage),
    loadPendingAgentMemoryDraft(storage),
  ]);
  return { memories, pendingDraft };
};

const loadMemories = (): Promise<AgentMemory[]> => loadAgentMemories(storage);

const loadPendingDraft = (): Promise<PendingAgentMemoryDraft | undefined> =>
  loadPendingAgentMemoryDraft(storage);

const getMemoryWatchKeys = (): readonly StorageItemKey[] => [
  scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY),
  scopedStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY),
];

const getMemoriesWatchKeys = (): readonly StorageItemKey[] => [
  scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY),
];

const getPendingDraftWatchKeys = (): readonly StorageItemKey[] => [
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
  deferMemoriesUntilDraft = false,
}: {
  readonly enabled?: boolean;
  readonly deferMemoriesUntilDraft?: boolean;
} = {}): UseAgentMemoriesResult => {
  const combined = useWatchedStorage<MemoriesData>({
    enabled: enabled && !deferMemoriesUntilDraft,
    getWatchKeys: getMemoryWatchKeys,
    initialValue: EMPTY_MEMORIES_DATA,
    load: loadMemoriesData,
  });
  const draftProbe = useWatchedStorage<PendingAgentMemoryDraft | undefined>({
    enabled: enabled && deferMemoriesUntilDraft,
    getWatchKeys: getPendingDraftWatchKeys,
    initialValue: undefined,
    load: loadPendingDraft,
  });

  const hasDraft = draftProbe.value !== undefined;
  const memories = useWatchedStorage<AgentMemory[]>({
    enabled: enabled && deferMemoriesUntilDraft && hasDraft,
    getWatchKeys: getMemoriesWatchKeys,
    initialValue: EMPTY_MEMORIES,
    load: loadMemories,
  });

  const draftProbeReload = draftProbe.reload;
  const memoriesReload = memories.reload;
  const reloadDeferred = useCallback(() => {
    draftProbeReload();
    if (hasDraft) {
      memoriesReload();
    }
  }, [draftProbeReload, hasDraft, memoriesReload]);

  if (!deferMemoriesUntilDraft) {
    return {
      isLoaded: combined.isLoaded,
      loadError: combined.loadError,
      memories: combined.value.memories,
      pendingDraft: combined.value.pendingDraft,
      reload: combined.reload,
    };
  }

  const bothSourcesActive = hasDraft;
  const isLoaded = bothSourcesActive
    ? draftProbe.isLoaded && memories.isLoaded
    : draftProbe.isLoaded;
  const loadError = isLoaded && (draftProbe.loadError || (bothSourcesActive && memories.loadError));

  return {
    isLoaded,
    loadError,
    memories: bothSourcesActive ? memories.value : EMPTY_MEMORIES,
    pendingDraft: draftProbe.value,
    reload: reloadDeferred,
  };
};
