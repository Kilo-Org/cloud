/* eslint-disable typescript/unbound-method, vitest/max-expects -- Storage mocks capture the unbound methods they wrap to assert the exact read sequence. */
import { describe, expect, it, vi } from 'vitest';
import { accountScope, setAccountScope } from './account-scope';
import {
  AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
  AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
  AGENT_WORKFLOWS_STORAGE_KEY,
  loadAgentWorkflows,
} from './agent-workflows-storage';
import type { AgentWorkflowsStorageArea } from './agent-workflows-storage';

const createStorage = (): AgentWorkflowsStorageArea & {
  values: Map<string, unknown>;
} => {
  const values = new Map<string, unknown>();

  return {
    getItem: key => values.get(key),
    removeItem: key => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
    values,
  };
};

describe('agent workflow legacy index reads', () => {
  it('keeps legacy revision reads lazy until the index parses', async () => {
    const previousScope = accountScope();
    setAccountScope(null);
    try {
      const missing = createStorage();
      const missingGetItem = vi.fn(missing.getItem);
      missing.getItem = key => missingGetItem(key);
      await expect(loadAgentWorkflows(missing)).resolves.toStrictEqual([]);
      expect(missingGetItem.mock.calls.map(([key]) => key)).toStrictEqual([
        AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
        AGENT_WORKFLOWS_STORAGE_KEY,
      ]);

      const malformed = createStorage();
      malformed.values.set(AGENT_WORKFLOWS_INDEX_STORAGE_KEY, { malformed: true });
      const malformedGetItem = vi.fn(malformed.getItem);
      malformed.getItem = key => malformedGetItem(key);
      await expect(loadAgentWorkflows(malformed)).resolves.toStrictEqual([]);
      expect(malformedGetItem.mock.calls.map(([key]) => key)).toStrictEqual([
        AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
        AGENT_WORKFLOWS_STORAGE_KEY,
      ]);

      const valid = createStorage();
      valid.values.set(AGENT_WORKFLOWS_INDEX_STORAGE_KEY, {
        metadata: [],
        revision: 'revision-1',
      });
      valid.values.set(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY, 'revision-1');
      const validGetItem = vi.fn(valid.getItem);
      valid.getItem = key => validGetItem(key);
      await expect(loadAgentWorkflows(valid)).resolves.toStrictEqual([]);
      expect(validGetItem.mock.calls.map(([key]) => key)).toStrictEqual([
        AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
        AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
      ]);
    } finally {
      setAccountScope(previousScope);
    }
  });
});
