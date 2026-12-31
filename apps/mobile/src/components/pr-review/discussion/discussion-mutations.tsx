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
// mutation state change. Resolve-pending state is tracked at invocation time
// in a small external store: each resolve/unresolve call increments a
// per-operation, per-thread count and releases only its own count when that
// call settles. Each thread subscribes with `useSyncExternalStore` to its own
// boolean, so settling a resolve on one thread only re-renders that thread.
// Because the store owns every in-flight call rather than mirroring React
// Query's latest mutation variables, concurrent resolve and unresolve writes
// on different threads (or repeated writes on one thread) each keep the thread
// pending until they settle.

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

type ResolveOperation = 'resolve' | 'unresolve';

type ResolveMutation = ReturnType<typeof useResolveThreadMutation>;
type ResolveVariables = Parameters<ResolveMutation['mutate']>[0];
type ResolveCallOptions = NonNullable<Parameters<ResolveMutation['mutate']>[1]>;

type TrackedMutationInput = {
  readonly operation: ResolveOperation;
  readonly mutateAsync: ResolveMutation['mutateAsync'];
  readonly vars: ResolveVariables;
  readonly options?: ResolveCallOptions;
};

type PendingResolveStore = {
  readonly subscribe: (listener: () => void) => () => void;
  readonly isResolving: (threadId: string) => boolean;
  readonly begin: (operation: ResolveOperation, threadId: string) => void;
  readonly end: (operation: ResolveOperation, threadId: string) => void;
};

function createPendingResolveStore(): PendingResolveStore {
  const counts = {
    resolve: new Map<string, number>(),
    unresolve: new Map<string, number>(),
  } satisfies Record<ResolveOperation, Map<string, number>>;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const isResolving = (threadId: string): boolean =>
    (counts.resolve.get(threadId) ?? 0) > 0 || (counts.unresolve.get(threadId) ?? 0) > 0;

  return {
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isResolving,
    begin: (operation, threadId) => {
      const wasResolving = isResolving(threadId);
      const pending = counts[operation];
      pending.set(threadId, (pending.get(threadId) ?? 0) + 1);
      if (!wasResolving) {
        notify();
      }
    },
    end: (operation, threadId) => {
      const wasResolving = isResolving(threadId);
      const pending = counts[operation];
      const next = (pending.get(threadId) ?? 0) - 1;
      if (next > 0) {
        pending.set(threadId, next);
      } else {
        pending.delete(threadId);
      }
      if (wasResolving && !isResolving(threadId)) {
        notify();
      }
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
  const resolveMutation = useResolveThreadMutation(prRef);
  const unresolveMutation = useUnresolveThreadMutation(prRef);
  const replyMutation = useReplyToCommentMutation(prRef);

  const mutateResolveAsync = resolveMutation.mutateAsync;
  const mutateUnresolveAsync = unresolveMutation.mutateAsync;
  const replyMutateAsync = replyMutation.mutateAsync;

  const pendingResolveRef = useRef<PendingResolveStore | null>(null);
  pendingResolveRef.current ??= createPendingResolveStore();
  const pendingResolve = pendingResolveRef.current;

  // React Query stores per-call mutate options in one slot on the shared
  // observer, so wrapping onSettled to track pending leaks the count when a
  // second concurrent call replaces that slot. Track pending from each call's
  // own mutateAsync promise instead.
  const runTrackedMutation = useCallback(
    ({ operation, mutateAsync, vars, options }: TrackedMutationInput) => {
      pendingResolve.begin(operation, vars.threadId);
      const release = () => {
        pendingResolve.end(operation, vars.threadId);
      };
      const promise = (() => {
        try {
          return options === undefined ? mutateAsync(vars) : mutateAsync(vars, options);
        } catch (error) {
          // Preserve the synchronous throw that `mutate` lets escape when the
          // observer cannot even start the call.
          release();
          throw error;
        }
      })();
      // Match `useMutation().mutate`'s `.catch(noop)` contract: the hook-level
      // `onError` / `onSettled` callbacks own failure handling, and
      // `throwOnError` surfaces through the mutation observer's error state on
      // render. Attaching the rejection handler only releases this call's
      // pending count and prevents an unhandled rejection.
      // eslint-disable-next-line eslint-plugin-promise/prefer-await-to-then -- tracking a fire-and-forget invoke's own settlement without changing mutate's void return contract
      void promise.catch(() => undefined).finally(release);
    },
    [pendingResolve]
  );

  const resolve = useCallback<ResolveMutation['mutate']>(
    (vars, options) => {
      runTrackedMutation({
        operation: 'resolve',
        mutateAsync: mutateResolveAsync,
        vars,
        options,
      });
    },
    [mutateResolveAsync, runTrackedMutation]
  );
  const unresolve = useCallback<ReturnType<typeof useUnresolveThreadMutation>['mutate']>(
    (vars, options) => {
      runTrackedMutation({
        operation: 'unresolve',
        mutateAsync: mutateUnresolveAsync,
        vars,
        options,
      });
    },
    [mutateUnresolveAsync, runTrackedMutation]
  );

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
