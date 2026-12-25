// Shared discussion mutations for every mounted review-thread card.
//
// Each thread used to mount the resolve, unresolve and reply mutations itself,
// so N threads held 3N mutation-cache observers even when every card was
// collapsed. The Discussion tab mounts one `DiscussionMutationsProvider` for
// the whole list and every thread reads the same three mutations through
// `useDiscussionMutations`.
//
// Standalone `DiscussionThread` mounts (tests, previews) still work: the thread
// wraps itself in a local provider when no shared provider is present.

import { createContext, type ReactNode, useContext, useMemo, useRef } from 'react';

import {
  useReplyToCommentMutation,
  useResolveThreadMutation,
  useUnresolveThreadMutation,
} from '@/lib/pr-review/discussion/use-review-discussion-mutations';

type ResolveMutation = ReturnType<typeof useResolveThreadMutation>;
type UnresolveMutation = ReturnType<typeof useUnresolveThreadMutation>;
type ReplyMutation = ReturnType<typeof useReplyToCommentMutation>;

type PendingThreadState = {
  readonly pendingThreadIds: ReadonlySet<string>;
  readonly pendingWithoutThreadId: boolean;
};

export type DiscussionMutations = {
  readonly resolve: PendingThreadState & Pick<ResolveMutation, 'mutate'>;
  readonly unresolve: PendingThreadState & Pick<UnresolveMutation, 'mutate'>;
  readonly reply: Pick<ReplyMutation, 'mutateAsync'>;
};

// Every mounted thread reads this context value, so keep its identity stable
// across provider renders: TanStack returns fresh mutation result objects each
// render while its callbacks stay stable, and the cache-derived pending arrays
// are rebuilt even when the pending target set did not change.
function useStablePendingThreadState(
  pendingThreadIds: readonly string[],
  pendingWithoutThreadId: boolean
): PendingThreadState {
  const signature = JSON.stringify(pendingThreadIds);
  const cacheRef = useRef<{
    readonly signature: string;
    readonly pendingWithoutThreadId: boolean;
    readonly state: PendingThreadState;
  } | null>(null);
  if (
    cacheRef.current === null ||
    cacheRef.current.signature !== signature ||
    cacheRef.current.pendingWithoutThreadId !== pendingWithoutThreadId
  ) {
    cacheRef.current = {
      signature,
      pendingWithoutThreadId,
      state: { pendingThreadIds: new Set(pendingThreadIds), pendingWithoutThreadId },
    };
  }
  return cacheRef.current.state;
}

const DiscussionMutationsContext = createContext<DiscussionMutations | null>(null);

/** Build the shared discussion mutations once for the whole thread list. */
export function DiscussionMutationsProvider({ children }: { readonly children: ReactNode }) {
  const resolve = useResolveThreadMutation();
  const unresolve = useUnresolveThreadMutation();
  const reply = useReplyToCommentMutation();
  const resolveMutate = resolve.mutate;
  const unresolveMutate = unresolve.mutate;
  const replyMutateAsync = reply.mutateAsync;
  const resolvePending = useStablePendingThreadState(
    resolve.pendingThreadIds,
    resolve.pendingWithoutThreadId
  );
  const unresolvePending = useStablePendingThreadState(
    unresolve.pendingThreadIds,
    unresolve.pendingWithoutThreadId
  );
  const value = useMemo<DiscussionMutations>(
    () => ({
      resolve: { mutate: resolveMutate, ...resolvePending },
      unresolve: { mutate: unresolveMutate, ...unresolvePending },
      reply: { mutateAsync: replyMutateAsync },
    }),
    [resolveMutate, resolvePending, unresolveMutate, unresolvePending, replyMutateAsync]
  );
  return (
    <DiscussionMutationsContext.Provider value={value}>
      {children}
    </DiscussionMutationsContext.Provider>
  );
}

/** Read the shared discussion mutations; throws outside a provider. */
export function useDiscussionMutations(): DiscussionMutations {
  const mutations = useContext(DiscussionMutationsContext);
  if (mutations === null) {
    throw new Error('useDiscussionMutations must be used inside a DiscussionMutationsProvider');
  }
  return mutations;
}

/** Read the shared discussion mutations, or null when mounted standalone. */
export function useOptionalDiscussionMutations(): DiscussionMutations | null {
  return useContext(DiscussionMutationsContext);
}
