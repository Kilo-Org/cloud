import { storage } from '#imports';
import type { AgentWorkflow } from '@/src/shared/agent-workflows';
import {
  AGENT_WORKFLOWS_STORAGE_KEY,
  loadAgentWorkflows,
} from '@/src/shared/agent-workflows-storage';
import { useWatchedStorage } from './use-watched-storage';

const EMPTY_WORKFLOWS: AgentWorkflow[] = [];
const WATCH_KEYS = [AGENT_WORKFLOWS_STORAGE_KEY] as const;
const loadWorkflows = (): Promise<AgentWorkflow[]> => loadAgentWorkflows(storage);

export interface UseAgentWorkflowsResult {
  readonly workflows: AgentWorkflow[];
  readonly isLoaded: boolean;
  readonly loadError: boolean;
  readonly reload: () => void;
}

export const useAgentWorkflows = (): UseAgentWorkflowsResult => {
  const { isLoaded, loadError, reload, value } = useWatchedStorage({
    initialValue: EMPTY_WORKFLOWS,
    keys: WATCH_KEYS,
    load: loadWorkflows,
  });

  return {
    isLoaded,
    loadError,
    reload,
    workflows: value,
  };
};
