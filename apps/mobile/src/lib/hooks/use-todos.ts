/* eslint-disable max-lines -- list and item mutations share the auth-session fencing and optimistic cache helpers in one hook module. */
import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';
import {
  hashKey,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback } from 'react';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { type TodoItem, type TodoItemDetail, type TodoList } from '@/lib/todos/todo-types';
import { trpcClient, useTRPC } from '@/lib/trpc';

type TodosInputs = inferRouterInputs<MobileRouter>['todos'];
export type TodoTrpcQueries = {
  todos: { pathFilter: () => Parameters<QueryClient['invalidateQueries']>[0] };
};
type MoveInput = { id: string; beforeId?: string | null; afterId?: string | null };
type UpdateInput = TodosInputs['items']['update'];

/** How long a deleted to-do can be restored before the delete is sent. */
const TODO_UNDO_WINDOW_MS = 5000;

/** Ids of to-dos created optimistically; their rows wait for the server id. */
export const PENDING_TODO_ID_PREFIX = 'pending:';
let pendingTodoSequence = 0;

/** To-dos whose delete is held for the undo toast; the item-list read hides them. */
const heldDeletes = new Set<string>();

/** Where a failed todo mutation reports itself. */
export type MutationFailureReporter = (error: { message: string }) => void;

function showMutationError(error: { message: string }) {
  toast.error(error.message || i18n.t('common.somethingWentWrong'));
}

/**
 * A form that keeps its draft and renders the failure itself passes this, so
 * its inline error is the single announcement (the inline-error pattern).
 */
export const reportNothing: MutationFailureReporter = () => undefined;

export async function invalidateTodoQueries(queryClient: QueryClient, trpc: TodoTrpcQueries) {
  await queryClient.invalidateQueries(trpc.todos.pathFilter());
}

/** Place `id` between the rows that end up directly above and below it. */
function moveRow<T extends { id: string }>(rows: T[], input: MoveInput): T[] {
  const row = rows.find(candidate => candidate.id === input.id);
  if (!row) {
    return rows;
  }
  const rest = rows.filter(candidate => candidate.id !== input.id);
  let index = 0;
  if (input.beforeId) {
    index = rest.findIndex(candidate => candidate.id === input.beforeId) + 1;
  } else if (input.afterId) {
    index = Math.max(
      0,
      rest.findIndex(candidate => candidate.id === input.afterId)
    );
  }
  return [...rest.slice(0, index), row, ...rest.slice(index)];
}

/** A to-do with an update's fields applied; `done` stamps or clears `doneAt`. */
function patchItem<T extends TodoItem>(item: T, { id: _id, done, ...patch }: UpdateInput): T {
  let doneAt = item.doneAt;
  if (done !== undefined) {
    doneAt = done ? new Date().toISOString() : null;
  }
  return { ...item, ...patch, doneAt };
}

/** Open to-dos keep their order; finished ones follow, most recently finished first. */
function orderItems(items: TodoItem[]): TodoItem[] {
  const open = items.filter(item => item.doneAt === null);
  const done = items.filter(item => item.doneAt !== null);
  // `toSorted()` is not available in Hermes.
  // eslint-disable-next-line unicorn/no-array-sort -- in-place sort of a local array
  done.sort((a, b) => (b.doneAt ?? '').localeCompare(a.doneAt ?? ''));
  return [...open, ...done];
}

function withoutHeldDeletes(items: TodoItem[]): TodoItem[] {
  return heldDeletes.size === 0 ? items : items.filter(item => !heldDeletes.has(item.id));
}

type MutationAuthContext = {
  epoch?: number;
};

type TodoItemUpdateContext = MutationAuthContext & {
  previous?: TodoItem[];
  generation?: number;
  detailKeyHash: string;
  detailGeneration?: number;
  previousDetail?: TodoItemDetail;
};

