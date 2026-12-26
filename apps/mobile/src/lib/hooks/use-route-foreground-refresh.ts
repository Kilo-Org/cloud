import { partialMatchKey, useQueryClient } from '@tanstack/react-query';
import { useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';

import { setRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';

/**
 * Invalidates the given tRPC path-prefix query keys when the route regains
 * foreground freshness:
 *
 * - on the AppState false -> true transition to active while the route is
 *   focused, and
 * - on every route focus regain after the first (the mount focus is already
 *   covered by refetchOnMount).
 *
 * Keys are tRPC path-prefix arrays (e.g. `[['securityAgent']]`), which match
 * every procedure and scope variant under the prefix; only mounted observers
 * refetch.
 *
 * The keys double as the route's render-recovery scope unless the caller is a
 * mount whose keys are app-wide rather than the render payloads of one route
 * (`recoveryScope: false`): the recovery fallback must not refetch the whole
 * app's freshness for a screen that reads none of it.
 *
 * A caller can pass `onRefresh` to run targeted freshness work instead of
 * prefix-invalidating every key (for example, reconciling only page one of an
 * infinite query). The keys still define the route's render-recovery scope.
 *
 * A caller can pass `excludeQueryKeys` to skip more specific prefixes during
 * plain prefix invalidation while keeping them in the route's recovery scope
 * (for example, an infinite page a nested route reconciles itself).
 */
export function useRouteForegroundRefresh(
  queryKeys: readonly (readonly unknown[])[],
  options: {
    recoveryScope?: boolean;
    onRefresh?: () => void | Promise<void>;
    excludeQueryKeys?: readonly (readonly unknown[])[];
  } = {}
): void {
  const queryClient = useQueryClient();
  const navigation = useNavigation();
  const recoveryScope = options.recoveryScope ?? true;

  // Keep the latest callback in a ref for the same reason as the keys below:
  // an inline callback is a fresh reference every render, and changing the
  // effect/focus callback would re-subscribe on every render.
  const onRefreshRef = useRef(options.onRefresh);
  onRefreshRef.current = options.onRefresh;

  const excludeQueryKeysRef = useRef(options.excludeQueryKeys);
  excludeQueryKeysRef.current = options.excludeQueryKeys;

  // Keep the latest keys in a ref so the focus effect callback stays stable:
  // the owner passes an inline array literal, which is a fresh reference every
  // render, and a changing useFocusEffect callback would re-run on every render.
  const queryKeysRef = useRef(queryKeys);
  queryKeysRef.current = queryKeys;

  // The same keys are this route's render-recovery scope: when a screen of the
  // route throws while rendering one of these payloads, the recovery fallback
  // refetches them before remounting, so the throw is not replayed against the
  // cache. Recorded during render, not in an effect, because the screen that
  // needs it can throw on its first render (a persisted, poisoned cache) and
  // would then never commit the effect. The write is an idempotent entry in a
  // WeakMap keyed by this route's navigation object, derived only from the
  // hook's arguments, and the boundary reads it back for the same object.
  if (recoveryScope) {
    setRouteRecoveryScope(navigation, queryKeys);
  }

  const refresh = useCallback(() => {
    const onRefresh = onRefreshRef.current;
    if (onRefresh) {
      // A failed reconciliation must not escape as an unhandled rejection
      // from a lifecycle event; the next foreground/focus retries it. A
      // synchronous throw is handled the same way as a rejected promise.
      void (async () => {
        try {
          await onRefresh();
        } catch {
          // Preserve the cache; the next foreground/focus retries.
        }
      })();
      return;
    }
    const excludeQueryKeys = excludeQueryKeysRef.current ?? [];
    for (const queryKey of queryKeysRef.current) {
      void queryClient.invalidateQueries({
        queryKey,
        ...(excludeQueryKeys.length > 0
          ? {
              predicate: (query: { queryKey: readonly unknown[] }) =>
                !excludeQueryKeys.some(excluded => partialMatchKey(query.queryKey, excluded)),
            }
          : {}),
      });
    }
  }, [queryClient]);

  const firstFocusRef = useRef(true);

  // Subscribe to AppState directly and read focus live via
  // `navigation.isFocused()`. A focus value carried through React state or a
  // ref updated in an effect lags the navigation state, so it can still read
  // `true` for a route that has lost focus and would refresh an unfocused
  // route.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextState => {
      if (nextState !== 'active' || !navigation.isFocused()) {
        return;
      }
      refresh();
    });
    return () => {
      subscription.remove();
    };
  }, [navigation, refresh]);

  useFocusEffect(
    useCallback(() => {
      if (firstFocusRef.current) {
        firstFocusRef.current = false;
        return;
      }
      refresh();
    }, [refresh])
  );
}

/**
 * App-wide freshness: the same foreground refresh, without a render-recovery
 * scope. These keys are the whole app's freshness rather than one route's
 * render payloads, so a route screen that declared no reads of its own remounts
 * instead of refetching them.
 */
export function useAppWideForegroundRefresh(queryKeys: readonly (readonly unknown[])[]): void {
  useRouteForegroundRefresh(queryKeys, { recoveryScope: false });
}
