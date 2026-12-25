import { createElement, Fragment, memo, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscussionMutationsProvider, useDiscussionThreadMutations } from './discussion-mutations';

type ThreadVars = { readonly threadId: string };

const { resolveMutate, unresolveMutate, replyMutateAsync, mutationState, renders } = vi.hoisted(
  () => ({
    resolveMutate: vi.fn<(vars: ThreadVars) => void>(),
    unresolveMutate: vi.fn<(vars: ThreadVars) => void>(),
    replyMutateAsync: vi.fn<(vars: unknown) => Promise<unknown>>(),
    mutationState: {
      resolve: {
        isPending: false,
        variables: undefined as ThreadVars | undefined,
      },
      unresolve: {
        isPending: false,
        variables: undefined as ThreadVars | undefined,
      },
      reply: { isPending: false },
    },
    renders: new Map<string, number>(),
  })
);

vi.mock('@/lib/pr-review/discussion/use-review-discussion-mutations', () => ({
  useReplyToCommentMutation: () => ({
    mutate: vi.fn(),
    mutateAsync: replyMutateAsync,
    isPending: mutationState.reply.isPending,
  }),
  useResolveThreadMutation: () => ({
    mutate: resolveMutate,
    isPending: mutationState.resolve.isPending,
    variables: mutationState.resolve.variables,
  }),
  useUnresolveThreadMutation: () => ({
    mutate: unresolveMutate,
    isPending: mutationState.unresolve.isPending,
    variables: mutationState.unresolve.variables,
  }),
}));

const ThreadConsumer = memo(function ThreadConsumer({ threadId }: { readonly threadId: string }) {
  renders.set(threadId, (renders.get(threadId) ?? 0) + 1);
  const mutations = useDiscussionThreadMutations(threadId);
  return createElement('ThreadConsumer', { threadId, isResolving: mutations.isResolving });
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
  mutationState.resolve.isPending = false;
  mutationState.resolve.variables = undefined;
  mutationState.unresolve.isPending = false;
  mutationState.unresolve.variables = undefined;
  mutationState.reply.isPending = false;
  renders.clear();
});

describe('DiscussionMutationsProvider', () => {
  it('scopes isResolving to the variables of each in-flight thread mutation', async () => {
    const renderer = await render(twoThreadTree());
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(false);

    mutationState.resolve.isPending = true;
    mutationState.resolve.variables = { threadId: 'T1' };
    mutationState.unresolve.isPending = true;
    mutationState.unresolve.variables = { threadId: 'T2' };
    await act(() => {
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(true);
    expect(renders.get('T1')).toBe(2);
    expect(renders.get('T2')).toBe(2);

    mutationState.unresolve.isPending = false;
    mutationState.unresolve.variables = undefined;
    await act(() => {
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(false);
    expect(renders.get('T1')).toBe(2);
    expect(renders.get('T2')).toBe(3);

    mutationState.resolve.isPending = false;
    mutationState.resolve.variables = undefined;
    await act(() => {
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(false);
    expect(renders.get('T1')).toBe(3);
    expect(renders.get('T2')).toBe(3);

    renderer.unmount();
  });

  it('keeps the context value stable when mutation result wrappers change', async () => {
    const consumer = createElement(ThreadConsumer, { threadId: 'T1' });
    const tree = () => createElement(DiscussionMutationsProvider, null, consumer);
    const renderer = await render(tree());
    expect(renders.get('T1')).toBe(1);

    mutationState.reply.isPending = true;
    await act(() => {
      renderer.update(tree());
    });
    expect(renders.get('T1')).toBe(1);

    renderer.unmount();
  });
});