function isMutationSessionCurrent(epoch: number | undefined): boolean {
  return epoch !== undefined && isCurrentAuthEpoch(epoch) && !isSignOutActive();
}

/** The optimistic write, rollback and reconcile one cached array shares across mutations. */
function useOptimisticArray<TRow>(queryKey: readonly unknown[]) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const keyHash = hashKey(queryKey);
  return function optimistic<TInput>(
    apply: (rows: TRow[], input: TInput) => TRow[],
    /** The mutation's failure surface; the shared toast unless a form shows it inline. */
    reportFailure: MutationFailureReporter = showMutationError
  ) {
    const write = async (input: TInput, epoch: number) => {
      const isCurrent = () => isCurrentAuthEpoch(epoch) && !isSignOutActive();
      if (!isCurrent()) {
        return { epoch, generation: undefined, previous: undefined };
      }
      await queryClient.cancelQueries({ queryKey });
      if (!isCurrent()) {
        return { epoch, generation: undefined, previous: undefined };
      }
      const generation = nextMutationGeneration(keyHash);
      const previous = queryClient.getQueryData<TRow[]>(queryKey);
      queryClient.setQueryData<TRow[]>(queryKey, rows => (rows ? apply(rows, input) : rows));
      return { epoch, generation, previous };
    };
    return {
      write,
      onMutate: (input: TInput) => write(input, currentAuthEpoch()),
      onError: (
        error: { message: string },
        _input: TInput,
        context: { previous?: TRow[]; generation?: number; epoch?: number } | undefined
      ) => {
        if (!isMutationSessionCurrent(context?.epoch)) {
          return;
        }
        if (
          context?.previous &&
          context.generation !== undefined &&
          isLatestMutationGeneration(keyHash, context.generation)
        ) {
          queryClient.setQueryData(queryKey, context.previous);
        }
        reportFailure(error);
      },
      // eslint-disable-next-line max-params -- React Query's onSettled callback signature is (data, error, variables, context)
      onSettled: async (
        _data: unknown,
        _error: unknown,
        _input: TInput,
        context: MutationAuthContext | undefined
      ) => {
        if (!isMutationSessionCurrent(context?.epoch)) {
          return;
        }
        await invalidateTodoQueries(queryClient, trpc);
      },
    };
  };
}

// ── Lists ─────────────────────────────────────────────────────────────

/** Every list in the context, archived included; the screens split them by `archivedAt`. */
export function useTodoLists(organizationId: string | null, enabled = true) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.todos.lists.list.queryOptions({ organizationId, includeArchived: true }),
    enabled,
  });
}

/**
 * The list mutations for one context. `reportFailure` picks their failure
 * surface: the shared toast, or nothing for a form that keeps the draft and
 * shows the failure inline (the list settings sheet).
 */
