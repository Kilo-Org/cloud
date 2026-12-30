import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  parseDashboardStateFromParams,
  resolveDefaultOrgScope,
  serializeDashboardStateToParams,
  type DashboardState,
} from './dashboard-state';

export {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  resolveDefaultOrgScope,
  resolveOrgScopeFromParams,
  serializeOrgScopeParam,
} from './dashboard-state';
export type { DashboardState } from './dashboard-state';

export function useUsageDashboardState(defaultState?: Partial<DashboardState>): {
  state: DashboardState;
  setState: (updates: Partial<DashboardState>) => void;
} {
  const searchParams = useSearchParams();
  const defaultPeriod = defaultState?.period;
  const defaultGranularity = defaultState?.granularity;
  const defaultCostSource = defaultState?.costSource;
  const defaultChartMetric = defaultState?.chartMetric;
  const defaultGroupBy = defaultState?.groupBy;
  const defaultPersonalView = defaultState?.personalView;
  const defaultOrgScope = resolveDefaultOrgScope(defaultState);
  const defaultUsageView = defaultState?.usageView;
  const [state, setStateInternal] = useState<DashboardState>(() =>
    parseDashboardStateFromParams(new URLSearchParams(searchParams.toString()), defaultState)
  );

  const isInitialized = useRef(false);
  const prevState = useRef<DashboardState | null>(null);
  const syncDirection = useRef<'push' | 'ignore'>('push');
  // Query strings this hook wrote to the URL and that have not all landed.
  const requestedQueries = useRef(new Set<string>());
  const lastRequestedQuery = useRef<string | null>(null);

  const callerDefaults = useMemo<Partial<DashboardState>>(
    () => ({
      period: defaultPeriod,
      granularity: defaultGranularity,
      costSource: defaultCostSource,
      chartMetric: defaultChartMetric,
      groupBy: defaultGroupBy,
      personalView: defaultPersonalView,
      orgScope: defaultOrgScope,
      usageView: defaultUsageView,
    }),
    [
      defaultPeriod,
      defaultGranularity,
      defaultCostSource,
      defaultChartMetric,
      defaultGroupBy,
      defaultPersonalView,
      defaultOrgScope,
      defaultUsageView,
    ]
  );

  const applyUrlParams = useCallback(
    (params: URLSearchParams) => {
      syncDirection.current = 'ignore';
      const restoredState = parseDashboardStateFromParams(params, callerDefaults);
      // Keep the last-synced snapshot aligned with the URL restored by
      // navigation even though the sync effect returns early under `'ignore'`;
      // otherwise re-selecting the pre-navigation state would look like a no-op.
      prevState.current = restoredState;
      setStateInternal(restoredState);

      // After the state update flushes, resume pushing to the URL.
      // One animation frame is enough for React to commit the state.
      requestAnimationFrame(() => {
        syncDirection.current = 'push';
      });
    },
    [callerDefaults]
  );

  // A same-page link, such as the app sidebar's `?view=ai-usage`, changes the
  // URL without a remount or `popstate`; re-sync the full state from it. URLs
  // this hook wrote itself are skipped, so an earlier write landing late cannot
  // undo a later navigation.
  const currentQuery = searchParams.toString();
  const lastObservedQuery = useRef<string | null>(currentQuery);
  useEffect(() => {
    if (lastObservedQuery.current === currentQuery) return;
    lastObservedQuery.current = currentQuery;
    if (requestedQueries.current.has(currentQuery)) {
      if (currentQuery === lastRequestedQuery.current) requestedQueries.current.clear();
      return;
    }
    applyUrlParams(new URLSearchParams(currentQuery));
  }, [currentQuery, applyUrlParams]);

  // Mark as initialized after first render
  useEffect(() => {
    isInitialized.current = true;
    prevState.current = state;
  }, []);

  // Detect browser back/forward navigation and re-sync state from URL.
  // `syncDirection` avoids bouncing — only apply URL changes that came from
  // genuine navigation, not from our own `history.replaceState` writes.
  useEffect(() => {
    const onPopState = () => {
      applyUrlParams(new URLSearchParams(window.location.search));
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [applyUrlParams]);

  // Sync state to URL parameters when state changes
  useEffect(() => {
    if (!isInitialized.current) return;
    if (syncDirection.current === 'ignore') return;
    if (!prevState.current) {
      prevState.current = state;
      return;
    }
    // Skip if nothing changed
    if (JSON.stringify(prevState.current) === JSON.stringify(state)) return;
    prevState.current = state;

    const params = new URLSearchParams(searchParams.toString());
    serializeDashboardStateToParams(params, state, defaultOrgScope);

    const queryString = params.toString();
    const url = new URL(window.location.origin + window.location.pathname);
    if (queryString) url.search = queryString;

    try {
      window.history.replaceState(window.history.state, '', url.toString());
      requestedQueries.current.add(queryString);
      lastRequestedQuery.current = queryString;
    } catch {
      // History updates can be rejected (e.g. rate limits or sandboxed
      // environments); keep the in-memory dashboard state working.
    }
    // searchParams intentionally excluded: the effect overwrites every relevant
    // key from `state` anyway, so stale searchParams never produces incorrect
    // output and including it would cause spurious re-runs after replaceState.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const setState = useCallback((updates: Partial<DashboardState>) => {
    setStateInternal(prev => ({ ...prev, ...updates }));
  }, []);

  return { state, setState };
}
