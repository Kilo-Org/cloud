import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { notificationHaptic } from '@/lib/haptics';
import { type Href, useRouter } from 'expo-router';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner-native';

import { appendNewSessionPrefill } from '@/components/agents/new-session-prefill';
import { useAgentSessionNavigator } from '@/components/agents/use-agent-session-navigator';
import { useNewSessionNavigator } from '@/components/agents/use-new-session-navigator';
import { i18n } from '@/i18n';
import { invalidateAgentSessionQueries } from '@/lib/agent-session-cache';
import { startAgent } from '@/lib/app-actions/start-agent';
import { isMoneyRole, useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { linkStartedTodoSession } from '@/lib/hooks/todo-session-link';
import { useKeyedSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { announceTrialRefusal } from '@/lib/refusal-toast';
import { todoSessionPrompt } from '@/lib/todos/todo-model';
import { type TodoList } from '@/lib/todos/todo-types';
import { billingActionFor, billingHrefFor } from '@/lib/trial-refusal';
import { useTRPC } from '@/lib/trpc';

type StartableTodo = { id: string; title: string; notes: string | null };
type StartDefaults = Pick<TodoList, 'organizationId' | 'gitUrl' | 'mode' | 'model' | 'variant'>;

/**
 * The adapter's failure type. A refused start is never filed: the toast owns the
 * copy and the row renders only its pending phase, so the admission is released
 * instead of settled.
 */
type StartTodoFailure = { readonly kind: 'start-failed' };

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
    ? `/(app)/agent-chat/new?organizationId=${encodeURIComponent(list.organizationId)}`
    : '/(app)/agent-chat/new';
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
  // One admission per to-do: a to-do already starting refuses a second press,
  // and its row reads the pending entry for its spinner.
  const starts = useKeyedSurfaceFeedback<string, StartTodoFailure>();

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
      const attempt = starts.begin(todo.id);
      if (attempt === null) {
        return;
      }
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
        if (!result.ok) {
          // An account transition owns a cancelled start: stay silent like the
          // parked-action consumer, with no error toast for work the person did
          // not finish under their current account.
          if (result.code === 'start-cancelled') {
            return;
          }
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
        // The to-do has no session until the link lands, so the start stays
        // admitted: ending the row's spinner here would let a second press
        // start a second session for the same to-do.
        // Nothing below may stop the session from opening: a failed link or
        // cache refresh is reported and the session still opens.
        const settled = await Promise.allSettled([
          linkStartedTodoSession({
            queryClient,
            trpc,
            todoId: todo.id,
            sessionId: result.sessionId,
            title: todo.title,
          }),
          invalidateAgentSessionQueries(queryClient, trpc),
        ]);
        if (settled.some(outcome => outcome.status === 'rejected')) {
          toast.error(i18n.t('todos.item.startRefreshFailed'));
        }
        navigateToSession(result.sessionId, list.organizationId);
      } catch {
        // Callers fire this without awaiting, so a failure has to be reported
        // here rather than escape as an unhandled rejection. The toast owns the
        // copy; the admission is released by the `finally` below.
        toast.error(i18n.t('common.somethingWentWrong'));
      } finally {
        // One release per start: the row's spinner ends here whether the start
        // reached a session or was refused, and no phase is left behind.
        attempt.abandon();
      }
    },
    [navigateToSession, orgs, queryClient, review, router, starts, t, trpc]
  );

  const isStarting = useCallback(
    (todoId: string) => starts.snapshot.states.get(todoId)?.status === 'pending',
    [starts.snapshot.states]
  );

  return { review, startNow, isStarting };
}