export function useTodoListMutations(
  organizationId: string | null,
  reportFailure: MutationFailureReporter = showMutationError
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const listsKey = trpc.todos.lists.list.queryKey({ organizationId, includeArchived: true });
  const optimistic = useOptimisticArray<TodoList>(listsKey);

  const create = useMutation(
    trpc.todos.lists.create.mutationOptions({
      onMutate: () => ({ epoch: currentAuthEpoch() }),
      onError: (
        error: { message: string },
        _input: unknown,
        context: MutationAuthContext | undefined
      ) => {
        if (isMutationSessionCurrent(context?.epoch)) {
          reportFailure(error);
        }
      },
      onSuccess: (created: TodoList, _input: unknown, context: MutationAuthContext | undefined) => {
        if (!isMutationSessionCurrent(context?.epoch)) {
          return;
        }
        // The created list's screen reads this cache as it mounts, before the
        // invalidation below lands; without the row it renders its not-found state.
        queryClient.setQueryData<TodoList[]>(listsKey, lists =>
          lists ? [...lists.filter(list => list.id !== created.id), created] : [created]
        );
      },
      // eslint-disable-next-line max-params -- React Query's onSettled callback signature is (data, error, variables, context)
      onSettled: async (
        _data: unknown,
        _error: unknown,
        _input: unknown,
        context: MutationAuthContext | undefined
      ) => {
        if (!isMutationSessionCurrent(context?.epoch)) {
          return;
        }
        await invalidateTodoQueries(queryClient, trpc);
      },
    })
  );
  const update = useMutation(
    trpc.todos.lists.update.mutationOptions(
      optimistic<TodosInputs['lists']['update']>(
        (lists, { id, archived, ...patch }) =>
          lists.map(list => {
            if (list.id !== id) {
              return list;
            }
            let archivedAt = list.archivedAt;
            if (archived !== undefined) {
              archivedAt = archived ? (list.archivedAt ?? new Date().toISOString()) : null;
            }
            return { ...list, ...patch, archivedAt };
          }),
        reportFailure
      )
    )
  );
  const move = useMutation(trpc.todos.lists.move.mutationOptions(optimistic<MoveInput>(moveRow)));
  const remove = useMutation(
    trpc.todos.lists.delete.mutationOptions(
      optimistic<{ id: string }>((lists, { id }) => lists.filter(list => list.id !== id))
    )
  );

  return { create, update, move, remove };
}

// ── Items ─────────────────────────────────────────────────────────────

export function useTodoItems(listId: string) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.todos.items.list.queryOptions({ listId }),
    select: withoutHeldDeletes,
  });
}

export function useTodoItem(id: string) {
  const trpc = useTRPC();
  return useQuery(trpc.todos.items.get.queryOptions({ id }));
}

export function useUpNextTodos(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.todos.items.upNext.queryOptions({ organizationId, limit: 3 }),
    enabled,
  });
}

export function useSessionTodo(sessionId: string) {
  const trpc = useTRPC();
  return useQuery(trpc.todos.items.forSession.queryOptions({ sessionId }));
}

export function useTodoCandidates(sessionId: string, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.todos.items.candidatesForSession.queryOptions({ sessionId }),
    enabled,
  });
}

