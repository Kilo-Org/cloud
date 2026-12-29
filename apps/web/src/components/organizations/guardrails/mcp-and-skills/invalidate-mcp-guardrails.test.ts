import { describe, expect, jest, test } from '@jest/globals';
import type { QueryClient } from '@tanstack/react-query';
import type { useTRPC } from '@/lib/trpc/utils';
import { invalidateMcpAllowListQueries } from './invalidate-mcp-guardrails';

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function createTrpc() {
  return {
    organizations: {
      mcpGuardrails: {
        list: {
          queryKey: (input: { organizationId: string }) => [
            'organizations',
            'mcpGuardrails',
            'list',
            input,
          ],
        },
        listConnections: {
          pathKey: () => ['organizations', 'mcpGuardrails', 'listConnections'],
        },
        browse: {
          pathKey: () => ['organizations', 'mcpGuardrails', 'browse'],
        },
      },
    },
  } as unknown as ReturnType<typeof useTRPC>;
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('invalidateMcpAllowListQueries', () => {
  test('invalidates list, listConnections, and browse in order', async () => {
    const list = createDeferred();
    const listConnections = createDeferred();
    const browse = createDeferred();
    const invalidateQueries = jest
      .fn<(options: unknown) => Promise<void>>()
      .mockReturnValueOnce(list.promise)
      .mockReturnValueOnce(listConnections.promise)
      .mockReturnValueOnce(browse.promise);
    const queryClient = { invalidateQueries } as unknown as QueryClient;

    const result = invalidateMcpAllowListQueries(queryClient, createTrpc(), 'org-1');

    const calls = invalidateQueries.mock.calls.map(([options]) => options);
    expect(calls).toEqual([
      { queryKey: ['organizations', 'mcpGuardrails', 'list', { organizationId: 'org-1' }] },
      { queryKey: ['organizations', 'mcpGuardrails', 'listConnections'] },
      { queryKey: ['organizations', 'mcpGuardrails', 'browse'] },
    ]);
    for (const options of calls) {
      expect(options).not.toHaveProperty('refetchType', 'none');
    }

    let settled = false;
    void result.then(() => {
      settled = true;
    });

    await flushMicrotasks();
    expect(settled).toBe(false);

    list.resolve();
    await result;
    expect(settled).toBe(true);

    listConnections.resolve();
    browse.resolve();
  });

  test('resolves when list settles even if connections and browse are pending', async () => {
    const list = createDeferred();
    const listConnections = createDeferred();
    const browse = createDeferred();
    const invalidateQueries = jest
      .fn<(options: unknown) => Promise<void>>()
      .mockReturnValueOnce(list.promise)
      .mockReturnValueOnce(listConnections.promise)
      .mockReturnValueOnce(browse.promise);
    const queryClient = { invalidateQueries } as unknown as QueryClient;

    let resolved = false;
    const result = invalidateMcpAllowListQueries(queryClient, createTrpc(), 'org-1').then(() => {
      resolved = true;
    });

    await flushMicrotasks();
    expect(resolved).toBe(false);
    expect(invalidateQueries).toHaveBeenCalledTimes(3);

    list.resolve();
    await result;
    expect(resolved).toBe(true);

    listConnections.resolve();
    browse.resolve();
  });
});
