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
// mutation state change. Resolve-pending state is tracked per thread from the
// mutation lifecycle itself and published through a small external store:
// each thread subscribes with `useSyncExternalStore` to its own boolean, so
// settling a resolve on one thread only re-renders that thread. The store
// reference-counts concurrent resolve and unresolve writes per thread, so
// every in-flight write keeps its thread disabled until that specific write
// settles.

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';

import {
  type ReplyMutation,
  type ResolvePendingTracker,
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

type PendingResolveStore = ResolvePendingTracker & {
  readonly subscribe: (threadId: string, listener: () => void) => () => void;
  readonly isResolving: (threadId: string) => boolean;
};

function createPendingResolveStore(): PendingResolveStore {
  const pendingCounts = new Map<string, number>();
  const listenersByThread = new Map<string, Set<() => void>>();

  const notify = (threadId: string) => {
    for (const listener of listenersByThread.get(threadId) ?? []) {
      listener();
    }
  };

  return {
    subscribe: (threadId, listener) => {
      let listeners = listenersByThread.get(threadId);
      if (!listeners) {
        listeners = new Set();
        listenersByThread.set(threadId, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          listenersByThread.delete(threadId);
        }
      };
    },
    isResolving: threadId => (pendingCounts.get(threadId) ?? 0) > 0,
    track: threadId => {
      const next = (pendingCounts.get(threadId) ?? 0) + 1;
      pendingCounts.set(threadId, next);
      if (next === 1) {
        notify(threadId);
      }
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        const current = pendingCounts.get(threadId) ?? 0;
        if (current <= 1) {
          pendingCounts.delete(threadId);
          notify(threadId);
        } else {
          pendingCounts.set(threadId, current - 1);
        }
      };
    },
  };
}

const DiscussionMutationsContext = createContext<DiscussionMutationsValue | null>(null);

/** Provide the shared discussion mutations to every mounted thread. */
export function DiscussionMutationsProvider({
  children,
  prRef,
}: {
  readonly children: ReactNode;
  readonly prRef?: ProviderPrRef;
}) {
  const pendingResolveRef = useRef<PendingResolveStore | null>(null);
  pendingResolveRef.current ??= createPendingResolveStore();
  const pendingResolve = pendingResolveRef.current;

  const resolveMutation = useResolveThreadMutation(prRef, pendingResolve);
  const unresolveMutation = useUnresolveThreadMutation(prRef, pendingResolve);
  const replyMutation = useReplyToCommentMutation(prRef);

  const resolve = resolveMutation.mutate;
  const unresolve = unresolveMutation.mutate;
  const replyMutateAsync = replyMutation.mutateAsync;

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
  const subscribe = useCallback(
    (listener: () => void) => pendingResolve.subscribe(threadId, listener),
    [pendingResolve, threadId]
  );
  const getSnapshot = useCallback(
    () => pendingResolve.isResolving(threadId),
    [pendingResolve, threadId]
  );
  const isResolving = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return {
    resolveThread: resolve,
    unresolveThread: unresolve,
    reply,
    isResolving,
  };
}
