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

import { createContext, type ReactNode, useContext, useMemo } from 'react';

import {
  useReplyToCommentMutation,
  useResolveThreadMutation,
  useUnresolveThreadMutation,
} from '@/lib/pr-review/discussion/use-review-discussion-mutations';

type ResolveMutation = ReturnType<typeof useResolveThreadMutation>;
type UnresolveMutation = ReturnType<typeof useUnresolveThreadMutation>;
type ReplyMutation = ReturnType<typeof useReplyToCommentMutation>;

export type DiscussionMutations = {
  readonly resolve: Pick<ResolveMutation, 'mutate' | 'isPending' | 'variables'>;
  readonly unresolve: Pick<UnresolveMutation, 'mutate' | 'isPending' | 'variables'>;
  readonly reply: ReplyMutation;
};

const DiscussionMutationsContext = createContext<DiscussionMutations | null>(null);

/** Build the shared discussion mutations once for the whole thread list. */
export function DiscussionMutationsProvider({ children }: { readonly children: ReactNode }) {
  const resolve = useResolveThreadMutation();
  const unresolve = useUnresolveThreadMutation();
  const reply = useReplyToCommentMutation();
  const value = useMemo<DiscussionMutations>(
    () => ({
      resolve: {
        mutate: resolve.mutate,
        isPending: resolve.isPending,
        variables: resolve.variables,
      },
      unresolve: {
        mutate: unresolve.mutate,
        isPending: unresolve.isPending,
        variables: unresolve.variables,
      },
      reply,
    }),
    [
      resolve.mutate,
      resolve.isPending,
      resolve.variables,
      unresolve.mutate,
      unresolve.isPending,
      unresolve.variables,
      reply,
    ]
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
