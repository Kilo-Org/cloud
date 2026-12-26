import { useCallback } from 'react';
import { useFocusEffect, useRouter } from 'expo-router';

import { pushAgentSessionOnce } from '@/components/agents/agent-session-nav-guard';
import { useAgentSessionNavGuardState } from '@/components/agents/agent-session-nav-guard-context';

/**
 * Single-push navigation to a session's agent-chat route. Every session row
 * uses this hook, so two taps in quick succession push the route once.
 *
 * The guard state also clears when the calling screen regains focus, so a tap
 * right after the user returns from the session screen always navigates. When a
 * provider owns the shared state it owns that focus reset too, so a consumer
 * mounting while the screen is focused cannot re-arm the guard for everyone.
 * Without a provider the hook resets its local fallback itself; the
 * `useFocusEffect` call works in a non-screen component too, as the Agents list
 * body (`session-list-content.tsx`) already relies on.
 */
export function useAgentSessionNavigator(): (
  sessionId: string,
  organizationId?: string | null,
  title?: string
) => void {
  const router = useRouter();
  const { state: guardState, hasProvider } = useAgentSessionNavGuardState();

  useFocusEffect(
    useCallback(() => {
      if (!hasProvider) {
        guardState.lastPushAt = 0;
      }
    }, [guardState, hasProvider])
  );

  return useCallback(
    (sessionId: string, organizationId?: string | null, title?: string) => {
      pushAgentSessionOnce({
        state: guardState,
        router,
        now: Date.now(),
        sessionId,
        organizationId,
        title,
      });
    },
    [router, guardState]
  );
}
