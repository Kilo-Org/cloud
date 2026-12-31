import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, Fragment, memo, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscussionMutationsProvider, useDiscussionThreadMutations } from './discussion-mutations';

type ThreadVars = { readonly threadId: string };

type ResolveOperation = 'resolve' | 'unresolve';

type PendingCall = {
  readonly operation: ResolveOperation;
  readonly vars: ThreadVars;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
};

type ThreadMutations = {
  readonly resolveThread: (
    vars: ThreadVars,
    options?: Parameters<ReturnType<typeof useDiscussionThreadMutations>['resolveThread']>[1]
  ) => void;
  readonly unresolveThread: (
    vars: ThreadVars,
    options?: Parameters<ReturnType<typeof useDiscussionThreadMutations>['unresolveThread']>[1]
  ) => void;
};

const hoisted = vi.hoisted(() => {
  const calls: PendingCall[] = [];
  const errors: { operation: ResolveOperation; error: unknown }[] = [];
  const startCall =
    (operation: ResolveOperation) =>
    (vars: ThreadVars): Promise<unknown> => {
      let resolveCall: () => void = () => undefined;
      let rejectCall: (error: unknown) => void = () => undefined;
      const promise = new Promise<unknown>((resolve, reject) => {
        resolveCall = () => {
          resolve(undefined);
        };
        rejectCall = reject;
      });
      calls.push({
        operation,
        vars,
        resolve: resolveCall,
        reject: rejectCall,
      });
      return promise;
    };
  return {
    pendingCalls: calls,
    hookErrors: errors,
    startResolve: startCall('resolve'),
    startUnresolve: startCall('unresolve'),
    replyMutateAsync: vi.fn<(vars: unknown) => Promise<unknown>>(),
    renders: new Map<string, number>(),
    mutations: new Map<string, ThreadMutations>(),
  };
});

const { pendingCalls, hookErrors, replyMutateAsync, renders, mutations } = hoisted;

// Use real React Query mutations so these tests exercise the actual shared
// MutationObserver semantics (including per-call option replacement).
vi.mock('@/lib/pr-review/discussion/use-review-discussion-mutations', async () => {
  const { useMutation } = await import('@tanstack/react-query');
  const recordHookError =
    (operation: ResolveOperation) =>
    (error: unknown): void => {
      hookErrors.push({ operation, error });
    };
  return {
    useReplyToCommentMutation: () => ({
      mutate: vi.fn(),
      mutateAsync: replyMutateAsync,
      isPending: false,
    }),
    useResolveThreadMutation: () =>
      useMutation({
        mutationFn: hoisted.startResolve,
        onError: recordHookError('resolve'),
      }),
    useUnresolveThreadMutation: () =>
      useMutation({
        mutationFn: hoisted.startUnresolve,
        onError: recordHookError('unresolve'),
      }),
  };
});

const ThreadConsumer = memo(function ThreadConsumer({ threadId }: { readonly threadId: string }) {
  renders.set(threadId, (renders.get(threadId) ?? 0) + 1);
  const threadMutations = useDiscussionThreadMutations(threadId);
  mutations.set(threadId, {
    resolveThread: threadMutations.resolveThread,
    unresolveThread: threadMutations.unresolveThread,
  });
  return createElement('ThreadConsumer', { threadId, isResolving: threadMutations.isResolving });
});

let queryClient = new QueryClient();

function providerTree(children: ReactElement): ReactElement {
  return createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(DiscussionMutationsProvider, null, children)
  );
}

function twoThreadTree(): ReactElement {
  return providerTree(
    createElement(
      Fragment,
      null,
      createElement(ThreadConsumer, { threadId: 'T1' }),
      createElement(ThreadConsumer, { threadId: 'T2' })
    )
  );
}

function readIsResolving(renderer: TestRenderer.ReactTestRenderer, threadId: string): boolean {
  const node = renderer.root.find(
    candidate =>
      String(candidate.type) === 'ThreadConsumer' &&
      (candidate.props as { threadId?: string }).threadId === threadId
  );
  return (node.props as { isResolving?: boolean }).isResolving === true;
}

