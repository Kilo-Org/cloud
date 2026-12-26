import { useCallback } from 'react';
import { useFocusEffect, useRouter } from 'expo-router';

import { pushAgentSessionOnce } from '@/components/agents/agent-session-nav-guard';
import { useAgentSessionNavGuardState } from '@/components/agents/agent-session-nav-guard-context';

/**
 * Single-push navigation to a session's agent-chat route. Every session row
 * uses this hook, so two taps in quick succession push the route once.
 *
 * The guard state also clears when the calling screen regains focus, so a tap
 * right after the user returns from the session screen always navigates. The
 * `useFocusEffect` call works in a non-screen component too; the Agents list
 * body (`session-list-content.tsx`) already relies on that.
 */
export function useAgentSessionNavigator(): (
  sessionId: string,
  organizationId?: string | null,
  title?: string
) => void {
  const router = useRouter();
  const guardState = useAgentSessionNavGuardState();

  useFocusEffect(
    useCallback(() => {
      guardState.lastPushAt = 0;
    }, [guardState])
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
