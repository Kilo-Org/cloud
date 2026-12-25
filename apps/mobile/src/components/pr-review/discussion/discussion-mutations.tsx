// Shared review-thread mutations for every mounted discussion thread.
//
// Each thread used to mount resolve / unresolve / reply hooks itself (and the
// reaction hooks regardless of expansion or provider capability), so a list of
// N threads held 5N mutation observers and option closures. The Discussion tab
// mounts one `DiscussionMutationsProvider` for the whole list and every thread
// reads the same resolve / unresolve / reply mutations through
// `useDiscussionThreadMutations`. Reaction hooks stay per-thread but live in
// the expanded, GitHub reaction-capable comment subtree, so collapsed and
// non-reaction-capable threads create none.
//
// The context exposes only the stable mutate callbacks. React Query returns a
// fresh mutation result wrapper on every render, so exposing the wrappers
// would recompute the context value and re-render every mounted thread on any
// mutation state change. Resolve-pending state is derived per thread from the
// in-flight mutation's own `variables.threadId` and published through a small
// external store: each thread subscribes with `useSyncExternalStore` to its own
// boolean, so settling a resolve on one thread only re-renders that thread.
// Deriving from each mutation's own variables also means concurrent resolve
// and unresolve writes on different threads cannot leave the wrong thread
// disabled.

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';

import {
  type ReplyMutation,
  useReplyToCommentMutation,
  useResolveThreadMutation,
  useUnresolveThreadMutation,
} from '@/lib/pr-review/discussion/use-review-discussion-mutations';
import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';

type DiscussionMutationsValue = {
  readonly resolve: ReturnType<typeof useResolveThreadMutation>['mutate'];
  readonly unresolve: ReturnType<typeof useUnresolveThreadMutation>['mutate'];
  readonly reply: ReplyMutation;
  readonly pendingResolve: PendingResolveStore;
};

type PendingThreadIds = {
  readonly resolve: string | null;
  readonly unresolve: string | null;
};

type PendingResolveStore = {
  readonly subscribe: (listener: () => void) => () => void;
  readonly isResolving: (threadId: string) => boolean;
  readonly setPending: (pending: PendingThreadIds) => void;
};

function createPendingResolveStore(initial: PendingThreadIds): PendingResolveStore {
  let pending = initial;
  const listeners = new Set<() => void>();

  return {
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isResolving: threadId => pending.resolve === threadId || pending.unresolve === threadId,
    setPending: next => {
      if (next.resolve === pending.resolve && next.unresolve === pending.unresolve) {
        return;
      }
      pending = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

const DiscussionMutationsContext = createContext<DiscussionMutationsValue | null>(null);

/** Provide the shared discussion mutations to every mounted thread. */
export function DiscussionMutationsProvider({
  prRef,
  children,
}: {
  readonly prRef?: ProviderPrRef;
  readonly children: ReactNode;
}) {
  const resolveMutation = useResolveThreadMutation(prRef);
  const unresolveMutation = useUnresolveThreadMutation(prRef);
  const replyMutation = useReplyToCommentMutation(prRef);

  const resolve = resolveMutation.mutate;
  const unresolve = unresolveMutation.mutate;
  const replyMutateAsync = replyMutation.mutateAsync;
  const resolvePendingThreadId = resolveMutation.isPending
    ? resolveMutation.variables.threadId
    : null;
  const unresolvePendingThreadId = unresolveMutation.isPending
    ? unresolveMutation.variables.threadId
    : null;

  const pendingResolveRef = useRef<PendingResolveStore | null>(null);
  pendingResolveRef.current ??= createPendingResolveStore({
    resolve: resolvePendingThreadId,
    unresolve: unresolvePendingThreadId,
  });
  const pendingResolve = pendingResolveRef.current;

  useEffect(() => {
    pendingResolve.setPending({
      resolve: resolvePendingThreadId,
      unresolve: unresolvePendingThreadId,
    });
  }, [pendingResolve, resolvePendingThreadId, unresolvePendingThreadId]);

  const reply = useMemo(() => ({ mutateAsync: replyMutateAsync }), [replyMutateAsync]);
  const value = useMemo(
    () => ({
      resolve,
      unresolve,
      reply,
      pendingResolve,
    }),
    [resolve, unresolve, reply, pendingResolve]
  );
  return (
    <DiscussionMutationsContext.Provider value={value}>
      {children}
    </DiscussionMutationsContext.Provider>
  );
}

function useDiscussionMutationsValue(): DiscussionMutationsValue {
  const value = useContext(DiscussionMutationsContext);
  if (value === null) {
    throw new Error(
      'useDiscussionThreadMutations must be used inside a DiscussionMutationsProvider'
    );
  }
  return value;
}

/**
 * The shared resolve / unresolve / reply mutations for one thread, with the
 * resolve-pending flag scoped to this thread id.
 */
export function useDiscussionThreadMutations(threadId: string) {
  const { resolve, unresolve, reply, pendingResolve } = useDiscussionMutationsValue();
  const isResolving = useSyncExternalStore(
    pendingResolve.subscribe,
    () => pendingResolve.isResolving(threadId),
    () => pendingResolve.isResolving(threadId)
  );
  return {
    resolveThread: resolve,
    unresolveThread: unresolve,
    reply,
    isResolving,
  };
}