async function flushAsyncWork(): Promise<void> {
  await Promise.resolve();
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

async function render(element: ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(element);
    await flushAsyncWork();
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}

async function settleCall(index: number, error?: unknown): Promise<void> {
  await act(async () => {
    const call = pendingCalls[index];
    if (!call) {
      throw new Error(`Expected pending call ${index}`);
    }
    if (error === undefined) {
      call.resolve();
    } else {
      call.reject(error);
    }
    await flushAsyncWork();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  pendingCalls.length = 0;
  hookErrors.length = 0;
  renders.clear();
  mutations.clear();
  queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
    },
  });
});

describe('DiscussionMutationsProvider', () => {
  it('tracks concurrent thread resolve mutations independently until each settles', async () => {
    const renderer = await render(twoThreadTree());
    const t1 = mutations.get('T1');
    const t2 = mutations.get('T2');
    if (!t1 || !t2) {
      throw new Error('Expected both thread consumers to register');
    }
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(false);

    await act(async () => {
      t1.resolveThread({ threadId: 'T1' });
      t1.resolveThread({ threadId: 'T1' });
      await flushAsyncWork();
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(false);
    expect(renders.get('T1')).toBe(2);
    expect(renders.get('T2')).toBe(1);

    await act(async () => {
      t2.resolveThread({ threadId: 'T2' });
      await flushAsyncWork();
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(true);
    expect(renders.get('T1')).toBe(2);
    expect(renders.get('T2')).toBe(2);

    await settleCall(0);
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(true);
    expect(renders.get('T1')).toBe(2);

    const failure = new Error('repeated resolve failed');
    await settleCall(1, failure);
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(true);
    expect(renders.get('T1')).toBe(3);
    expect(renders.get('T2')).toBe(2);
    expect(hookErrors).toContainEqual({ operation: 'resolve', error: failure });

    await settleCall(2);
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(false);
    expect(renders.get('T1')).toBe(3);
    expect(renders.get('T2')).toBe(3);

    renderer.unmount();
  });

  it('keeps a thread pending while both resolve and unresolve calls are in flight', async () => {
    const renderer = await render(twoThreadTree());
    const t1 = mutations.get('T1');
    if (!t1) {
      throw new Error('Expected T1 consumer to register');
    }

    await act(async () => {
      t1.resolveThread({ threadId: 'T1' });
      t1.unresolveThread({ threadId: 'T1' });
      await flushAsyncWork();
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(renders.get('T1')).toBe(2);

    await settleCall(0);
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(renders.get('T1')).toBe(2);

    await settleCall(1);
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(renders.get('T1')).toBe(3);

    renderer.unmount();
  });

  it('delivers caller-supplied callbacks and hook error handling on failure', async () => {
    const renderer = await render(twoThreadTree());
    const t1 = mutations.get('T1');
    if (!t1) {
      throw new Error('Expected T1 consumer to register');
    }
    const onError = vi.fn<(...args: unknown[]) => void>();
    const onSettled = vi.fn<(...args: unknown[]) => void>();

    await act(async () => {
      t1.resolveThread({ threadId: 'T1' }, { onError, onSettled });
      await flushAsyncWork();
    });
    const failure = new Error('resolve failed');
    await settleCall(0, failure);

    expect(hookErrors).toContainEqual({ operation: 'resolve', error: failure });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure, { threadId: 'T1' }, undefined, expect.anything());
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith(
      undefined,
      failure,
      { threadId: 'T1' },
      undefined,
      expect.anything()
    );
    expect(readIsResolving(renderer, 'T1')).toBe(false);

    renderer.unmount();
  });

  it('keeps the context value stable across provider re-renders', async () => {
    const consumer = createElement(ThreadConsumer, { threadId: 'T1' });
    const tree = () => providerTree(consumer);
    const renderer = await render(tree());
    expect(renders.get('T1')).toBe(1);

    await act(async () => {
      renderer.update(tree());
      await flushAsyncWork();
    });
    expect(renders.get('T1')).toBe(1);

    renderer.unmount();
  });
});
