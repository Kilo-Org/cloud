import { storage } from '#imports';
import type { StorageItemKey } from '#imports';
import type { AgentWorkflow } from '@/src/shared/agent-workflows';
import { scopedStoreKey } from '@/src/shared/account-scope';
import {
  AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
  AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
  AGENT_WORKFLOWS_STORAGE_KEY,
  loadAgentWorkflows,
} from '@/src/shared/agent-workflows-storage';
import { useWatchedStorage } from './use-watched-storage';

const EMPTY_WORKFLOWS: AgentWorkflow[] = [];

const loadWorkflows = (): Promise<AgentWorkflow[]> => loadAgentWorkflows(storage);

const getWorkflowWatchKeys = (): readonly StorageItemKey[] => [
  scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY),
  scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY),
  scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY),
];

export interface UseAgentWorkflowsResult {
  readonly workflows: AgentWorkflow[];
  readonly isLoaded: boolean;
  readonly loadError: boolean;
  readonly reload: () => void;
}

export const useAgentWorkflows = (): UseAgentWorkflowsResult => {
  const { isLoaded, loadError, reload, value } = useWatchedStorage<AgentWorkflow[]>({
    getWatchKeys: getWorkflowWatchKeys,
    initialValue: EMPTY_WORKFLOWS,
    load: loadWorkflows,
  });

  return {
    isLoaded,
    loadError,
    reload,
    workflows: value,
  };
};
