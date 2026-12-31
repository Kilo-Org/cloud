import { useCallback } from 'react';
import { type Href, useFocusEffect, useRouter } from 'expo-router';

import { claimAgentPush } from '@/components/agents/agent-session-nav-guard';
import { useAgentSessionNavGuardState } from '@/components/agents/agent-session-nav-guard-context';
import { getNewAgentSessionPath } from '@/components/agents/session-list-routes';

/**
 * Single-push navigation to the new-session composer. Every composer entry
 * point uses this hook, so two taps in quick succession open the composer
 * once: a second push while the first was still in flight left a second
 * `agent-chat/new` screen on the native stack.
 *
 * The guard state clears when the calling screen regains focus, so a tap right
 * after the user returns from the composer always navigates. When a provider
 * owns the shared state it owns that focus reset too, so a consumer mounting
 * while the screen is focused cannot re-arm the guard for everyone. Without a
 * provider the hook resets its local fallback itself; the `useFocusEffect`
 * call works in a non-screen component too (the Agents list body already
 * relies on that for session rows).
 */
export function useNewSessionNavigator() {
  const router = useRouter();
  const { state: guardState, hasProvider } = useAgentSessionNavGuardState();

  useFocusEffect(
    useCallback(() => {
      if (!hasProvider) {
        guardState.lastPushAt = 0;
      }
    }, [guardState, hasProvider])
  );

  const beginNewSessionNavigation = useCallback(
    () => claimAgentPush(guardState, Date.now()),
    [guardState]
  );

  // A push the navigator dropped leaves nothing for the window to protect, so
  // the next press must be able to go straight out. Only a caller that can tell
  // a dropped push from an accepted one releases the window early; every other
  // entry point keeps the plain guard, which clears on the caller's next focus.
  const resetNewSessionGuard = useCallback(() => {
    guardState.lastPushAt = 0;
  }, [guardState]);

  const openNewSessionHref = useCallback(
    (href: Href) => {
      if (beginNewSessionNavigation()) {
        router.push(href);
      }
    },
    [beginNewSessionNavigation, router]
  );

  const openNewSession = useCallback(
    (organizationId: string | null) => {
      openNewSessionHref(getNewAgentSessionPath(organizationId) as Href);
    },
    [openNewSessionHref]
  );

  return {
    openNewSession,
    openNewSessionHref,
    beginNewSessionNavigation,
    resetNewSessionGuard,
  };
}