export function useTodoItemMutations(listId: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const itemsKey = trpc.todos.items.list.queryKey({ listId });
  const optimistic = useOptimisticArray<TodoItem>(itemsKey);
  const reconcile = {
    onMutate: () => ({ epoch: currentAuthEpoch() }),
    onError: (
      error: { message: string },
      _input: unknown,
      context: MutationAuthContext | undefined
    ) => {
      if (isMutationSessionCurrent(context?.epoch)) {
        showMutationError(error);
      }
    },
    // eslint-disable-next-line max-params -- React Query's onSettled callback signature is (data, error, variables, context)
    onSettled: async (
      _data: unknown,
      _error: unknown,
      _input: unknown,
      context: MutationAuthContext | undefined
    ) => {
      if (!isMutationSessionCurrent(context?.epoch)) {
        return;
      }
      await invalidateTodoQueries(queryClient, trpc);
    },
  };

  const create = useMutation(
    trpc.todos.items.create.mutationOptions(
      // The add row keeps the typed title and shows the failure inline, so the
      // shared toast would repeat it (inline-error pattern).
      optimistic<TodosInputs['items']['create']>((items, input) => {
        pendingTodoSequence += 1;
        const now = new Date().toISOString();
        const pending: TodoItem = {
          id: `${PENDING_TODO_ID_PREFIX}${pendingTodoSequence}`,
          listId: input.listId,
          title: input.title.trim(),
          notes: input.notes ?? null,
          doneAt: null,
          position: '',
          createdAt: now,
          updatedAt: now,
          sessions: [],
        };
        return [pending, ...items];
      }, reportNothing)
    )
  );
  const listUpdate = optimistic<UpdateInput>((items, input) =>
    orderItems(items.map(item => (item.id === input.id ? patchItem(item, input) : item)))
  );
  const update = useMutation(
    trpc.todos.items.update.mutationOptions({
      ...listUpdate,
      // The detail screen reads `items.get`, so the same patch lands there too.
      onMutate: async (input: UpdateInput) => {
        const epoch = currentAuthEpoch();
        const isCurrent = () => isCurrentAuthEpoch(epoch) && !isSignOutActive();
        const detailKey = trpc.todos.items.get.queryKey({ id: input.id });
        const detailKeyHash = hashKey(detailKey);
        let previousDetail: TodoItemDetail | undefined = undefined;
        let detailGeneration: number | undefined = undefined;
        if (isCurrent()) {
          await queryClient.cancelQueries({ queryKey: detailKey });
        }
        if (isCurrent()) {
          detailGeneration = nextMutationGeneration(detailKeyHash);
          previousDetail = queryClient.getQueryData<TodoItemDetail>(detailKey);
          queryClient.setQueryData(detailKey, detail =>
            detail ? patchItem(detail, input) : detail
          );
        }
        const listContext = await listUpdate.write(input, epoch);
        return {
          ...listContext,
          detailKeyHash,
          detailGeneration,
          previousDetail,
        };
      },
      onError: (
        error: { message: string },
        input: UpdateInput,
        context: TodoItemUpdateContext | undefined
      ) => {
        if (
          isMutationSessionCurrent(context?.epoch) &&
          context?.previousDetail &&
          context.detailGeneration !== undefined &&
          isLatestMutationGeneration(context.detailKeyHash, context.detailGeneration)
        ) {
          queryClient.setQueryData(
            trpc.todos.items.get.queryKey({ id: input.id }),
            context.previousDetail
          );
        }
        listUpdate.onError(error, input, context);
      },
    })
  );
  const move = useMutation(trpc.todos.items.move.mutationOptions(optimistic<MoveInput>(moveRow)));
  const linkSession = useMutation(trpc.todos.items.linkSession.mutationOptions(reconcile));
  const unlinkSession = useMutation(trpc.todos.items.unlinkSession.mutationOptions(reconcile));

  /**
   * Hide the to-do now and send the delete only once the undo toast expires,
   * so Undo never has to recreate it. The timer is module-owned: leaving the
   * screen still commits the delete. The delete belongs to the account that
   * scheduled it: once that account is gone the request, the failure toast, and
   * the cache refresh are skipped, and the held row is released so the list
   * keeps showing what the server still holds.
   */
  const removeWithUndo = useCallback(
    (item: TodoItem) => {
      heldDeletes.add(item.id);
      const refreshItems = () => {
        queryClient.setQueryData<TodoItem[]>(itemsKey, items => (items ? [...items] : items));
      };
      refreshItems();
      let settled = false;
      const epoch = currentAuthEpoch();
      const isCurrentSession = () => isMutationSessionCurrent(epoch);
      const commit = async () => {
        if (!isCurrentSession()) {
          heldDeletes.delete(item.id);
          refreshItems();
          return;
        }
        try {
          await trpcClient.todos.items.delete.mutate({ id: item.id });
        } catch (error) {
          if (isCurrentSession()) {
            showMutationError(
              error instanceof Error ? error : { message: i18n.t('common.somethingWentWrong') }
            );
          }
        } finally {
          heldDeletes.delete(item.id);
          if (isCurrentSession()) {
            await invalidateTodoQueries(queryClient, trpc);
          }
        }
      };
      const timer = setTimeout(() => {
        settled = true;
        void commit();
      }, TODO_UNDO_WINDOW_MS);
      toast(i18n.t('todos.item.deleted'), {
        duration: TODO_UNDO_WINDOW_MS,
        action: {
          label: i18n.t('todos.item.undo'),
          onClick: () => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            heldDeletes.delete(item.id);
            refreshItems();
          },
        },
      });
    },
    [itemsKey, queryClient, trpc]
  );

  return { create, update, move, linkSession, unlinkSession, removeWithUndo };
}
