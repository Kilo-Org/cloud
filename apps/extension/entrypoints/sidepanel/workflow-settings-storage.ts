import { storage } from '#imports';
import {
  deleteAgentWorkflow,
  loadWorkflowSettings,
  saveWorkflowSettings,
} from '@/src/shared/agent-workflows-storage';
import type { AgentWorkflow, AgentWorkflowSettings } from '@/src/shared/agent-workflows';

export const loadWorkflowSettingsFromStorage = (): Promise<AgentWorkflowSettings> =>
  loadWorkflowSettings(storage);

export const saveWorkflowSettingsToStorage = (settings: AgentWorkflowSettings): Promise<void> =>
  saveWorkflowSettings(storage, settings);

export const deleteWorkflowFromStorage = (id: string): Promise<AgentWorkflow | undefined> =>
  deleteAgentWorkflow(storage, id);
