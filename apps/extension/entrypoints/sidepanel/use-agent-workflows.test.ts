/* eslint-disable jest/no-hooks, jest/no-untyped-mock-factory, max-lines, no-useless-undefined, vitest/max-expects, vitest/prefer-import-in-mock -- spies over one shared storage fixture cover both canonical and per-record reads. */
// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAccountScope, workflowItemStoreKey } from '@/src/shared/account-scope';
import { MAX_WORKFLOW_SCRIPT_LENGTH } from '@/src/shared/agent-workflows';
import type { AgentWorkflowMetadata } from '@/src/shared/agent-workflows';
import {
  AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
  AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
  AGENT_WORKFLOWS_STORAGE_KEY,
  addAgentWorkflow,
  invalidateAgentWorkflowsCache,
} from '@/src/shared/agent-workflows-storage';
import { useAgentWorkflows } from './use-agent-workflows';

const storageMock = vi.hoisted(() => {
  const values = new Map<string, unknown>();
  return {
    getItem: vi.fn((key: string) => values.get(key)),
    getItems: vi.fn((keys: string[]) => keys.map(key => ({ key, value: values.get(key) }))),
    removeItem: vi.fn((key: string) => {
      values.delete(key);
    }),
    setItem: vi.fn((key: string, value: unknown) => {
      values.set(key, value);
    }),
    values,
    watch: vi.fn((_key: string, _listener: () => void) => () => undefined),
  };
});

vi.mock('#imports', () => ({
  storage: storageMock,
}));

const largeScript = (index: number): string => {
  const body = `// workflow ${index}\nreturn { done: true, result: ${index} };`;
  return `${body}\n${'x'.repeat(MAX_WORKFLOW_SCRIPT_LENGTH - body.length - 1)}`;
};

describe('useAgentWorkflows hook', () => {
  beforeEach(() => {
    storageMock.values.clear();
    storageMock.getItem.mockClear();
    storageMock.getItems.mockClear();
    storageMock.removeItem.mockClear();
    storageMock.setItem.mockClear();
    storageMock.watch.mockClear();
    invalidateAgentWorkflowsCache(storageMock);
  });

  afterEach(() => {
    setAccountScope(null);
  });

  it('loads metadata from a revision-valid index without reading workflow records', async () => {
    const first = await addAgentWorkflow(storageMock, {
      description: 'First workflow',
      name: 'First',
      scopeOrigin: 'https://example.com',
      script: largeScript(1),
    });
    const second = await addAgentWorkflow(storageMock, {
      description: 'Second workflow',
      name: 'Second',
      params: [{ description: 'Search query', name: 'query', required: true }],
      pathPrefix: '/shop',
      scopeOrigin: 'https://example.com',
      script: largeScript(2),
    });
    invalidateAgentWorkflowsCache(storageMock);
    storageMock.getItem.mockClear();
    storageMock.getItems.mockClear();
    storageMock.watch.mockClear();

    const expected: AgentWorkflowMetadata[] = [first, second].map(
      ({ script: _script, ...metadata }) => metadata
    );
    const { result, unmount } = renderHook(() => useAgentWorkflows());

    await waitFor(() => {
      expect(result.current.isLoaded).toBe(true);
    });

    expect(result.current.loadError).toBe(false);
    expect(result.current.workflows).toStrictEqual(expected);
    for (const workflow of result.current.workflows) {
      expect('script' in workflow).toBe(false);
    }
    expect(storageMock.getItem.mock.calls.map(call => call[0])).toStrictEqual([
      AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
      AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
    ]);
    expect(storageMock.getItems).not.toHaveBeenCalled();
    expect(storageMock.getItem).not.toHaveBeenCalledWith(AGENT_WORKFLOWS_STORAGE_KEY);
    expect(storageMock.getItem).not.toHaveBeenCalledWith(workflowItemStoreKey(null, first.id));
    expect(storageMock.getItem).not.toHaveBeenCalledWith(workflowItemStoreKey(null, second.id));
    expect(storageMock.watch.mock.calls.map(call => call[0])).toStrictEqual([
      AGENT_WORKFLOWS_STORAGE_KEY,
      AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
    ]);

    unmount();
  });

  it('falls back to the canonical store when the metadata index is absent', async () => {
    const saved = await addAgentWorkflow(storageMock, {
      description: 'Legacy workflow',
      name: 'Legacy',
      scopeOrigin: 'https://example.com',
      script: largeScript(3),
    });
    const legacy = { ...saved };
    storageMock.values.delete(AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
    storageMock.values.delete(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
    storageMock.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [legacy]);
    invalidateAgentWorkflowsCache(storageMock);

    const { result, unmount } = renderHook(() => useAgentWorkflows());

    await waitFor(() => {
      expect(result.current.isLoaded).toBe(true);
    });

    const { script: _script, ...metadata } = saved;
    expect(result.current.workflows).toStrictEqual([metadata]);
    expect(result.current.workflows[0]).not.toHaveProperty('script');

    unmount();
  });
});
