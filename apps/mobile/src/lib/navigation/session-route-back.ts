import { useFocusEffect } from 'expo-router';
import { useCallback } from 'react';
import { BackHandler } from 'react-native';

import { useSessionBack } from '@/lib/navigation/back-to-agents-sessions';

const popWithNavigator = () => false;

/**
 * System Back on the agent-chat session route.
 *
 * With a route beneath the session, the press belongs to the navigator: it pops
 * one screen and the history list it reveals keeps its scope and search, so
 * this listener returns `false`. With nothing beneath — the route is the
 * stack's only screen — it leaves for the sessions list through the same rule
 * as the header's back control and consumes the press.
 */
export function useSessionRouteBack(): void {
  const sessionBack = useSessionBack(popWithNavigator);
  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener('hardwareBackPress', sessionBack);
      return () => {
        subscription.remove();
      };
    }, [sessionBack])
  );
}
