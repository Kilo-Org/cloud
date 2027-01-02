import { createElement, Fragment, memo, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscussionMutationsProvider, useDiscussionThreadMutations } from './discussion-mutations';

type ThreadVars = { readonly threadId: string };
type Tracker = { readonly track: (threadId: string) => () => void };
type MutationKind = 'resolve' | 'unresolve';
type PendingCall = {
  readonly kind: MutationKind;
  readonly threadId: string;
  readonly settle: () => void;
};

const {
  resolveMutate,
  unresolveMutate,
  replyMutateAsync,
  mutationState,
  trackers,
  inFlight,
  renders,
} = vi.hoisted(() => ({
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
  trackers: {
    resolve: null as Tracker | null,
    unresolve: null as Tracker | null,
  },
  inFlight: [] as PendingCall[],
  renders: new Map<string, number>(),
}));

vi.mock('@/lib/pr-review/discussion/use-review-discussion-mutations', () => ({
  useReplyToCommentMutation: () => ({
    mutate: vi.fn(),
    mutateAsync: replyMutateAsync,
    isPending: mutationState.reply.isPending,
  }),
  useResolveThreadMutation: (_ref: unknown, tracker?: Tracker) => {
    trackers.resolve = tracker ?? null;
    return {
      mutate: resolveMutate,
      isPending: mutationState.resolve.isPending,
      variables: mutationState.resolve.variables,
    };
  },
  useUnresolveThreadMutation: (_ref: unknown, tracker?: Tracker) => {
    trackers.unresolve = tracker ?? null;
    return {
      mutate: unresolveMutate,
      isPending: mutationState.unresolve.isPending,
      variables: mutationState.unresolve.variables,
    };
  },
}));

const mutationsByThread = new Map<string, ReturnType<typeof useDiscussionThreadMutations>>();

const ThreadConsumer = memo(function ThreadConsumer({ threadId }: { readonly threadId: string }) {
  renders.set(threadId, (renders.get(threadId) ?? 0) + 1);
  const mutations = useDiscussionThreadMutations(threadId);
  mutationsByThread.set(threadId, mutations);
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

function syncLatestMutationState(kind: MutationKind): void {
  const latest = inFlight.findLast(call => call.kind === kind);
  mutationState[kind].isPending = latest !== undefined;
  mutationState[kind].variables = latest ? { threadId: latest.threadId } : undefined;
}

function startThreadMutation(kind: MutationKind, vars: ThreadVars): void {
  let release: () => void = () => undefined;
  let settled = false;
  const call: PendingCall = {
    kind,
    threadId: vars.threadId,
    settle: () => {
      if (settled) {
        return;
      }
      settled = true;
      const index = inFlight.indexOf(call);
      if (index !== -1) {
        inFlight.splice(index, 1);
      }
      release();
      syncLatestMutationState(kind);
    },
  };
  inFlight.push(call);
  mutationState[kind].isPending = true;
  mutationState[kind].variables = vars;
  release = trackers[kind]?.track(vars.threadId) ?? (() => undefined);
}

function settleThreadMutation(kind: MutationKind, threadId: string): void {
  const call = inFlight.find(
    candidate => candidate.kind === kind && candidate.threadId === threadId
  );
  if (!call) {
    throw new Error(`No in-flight ${kind} mutation for ${threadId}`);
  }
  call.settle();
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
  trackers.resolve = null;
  trackers.unresolve = null;
  inFlight.length = 0;
  mutationsByThread.clear();
  renders.clear();
  resolveMutate.mockImplementation(vars => {
    startThreadMutation('resolve', vars);
  });
  unresolveMutate.mockImplementation(vars => {
    startThreadMutation('unresolve', vars);
  });
});

describe('DiscussionMutationsProvider', () => {
  it('scopes isResolving to each in-flight thread mutation and notifies only that thread', async () => {
    const renderer = await render(twoThreadTree());
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(false);

    await act(() => {
      mutationsByThread.get('T1')?.resolveThread({ threadId: 'T1' });
      mutationsByThread.get('T2')?.unresolveThread({ threadId: 'T2' });
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(true);
    expect(renders.get('T1')).toBe(2);
    expect(renders.get('T2')).toBe(2);

    await act(() => {
      settleThreadMutation('unresolve', 'T2');
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(false);
    expect(renders.get('T1')).toBe(2);
    expect(renders.get('T2')).toBe(3);

    await act(() => {
      settleThreadMutation('resolve', 'T1');
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(false);
    expect(renders.get('T1')).toBe(3);
    expect(renders.get('T2')).toBe(3);

    renderer.unmount();
  });

  it('keeps both threads pending for concurrent resolves started through the same hook', async () => {
    const renderer = await render(twoThreadTree());
    const sharedResolve = mutationsByThread.get('T1')?.resolveThread;

    await act(() => {
      sharedResolve?.({ threadId: 'T1' });
      sharedResolve?.({ threadId: 'T2' });
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);
    expect(readIsResolving(renderer, 'T2')).toBe(true);

    await act(() => {
      settleThreadMutation('resolve', 'T1');
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(true);

    await act(() => {
      settleThreadMutation('resolve', 'T2');
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(false);
    expect(readIsResolving(renderer, 'T2')).toBe(false);

    renderer.unmount();
  });

  it('reference-counts concurrent resolve and unresolve mutations on the same thread', async () => {
    const renderer = await render(twoThreadTree());
    const mutations = mutationsByThread.get('T1');

    await act(() => {
      mutations?.resolveThread({ threadId: 'T1' });
      mutations?.unresolveThread({ threadId: 'T1' });
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);

    await act(() => {
      settleThreadMutation('resolve', 'T1');
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(true);

    await act(() => {
      settleThreadMutation('unresolve', 'T1');
      renderer.update(twoThreadTree());
    });
    expect(readIsResolving(renderer, 'T1')).toBe(false);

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
