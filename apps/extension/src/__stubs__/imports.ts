import type { AgentWorkflowsStorageArea } from '@/src/shared/agent-workflows-storage';
import type { LocalAgentStorageWatch } from '@/src/shared/local-agents/storage';

/**
 * Test-only stub for WXT `#imports`. Tests replace this with vi.mock.
 * `watch` mirrors the WXT storage surface the local-agents host subscribes to.
 */
interface StoredItem {
  readonly key: string;
  readonly value: unknown;
}

export const storage: AgentWorkflowsStorageArea & {
  getItems: (keys: readonly string[]) => Promise<readonly StoredItem[]>;

  removeItems: (keys: readonly string[]) => Promise<void>;
  setItems: (items: readonly { readonly key: string; readonly value: unknown }[]) => Promise<void>;
  watch: LocalAgentStorageWatch;
} = {
  getItem: () => null,
  getItems: () => Promise.resolve([]),
  removeItem: () => {},
  removeItems: () => Promise.resolve(),
  setItem: () => {},
  setItems: () => Promise.resolve(),
  watch: () => () => {},
};
