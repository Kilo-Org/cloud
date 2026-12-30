import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { notificationHaptic } from '@/lib/haptics';
import { type Href, useRouter } from 'expo-router';
import { useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner-native';

import { appendNewSessionPrefill } from '@/components/agents/new-session-prefill';
import { NEW_SESSION_PATH } from '@/components/agents/session-list-routes';
import { useAgentSessionNavigator } from '@/components/agents/use-agent-session-navigator';
import { useNewSessionNavigator } from '@/components/agents/use-new-session-navigator';
import { i18n } from '@/i18n';
import { invalidateAgentSessionQueries } from '@/lib/agent-session-cache';
import { startAgent } from '@/lib/app-actions/start-agent';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { isMoneyRole, useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { linkStartedTodoSession } from '@/lib/hooks/todo-session-link';
import { announceTrialRefusal } from '@/lib/refusal-toast';
import { todoSessionPrompt } from '@/lib/todos/todo-model';
import {
  beginTodoStart,
  getTodoStartsSnapshot,
  subscribeTodoStarts,
} from '@/lib/todos/todo-start-store';
import { type TodoList } from '@/lib/todos/todo-types';
import { billingActionFor, billingHrefFor } from '@/lib/trial-refusal';
import { useTRPC } from '@/lib/trpc';

type StartableTodo = { id: string; title: string; notes: string | null };
type StartDefaults = Pick<TodoList, 'organizationId' | 'gitUrl' | 'mode' | 'model' | 'variant'>;

/** What the to-do screens get from `useStartTodo`. */
export type StartTodoControls = {
  review: (todo: StartableTodo, list: StartDefaults) => void;
  startNow: (todo: StartableTodo, list: StartDefaults) => Promise<void>;
  /** Whether this to-do's start is in flight, for its row's spinner and control. */
  isStarting: (todoId: string) => boolean;
};

/** The new-session route prefilled from a to-do and its list's defaults. */
function todoNewSessionHref(todo: StartableTodo, list: StartDefaults): Href {
  const base = list.organizationId
    ? `${NEW_SESSION_PATH}?organizationId=${encodeURIComponent(list.organizationId)}`
    : NEW_SESSION_PATH;
  return appendNewSessionPrefill(base, {
    repo: list.gitUrl ?? undefined,
    mode: list.mode ?? undefined,
    model: list.model ?? undefined,
    variant: list.variant ?? undefined,
    prompt: todoSessionPrompt(todo),
    todoId: todo.id,
    todoTitle: todo.title,
  }) as Href;
}

/**
 * Start a session from a to-do. `review` opens the prefilled new-session
 * screen; `startNow` sends at once through the same `startAgent` prepare the
 * OS surfaces use, links the session, and opens it. Sending at once needs the
 * list's repository, so without one `startNow` falls back to the review.
 */
export function useStartTodo(): StartTodoControls {
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const navigateToSession = useAgentSessionNavigator();
  const { openNewSessionHref } = useNewSessionNavigator();
  // A to-do list names its own organization, so the role the refusal copy and
  // its step follow is looked up per press from the shared membership list.
  const { orgs } = useOrgBoundary();
  const router = useRouter();
  const { t } = useTranslation();
  // One app-scoped admission per to-do: every mounted surface shares the
  // pending entry, so a start on one surface refuses a second press on another
  // and survives an ordinary surface unmount.
  const starts = useSyncExternalStore(
    subscribeTodoStarts,
    getTodoStartsSnapshot,
    getTodoStartsSnapshot
  );

  const review = useCallback(
    (todo: StartableTodo, list: StartDefaults) => {
      openNewSessionHref(todoNewSessionHref(todo, list));
    },
    [openNewSessionHref]
  );

  const startNow = useCallback(
    async (todo: StartableTodo, list: StartDefaults) => {
      if (!list.gitUrl) {
        review(todo, list);
        return;
      }
      const epoch = currentAuthEpoch();
      const attempt = beginTodoStart(todo.id);
      if (attempt === null) {
        return;
      }
      const isStale = (): boolean =>
        !attempt.owns() || !isCurrentAuthEpoch(epoch) || isSignOutActive();
      // The list carries its own organization, so the role is resolved for that
      // membership rather than for whichever organization the device has
      // selected: the refusal's copy and the step it offers must describe one
      // reader. The lookup reads the same membership list `useCanManageBilling`
      // reads, at the press, because the list is an argument here.
      const canManageBilling = isMoneyRole(
        orgs?.find(entry => entry.organizationId === list.organizationId)?.role
      );
      try {
        const result = await startAgent({
          prompt: todoSessionPrompt(todo),
          repository: list.gitUrl,
          mode: list.mode ?? undefined,
          model: list.model ?? undefined,
          variant: list.variant ?? undefined,
          organizationId: list.organizationId ?? undefined,
          canManageBilling,
        });
        if (isStale()) {
          return;
        }
        if (!result.ok) {
          // The toast owns the refusal copy and nothing renders a phase on the
          // row, so the admission is released below rather than settled as a
          // failure: a settled entry would stay in the store for the life of
          // this surface. The plan refusal offers the step that ends it to the
          // role that can take it; every other failure keeps its own copy.
          announceTrialRefusal(
            result.message,
            billingActionFor(canManageBilling, t('organization.hub.manageBilling'), () => {
              router.push(billingHrefFor(list.organizationId));
            }),
            result.trialRefusal === true
          );
          return;
        }
        if (!result.sessionId) {
          toast.error(result.message);
          return;
        }
        notificationHaptic(Haptics.NotificationFeedbackType.Success);
        // The session already exists, so open it now rather than waiting on
        // the link, rename, and cache refresh chain.
        navigateToSession(result.sessionId, list.organizationId);
        // The link and cache refresh still run concurrently in the background.
        // The to-do has no session until the link lands, so the start stays
        // admitted until both settle: ending the row's spinner earlier would
        // let a second press start a second session for the same to-do.
        // A failed link or cache refresh is reported without blocking the open.
        const link = linkStartedTodoSession({
          queryClient,
          trpc,
          todoId: todo.id,
          sessionId: result.sessionId,
          title: todo.title,
          refreshSessions: false,
        });
        // One refresh for the whole start, after the link/rename attempt
        // settles, including blank titles and failed attempts. The account
        // fence keeps it from running under a later account.
        const refresh = (async () => {
          try {
            await link;
          } catch {
            // The link failure is already reported; the refresh still runs.
          }
          if (!isStale()) {
            await invalidateAgentSessionQueries(queryClient, trpc);
          }
        })();
        const settled = await Promise.allSettled([link, refresh]);
        if (settled.some(outcome => outcome.status === 'rejected') && !isStale()) {
          toast.error(i18n.t('todos.item.startRefreshFailed'));
        }
      } catch {
        // Callers fire this without awaiting, so a failure has to be reported
        // here rather than escape as an unhandled rejection. The toast owns the
        // copy; the admission is released by the `finally` below. A cleared
        // admission (sign-out or account switch) suppresses the stale notice.
        if (!isStale()) {
          toast.error(i18n.t('common.somethingWentWrong'));
        }
      } finally {
        // One release per start: the row's spinner ends here whether the start
        // reached a session or was refused, and no phase is left behind. This
        // is a generation-checked no-op if the account boundary already
        // invalidated the token.
        attempt.abandon();
      }
    },
    [navigateToSession, orgs, queryClient, review, router, t, trpc]
  );

  const isStarting = useCallback(
    (todoId: string) => starts.states.get(todoId)?.status === 'pending',
    [starts.states]
  );

  return { review, startNow, isStarting };
}
