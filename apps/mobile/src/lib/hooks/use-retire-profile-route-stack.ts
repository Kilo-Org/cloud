import { type NativeStackNavigationProp } from 'expo-router';
import { useEffect } from 'react';

import { takeRetirableProfileRoutes } from '@/lib/profile-stack-retirement';

/** The navigation object a screen of a Stack sees. */
type StackNavigation = NativeStackNavigationProp<Record<string, undefined>>;

/**
 * Finish pending profile-stack repairs for the Stack `navigation` belongs to.
 *
 * The rebuilt copy of a repaired screen is what finishes the repair: every
 * screen watches the Stack for the state that puts a rebuilt copy on top, and
 * removes the original below it then. Watching here rather than in the repairing
 * screen is what makes the removal happen at all — the repairing screen is
 * covered (and unmounted) by the time its rebuilt copy lands.
 */
export function useRetireProfileRouteStack(navigation: StackNavigation, stack: string): void {
  useEffect(() => {
    const retire = () => {
      const state = navigation.getState();
      const next = takeRetirableProfileRoutes({
        routes: state.routes,
        index: state.index,
        stack,
        now: Date.now(),
      });
      if (next === null) {
        return;
      }
      navigation.reset({ ...state, routes: next.routes, index: next.index });
    };
    // A screen can mount after the state that retired its original was applied by
    // another instance, and a navigator reports no further event for a stack that
    // is already settled, so judge the stack once as this instance mounts.
    retire();
    return navigation.addListener('state', retire);
  }, [navigation, stack]);
}
