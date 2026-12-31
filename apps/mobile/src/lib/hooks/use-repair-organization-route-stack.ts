import {
  type Href,
  type NativeStackNavigationProp,
  useNavigation,
  usePathname,
  useRouter,
} from 'expo-router';
import { useEffect, useRef } from 'react';

import { ORGANIZATION_HUB_PATH, ORGANIZATION_HUB_ROUTE_NAME } from '@/lib/organization-navigation';
import {
  isFocusedProfileScreen,
  profileScreenPath,
  type ProfileStackParents,
  profileStackRepair,
  withRebuiltParents,
} from '@/lib/profile-route-stack';
import {
  notePendingProfileRetirement,
  takeRetirableProfileRoutes,
} from '@/lib/profile-stack-retirement';

/** The navigation object a screen of a Stack sees. */
type StackNavigation = NativeStackNavigationProp<Record<string, undefined>>;

/**
 * The Stack the organization screens are mounted in: the organization layout's
 * own Stack, the scope the retirement module keys a pending removal by so other
 * navigators neither consume nor discard it.
 */
const ORGANIZATION_STACK = 'organization';

/**
 * The organization screens the repair may rebuild, in the Profile tab's Stack
 * below the organization layout: the hub (`index`) plus every child the hub
 * pushes. Expo Router names a screen after its file below the layout that
 * declares it, the same shape the profile route names rely on.
 */
export const ORGANIZATION_ROUTE_NAMES: readonly string[] = [
  ORGANIZATION_HUB_ROUTE_NAME,
  'audit-log',
  'billing',
  'credit-activity',
  'guardrails',
  'group-form',
  'groups',
  'invoices',
  'members',
  'mode-form',
  'modes',
  'providers-and-models',
  'request-logs',
  'usage',
  'usage-breakdown',
  '[org-id]',
];

/**
 * Give an organization screen the hub when it is missing beneath it.
 *
 * The organization hub is the first route of the organization Stack
 * (`organization/_layout.tsx`), and the hub pushes its children on top of
 * itself. A deep link, a relaunch restore, or a link delivered while another
 * route is focused pushes ONE child: Back then leaves the organization tree at
 * once instead of stepping back to the hub the reader would have passed on the
 * way in.
 *
 * The repair pushes the missing hub, re-pushes this screen above it, and
 * retires the original copy once its replacement is on top — the same moves the
 * profile screens make (`use-repair-profile-route-stack.ts`), and every step is
 * a plain push or a reset that keeps the focused screen where it is, the shapes
 * the Android native stack commits cleanly (`stack-safe-replace.ts`). The
 * rebuilt pushes carry `PROFILE_STACK_REBUILT_PARAM`, which turns their
 * transitions off in the layout's screen options and tells a rebuilt screen not
 * to repair again.
 *
 * The decision is taken once this screen is the focused one, never from its own
 * first render: a route renders before the navigator's state lists it as
 * current, so an earlier read sees the previous screen and rebuilds the wrong
 * stack.
 */
export function useRepairOrganizationRouteStack({
  self,
}: Readonly<{
  /** The href that re-opens this screen above the hub. */
  self: Href;
}>): void {
  const router = useRouter();
  const navigation = useNavigation<StackNavigation>();
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const screenPath = profileScreenPath(self);

  useEffect(() => {
    // One decision per mounted screen, whatever it decides.
    let decided = false;

    const decide = () => {
      if (decided) {
        return;
      }
      const state = navigation.getState();
      const current = state.routes[state.index];
      if (current === undefined) {
        return;
      }
      if (
        !isFocusedProfileScreen({
          pathname: pathnameRef.current,
          screenPath,
          currentRouteName: current.name,
          profileRouteNames: ORGANIZATION_ROUTE_NAMES,
          currentParams: current.params,
        })
      ) {
        return;
      }
      decided = true;
      const toPush = profileStackRepair({
        routes: state.routes,
        currentIndex: state.index,
        // An outside screen that deliberately opened an organization child
        // (the session opener) owns its Back target, so the tree is never
        // built under it — the rule `profileStackRepair` applies to the
        // profile screens.
        openedOutsideProfileTree: false,
        parents: { list: true, overview: false } satisfies ProfileStackParents,
        listRouteName: ORGANIZATION_HUB_ROUTE_NAME,
        overviewRouteName: ORGANIZATION_HUB_ROUTE_NAME,
      });
      if (!(toPush.list || toPush.overview)) {
        return;
      }
      // This copy is about to be replaced by the rebuilt one above the hub, and
      // a covered screen stops running code, so the removal is recorded where
      // any organization screen can finish it (`profile-stack-retirement.ts`).
      notePendingProfileRetirement({
        key: current.key,
        stack: ORGANIZATION_STACK,
        selfName: current.name,
        now: Date.now(),
      });
      router.push(withRebuiltParents(ORGANIZATION_HUB_PATH));
      router.push(withRebuiltParents(self));
    };

    const unsubscribeDecide = navigation.addListener('state', decide);
    // The focused pathname settles on its own render, after a state event.
    decide();
    return unsubscribeDecide;
  }, [navigation, router, screenPath, self]);

  // The rebuilt copy of a repaired screen is what finishes the repair: every
  // organization screen watches the Stack for the state that puts a rebuilt
  // copy on top, and removes the original below it then. Watching here rather
  // than in the repairing screen is what makes the removal happen at all — the
  // repairing screen is covered (and unmounted) by the time its rebuilt copy
  // lands.
  useEffect(() => {
    const retire = () => {
      const state = navigation.getState();
      const next = takeRetirableProfileRoutes({
        routes: state.routes,
        index: state.index,
        stack: ORGANIZATION_STACK,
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
  }, [navigation]);
}
