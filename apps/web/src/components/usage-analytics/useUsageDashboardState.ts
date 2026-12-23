import { useState, useCallback, useEffect, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { GranularitySchema, MetricSchema } from '@/routers/usage-analytics-schemas';
import {
  parseAccountFilter,
  parseCostSource,
  VALID_PERIODS,
  VALID_USAGE_VIEWS,
  type PeriodOption,
  type UsageView,
} from './types';
import {
  deserializeFiltersFromParams,
  isValidDimension,
  parseDashboardStateFromParams,
  resolveDefaultOrgScope,
  resolveOrgScopeFromParams,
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
  const router = useRouter();
  const searchParams = useSearchParams();
  const defaultOrgScope = resolveDefaultOrgScope(defaultState);
  const [state, setStateInternal] = useState<DashboardState>(() =>
    parseDashboardStateFromParams(new URLSearchParams(searchParams.toString()), defaultState)
  );

  const isInitialized = useRef(false);
  const prevState = useRef<DashboardState | null>(null);
  const syncDirection = useRef<'push' | 'ignore'>('push');
  // Query strings this hook asked the router for and that have not all landed.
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
  // `router.replace` triggers `popstate` on the same page; we use
  // `syncDirection` to avoid bouncing — only apply URL changes that came
  // from genuine navigation, not from our own `router.replace`.
  useEffect(() => {
    const onPopState = () => {
      syncDirection.current = 'ignore';
      const params = new URLSearchParams(window.location.search);

      const period = VALID_PERIODS.includes(params.get('period') as PeriodOption)
        ? (params.get('period') as PeriodOption)
        : state.period;
      const parsedGranularity = GranularitySchema.safeParse(params.get('granularity'));
      const granularity = parsedGranularity.success ? parsedGranularity.data : state.granularity;
      const costSource = parseCostSource(params.get('costSource'));
      const parsedMetric = MetricSchema.safeParse(params.get('metric'));
      const chartMetric = parsedMetric.success ? parsedMetric.data : state.chartMetric;
      const groupByRaw = params.get('group');
      const groupBy =
        groupByRaw === 'none' || isValidDimension(groupByRaw ?? '')
          ? (groupByRaw as DashboardState['groupBy'])
          : state.groupBy;
      const personalView = params.get('personalView') ?? state.personalView;
      const orgScope = resolveOrgScopeFromParams(params, defaultOrgScope);
      const usageViewRaw = params.get('view');
      const usageView = VALID_USAGE_VIEWS.includes(usageViewRaw as UsageView)
        ? (usageViewRaw as UsageView)
        : 'overview';
      const filters = deserializeFiltersFromParams(params);

      const restoredState: DashboardState = {
        period,
        granularity,
        costSource,
        chartMetric,
        filters,
        accountFilter: parseAccountFilter(params.get('accounts')),
        groupBy,
        personalView,
        orgScope,
        usageView,
      };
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
    defaultOrgScope,
    state.period,
    state.granularity,
    state.costSource,
    state.chartMetric,
    state.groupBy,
    state.personalView,
    state.orgScope,
    state.usageView,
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
    requestedQueries.current.add(queryString);
    lastRequestedQuery.current = queryString;
    const url = new URL(window.location.origin + window.location.pathname);
    if (queryString) url.search = queryString;

    router.replace(url.toString(), { scroll: false });
    // searchParams intentionally excluded: the effect overwrites every relevant
    // key from `state` anyway, so stale searchParams never produces incorrect
    // output and including it would cause spurious re-runs after router.replace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router, state]);

  const setState = useCallback((updates: Partial<DashboardState>) => {
    setStateInternal(prev => ({ ...prev, ...updates }));
  }, []);

  return { state, setState };
}
