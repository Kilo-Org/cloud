import { useState, useCallback, useEffect, useRef } from 'react';
import { useSearchParams } from 'next/navigation';
import { VALID_USAGE_VIEWS, type UsageView } from './types';
import {
  parseDashboardStateFromParams,
  resolveDefaultOrgScope,
  serializeFiltersToParams,
  serializeOrgScopeParam,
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

  // A same-page link, such as the app sidebar's `?view=ai-usage`, changes the
  // URL without a remount or `popstate`; follow its tab. URLs this hook wrote
  // itself are skipped, so an earlier write landing late cannot undo a later
  // tab change.
  const currentQuery = searchParams.toString();
  useEffect(() => {
    if (requestedQueries.current.has(currentQuery)) {
      if (currentQuery === lastRequestedQuery.current) requestedQueries.current.clear();
      return;
    }
    const view = new URLSearchParams(currentQuery).get('view');
    if (!VALID_USAGE_VIEWS.includes(view as UsageView)) return;
    setStateInternal(prev =>
      prev.usageView === view ? prev : { ...prev, usageView: view as UsageView }
    );
  }, [currentQuery]);

  // Mark as initialized after first render
  useEffect(() => {
    isInitialized.current = true;
    prevState.current = state;
  }, []);

  // Detect browser back/forward navigation and re-sync state from URL.
  // `syncDirection` avoids bouncing — only apply URL changes that came from
  // genuine navigation, not from our own `history.replaceState` writes.
  useEffect(() => {
    const callerDefaults: Partial<DashboardState> = {
      period: defaultPeriod,
      granularity: defaultGranularity,
      costSource: defaultCostSource,
      chartMetric: defaultChartMetric,
      groupBy: defaultGroupBy,
      personalView: defaultPersonalView,
      orgScope: defaultOrgScope,
      usageView: defaultUsageView,
    };

    const onPopState = () => {
      syncDirection.current = 'ignore';
      const params = new URLSearchParams(window.location.search);
      const restoredState = parseDashboardStateFromParams(params, callerDefaults);
      // Keep the last-synced snapshot aligned with the URL restored by
      // popstate even though the sync effect returns early under `'ignore'`;
      // otherwise re-selecting the pre-popstate state would look like a no-op.
      prevState.current = restoredState;
      setStateInternal(restoredState);

      // After the state update flushes, resume pushing to the URL.
      // One animation frame is enough for React to commit the state.
      requestAnimationFrame(() => {
        syncDirection.current = 'push';
      });
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [
    defaultPeriod,
    defaultGranularity,
    defaultCostSource,
    defaultChartMetric,
    defaultGroupBy,
    defaultPersonalView,
    defaultOrgScope,
    defaultUsageView,
  ]);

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

    // Set simple params
    params.set('period', state.period);
    params.set('granularity', state.granularity);
    params.set('metric', state.chartMetric);
    params.set('group', state.groupBy);

    if (state.costSource === 'market') {
      params.set('costSource', state.costSource);
    } else {
      params.delete('costSource');
    }

    if (state.accountFilter === 'all') {
      params.delete('accounts');
    } else {
      params.set('accounts', state.accountFilter);
    }

    if (state.personalView && state.personalView !== 'personal-only') {
      params.set('personalView', state.personalView);
    } else {
      params.delete('personalView');
    }

    serializeOrgScopeParam(params, state.orgScope, defaultOrgScope);
    // Drop the legacy org-wide param once migrated to `scope` (see dashboard).
    params.delete('viewAs');

    if (state.usageView === 'overview') {
      params.delete('view');
    } else {
      params.set('view', state.usageView);
    }

    serializeFiltersToParams(params, state.filters);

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
