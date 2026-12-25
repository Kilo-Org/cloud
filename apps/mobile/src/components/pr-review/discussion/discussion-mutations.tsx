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
// Resolve-pending state is scoped to the thread that started the write rather
// than shared across every mounted thread: the provider records the active
// thread id when a resolve/unresolve is dispatched, and only that thread reads
// the pending flag.

import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';

import {
  useReplyToCommentMutation,
  useResolveThreadMutation,
  useUnresolveThreadMutation,
} from '@/lib/pr-review/discussion/use-review-discussion-mutations';

type DiscussionMutationsValue = {
  readonly resolve: ReturnType<typeof useResolveThreadMutation>;
  readonly unresolve: ReturnType<typeof useUnresolveThreadMutation>;
  readonly reply: ReturnType<typeof useReplyToCommentMutation>;
  readonly activeResolveThreadId: string | null;
  readonly setActiveResolveThreadId: (threadId: string | null) => void;
};

const DiscussionMutationsContext = createContext<DiscussionMutationsValue | null>(null);

/** Provide the shared discussion mutations to every mounted thread. */
export function DiscussionMutationsProvider({ children }: { readonly children: ReactNode }) {
  const resolve = useResolveThreadMutation();
  const unresolve = useUnresolveThreadMutation();
  const reply = useReplyToCommentMutation();
  const [activeResolveThreadId, setActiveResolveThreadId] = useState<string | null>(null);
  const value = useMemo(
    () => ({ resolve, unresolve, reply, activeResolveThreadId, setActiveResolveThreadId }),
    [resolve, unresolve, reply, activeResolveThreadId]
  );
  return (
    <DiscussionMutationsContext.Provider value={value}>
      {children}
    </DiscussionMutationsContext.Provider>
  );
}

/**
 * The shared resolve / unresolve / reply mutations for one thread, with the
 * resolve-pending flag scoped to this thread id.
 */
export function useDiscussionThreadMutations(threadId: string) {
  const value = useContext(DiscussionMutationsContext);
  if (value === null) {
    throw new Error(
      'useDiscussionThreadMutations must be used inside a DiscussionMutationsProvider'
    );
  }
  const { resolve, unresolve, reply, activeResolveThreadId, setActiveResolveThreadId } = value;
  const resolveMutate = resolve.mutate;
  const unresolveMutate = unresolve.mutate;
  const resolveThread = useCallback(
    (vars: { threadId: string }) => {
      setActiveResolveThreadId(threadId);
      resolveMutate(vars);
    },
    [resolveMutate, setActiveResolveThreadId, threadId]
  );
  const unresolveThread = useCallback(
    (vars: { threadId: string }) => {
      setActiveResolveThreadId(threadId);
      unresolveMutate(vars);
    },
    [unresolveMutate, setActiveResolveThreadId, threadId]
  );
  return {
    resolveThread,
    unresolveThread,
    reply,
    isResolving: activeResolveThreadId === threadId && (resolve.isPending || unresolve.isPending),
  };
}
