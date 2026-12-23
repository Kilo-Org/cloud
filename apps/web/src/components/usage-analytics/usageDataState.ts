export type UsageQueryOutcome = 'loading' | 'error' | 'success';

export function usageQueryOutcome(query: {
  isLoading: boolean;
  isError: boolean;
  hasData: boolean;
}): UsageQueryOutcome {
  // A background refetch can fail while previous data is still on screen.
  // Only treat that as a dashboard error when there is nothing to keep showing.
  if (query.isError && !query.hasData) return 'error';
  if (query.isLoading) return 'loading';
  return 'success';
}

/** A report is an error only when nothing in it loaded; otherwise each panel shows its own. */
export type UsageDashboardState = 'error' | 'pending' | 'ready';

export function resolveUsageDashboardState(args: {
  period: string;
  hasActiveFilters: boolean;
  summary: { requestCount: number } | undefined;
  tableRowCount: number | undefined;
  queries: readonly UsageQueryOutcome[];
}): UsageDashboardState {
  if (args.queries.length > 0 && args.queries.every(query => query === 'error')) return 'error';

  const usageDataPending =
    args.period === 'today' &&
    args.summary !== undefined &&
    args.tableRowCount !== undefined &&
    args.summary.requestCount === 0 &&
    args.tableRowCount === 0 &&
    !args.hasActiveFilters;

  return usageDataPending ? 'pending' : 'ready';
}
