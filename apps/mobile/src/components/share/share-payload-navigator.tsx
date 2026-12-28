import {
  type Href,
  useNavigationContainerRef,
  usePathname,
  useRootNavigationState,
  useRouter,
} from 'expo-router';
import { useEffect, useRef } from 'react';

import {
  isShareNavigationTargetFocused,
  navigationContainsShareGate,
  parseShareHrefParams,
  type PendingShareNavigation,
  shareDeliveryShareId,
  takePendingShareNavigation,
} from '@/lib/share-navigation';
import { useRootNavigationReady } from '@/lib/navigation-ready';

/**
 * Invisible mount: when a pending share navigation exists and the gate route
 * is absent from the navigation state, take it and route to the destination.
 * - Target not focused → router.push(href)
 * - Target already focused → router.setParams({ shareId, organizationId, autoSend: undefined }) only
 * Never cross-presentation replace; back stack stays intact.
 *
 * Both `push` and `setParams` reach the readiness assert (queued ROUTER_LINK
 * drains through getNavigateAction; setParams asserts directly), so both wait
 * for the container's ready bit — the same `useRootNavigationReady` gate the
 * root layout uses. A taken request is consumed by the effect once the gate
 * opens; nothing re-fires it.
 */
export function SharePayloadNavigator(): null {
  const router = useRouter();
  const pathname = usePathname();
  const rootState = useRootNavigationState();
  const navigationRef = useNavigationContainerRef();
  const navigationReady = useRootNavigationReady();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  useEffect(() => {
    // `navigationReady` is a state boolean: it can still read true in the
    // commit where the container detached, because its effect only schedules
    // `setReady(false)` for the next render. Re-read the container's own
    // ready bit before consuming a pending share, or `setParams`/`push`
    // asserts "Attempted to navigate before mounting the Root Layout".
    if (!navigationReady || !navigationRef.isReady()) {
      return;
    }
    if (navigationContainsShareGate(rootState)) {
      return;
    }

    const pending = takePendingShareNavigation();
    if (!pending) {
      return;
    }

    deliver(pending, router, pathnameRef.current);
  }, [navigationReady, navigationRef, rootState, router]);

  return null;
}

function deliver(
  pending: PendingShareNavigation,
  router: ReturnType<typeof useRouter>,
  pathname: string
): void {
  const focused = isShareNavigationTargetFocused(pending.href, pathname);
  if (focused) {
    // A null shareId is a non-share destination (e.g. Review PR): the target
    // screen is already focused, so there is nothing to push or deliver.
    if (!shareDeliveryShareId(pending)) {
      return;
    }
    // Committed href's org is the destination identity; path-only focus is
    // about the screen, not its params. undefined clears a stale org param.
    // A share-gate delivery never auto-sends, so clear any stale autoSend from
    // an older share in the same param update that names the newer share.
    router.setParams({
      shareId: pending.shareId,
      organizationId: parseShareHrefParams(pending.href).organizationId,
      autoSend: undefined,
    });
    return;
  }
  router.push(pending.href as Href);
}
