import { createElement, Fragment, memo, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscussionMutationsProvider, useDiscussionThreadMutations } from './discussion-mutations';

type ThreadVars = { readonly threadId: string };

type MutateOptionsLike = {
  readonly onSettled?: (
    ...args: [
      data: unknown,
      error: unknown,
      vars: ThreadVars,
      onMutateResult: unknown,
      context: unknown,
    ]
  ) => void;
};

type PendingCall = {
  readonly operation: 'resolve' | 'unresolve';
  readonly vars: ThreadVars;
  readonly settle: (error?: unknown) => void;
};

type ThreadMutations = {
  readonly resolveThread: (vars: ThreadVars) => void;
  readonly unresolveThread: (vars: ThreadVars) => void;
};

const { resolveMutate, unresolveMutate, replyMutateAsync, pendingCalls, renders, mutations } =
  vi.hoisted(() => {
    const calls: PendingCall[] = [];
    const record =
      (operation: PendingCall['operation']) => (vars: ThreadVars, options?: MutateOptionsLike) => {
        calls.push({
          operation,
          vars,
          settle: error =>
            options?.onSettled?.(undefined, error ?? null, vars, undefined, undefined),
        });
      };
    return {
      resolveMutate: vi.fn(record('resolve')),
      unresolveMutate: vi.fn(record('unresolve')),
      replyMutateAsync: vi.fn<(vars: unknown) => Promise<unknown>>(),
      pendingCalls: calls,
      renders: new Map<string, number>(),
      mutations: new Map<string, ThreadMutations>(),
    };
  });

vi.mock('@/lib/pr-review/discussion/use-review-discussion-mutations', () => ({
  useReplyToCommentMutation: () => ({
    mutate: vi.fn(),
    mutateAsync: replyMutateAsync,
    isPending: false,
  }),
  useResolveThreadMutation: () => ({
    mutate: resolveMutate,
    isPending: false,
    variables: undefined,
  }),
  useUnresolveThreadMutation: () => ({
    mutate: unresolveMutate,
    isPending: false,
    variables: undefined,
  }),
}));

const ThreadConsumer = memo(function ThreadConsumer({ threadId }: { readonly threadId: string }) {
  renders.set(threadId, (renders.get(threadId) ?? 0) + 1);
  const threadMutations = useDiscussionThreadMutations(threadId);
  mutations.set(threadId, {
    resolveThread: threadMutations.resolveThread,
    unresolveThread: threadMutations.unresolveThread,
  });
  return createElement('ThreadConsumer', { threadId, isResolving: threadMutations.isResolving });
});

function twoThreadTree(): ReactElement {
  return createElement(
    DiscussionMutationsProvider,
    null,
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

async function render(element: ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(element);
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}

beforeEach(() => {
  vi.clearAllMocks();
  pendingCalls.length = 0;
  renders.clear();
  mutations.clear();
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

    await act(() => {
      t1.resolveThread({ threadId: 'T1' });
      t1.resolveThread({ threadId: 'T1' });
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(false);
    expect(renders.get('T1')).toBe(2);
    expect(renders.get('T2')).toBe(1);

    await act(() => {
      t2.resolveThread({ threadId: 'T2' });
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(true);
    expect(renders.get('T1')).toBe(2);
    expect(renders.get('T2')).toBe(2);

    await act(() => {
      pendingCalls[0]?.settle();
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(true);
    expect(renders.get('T1')).toBe(2);

    await act(() => {
      pendingCalls[1]?.settle(new Error('repeated resolve failed'));
    });
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(true);
    expect(renders.get('T1')).toBe(3);
    expect(renders.get('T2')).toBe(2);

    await act(() => {
      pendingCalls[2]?.settle();
    });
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

    await act(() => {
      t1.resolveThread({ threadId: 'T1' });
      t1.unresolveThread({ threadId: 'T1' });
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(renders.get('T1')).toBe(2);

    await act(() => {
      pendingCalls[0]?.settle();
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(renders.get('T1')).toBe(2);

    await act(() => {
      pendingCalls[1]?.settle();
    });
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(renders.get('T1')).toBe(3);

    renderer.unmount();
  });

  it('keeps the context value stable across provider re-renders', async () => {
    const consumer = createElement(ThreadConsumer, { threadId: 'T1' });
    const tree = () => createElement(DiscussionMutationsProvider, null, consumer);
    const renderer = await render(tree());
    expect(renders.get('T1')).toBe(1);

    await act(() => {
      renderer.update(tree());
    });
    expect(renders.get('T1')).toBe(1);

    renderer.unmount();
  });
});
