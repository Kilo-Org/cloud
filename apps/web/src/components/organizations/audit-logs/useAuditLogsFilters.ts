import { useState, useCallback, useEffect, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { AuditLogAction } from '@kilocode/web-shared/lib/organizations/audit-log-actions';

export type AuditLogsFilters = {
  action?: AuditLogAction[];
  actorEmail?: string;
  fuzzySearch?: string;
  startTime?: Date;
  endTime?: Date;
};

type UseAuditLogsFiltersProps = {
  onFiltersChange: () => void; // Function to call when filters change, typically to reset pagination
};

const DEBOUNCE_DELAY_MS = 300;
const DEBOUNCED_FILTER_KEYS: ReadonlySet<keyof AuditLogsFilters> = new Set([
  'actorEmail',
  'fuzzySearch',
]);

// Helper functions for URL parameter serialization
function serializeFiltersToParams(filters: AuditLogsFilters): URLSearchParams {
  const params = new URLSearchParams();

  if (filters.action && filters.action.length > 0) {
    params.set('action', filters.action.join(','));
  }
  if (filters.actorEmail) {
    params.set('actorEmail', filters.actorEmail);
  }
  if (filters.fuzzySearch) {
    params.set('fuzzySearch', filters.fuzzySearch);
  }
  if (filters.startTime) {
    params.set('startTime', filters.startTime.toISOString());
  }
  if (filters.endTime) {
    params.set('endTime', filters.endTime.toISOString());
  }

  return params;
}

function deserializeFiltersFromParams(searchParams: URLSearchParams): AuditLogsFilters {
  const filters: AuditLogsFilters = {};

  const actionParam = searchParams.get('action');
  if (actionParam) {
    const actions = actionParam
      .split(',')
      .filter((action): action is AuditLogAction => AuditLogAction.safeParse(action).success);
    if (actions.length > 0) {
      filters.action = actions;
    }
  }

  const actorEmailParam = searchParams.get('actorEmail');
  if (actorEmailParam) {
    filters.actorEmail = actorEmailParam;
  }

  const fuzzySearchParam = searchParams.get('fuzzySearch');
  if (fuzzySearchParam) {
    filters.fuzzySearch = fuzzySearchParam;
  }

  const startTimeParam = searchParams.get('startTime');
  if (startTimeParam) {
    try {
      const date = new Date(startTimeParam);
      if (!isNaN(date.getTime())) {
        filters.startTime = date;
      }
    } catch {
      // Ignore invalid dates
    }
  }

  const endTimeParam = searchParams.get('endTime');
  if (endTimeParam) {
    try {
      const date = new Date(endTimeParam);
      if (!isNaN(date.getTime())) {
        filters.endTime = date;
      }
    } catch {
      // Ignore invalid dates
    }
  }

  return filters;
}

function areFiltersEqual(a: AuditLogsFilters, b: AuditLogsFilters): boolean {
  return (
    (a.action?.join(',') ?? '') === (b.action?.join(',') ?? '') &&
    (a.actorEmail ?? '') === (b.actorEmail ?? '') &&
    (a.fuzzySearch ?? '') === (b.fuzzySearch ?? '') &&
    (a.startTime?.getTime() ?? null) === (b.startTime?.getTime() ?? null) &&
    (a.endTime?.getTime() ?? null) === (b.endTime?.getTime() ?? null)
  );
}

export function useAuditLogsFilters({ onFiltersChange }: UseAuditLogsFiltersProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [filters, setFilters] = useState<AuditLogsFilters>({});
  const [debouncedFilters, setDebouncedFilters] = useState<AuditLogsFilters>({});
  const filtersRef = useRef<AuditLogsFilters>({});
  const debouncedFiltersRef = useRef<AuditLogsFilters>({});
  const pendingFiltersRef = useRef<AuditLogsFilters | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isInitializedRef = useRef(false);

  const cancelPendingDebounce = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingFiltersRef.current = null;
  }, []);

  // Update URL when filters change (but not during initialization)
  const updateURL = useCallback(
    (newFilters: AuditLogsFilters) => {
      if (!isInitializedRef.current) return;

      const params = serializeFiltersToParams(newFilters);
      const currentUrl = new URL(window.location.href);

      // Clear existing filter params
      currentUrl.searchParams.delete('action');
      currentUrl.searchParams.delete('actorEmail');
      currentUrl.searchParams.delete('fuzzySearch');
      currentUrl.searchParams.delete('startTime');
      currentUrl.searchParams.delete('endTime');

      // Add new filter params
      params.forEach((value, key) => {
        currentUrl.searchParams.set(key, value);
      });

      // Use replace to avoid pushing to history
      router.replace(currentUrl.pathname + currentUrl.search, { scroll: false });
    },
    [router]
  );

  // Initialize and sync filters from URL parameters. Skip while a local text edit is pending so
  // external searchParams updates do not clobber in-progress typing.
  useEffect(() => {
    if (pendingFiltersRef.current !== null || timerRef.current !== null) return;

    const nextFilters = deserializeFiltersFromParams(searchParams);
    isInitializedRef.current = true;

    if (!areFiltersEqual(filtersRef.current, nextFilters)) {
      filtersRef.current = nextFilters;
      setFilters(nextFilters);
    }
    if (!areFiltersEqual(debouncedFiltersRef.current, nextFilters)) {
      debouncedFiltersRef.current = nextFilters;
      setDebouncedFilters(nextFilters);
    }
  }, [searchParams]);

  // Cancel any pending debounce timer on unmount.
  useEffect(() => cancelPendingDebounce, [cancelPendingDebounce]);

  const commitFilters = useCallback(
    (newFilters: AuditLogsFilters) => {
      cancelPendingDebounce();

      const debouncedChanged = !areFiltersEqual(debouncedFiltersRef.current, newFilters);
      if (!debouncedChanged) return;

      debouncedFiltersRef.current = newFilters;
      setDebouncedFilters(newFilters);
      updateURL(newFilters);
      onFiltersChange();
    },
    [cancelPendingDebounce, onFiltersChange, updateURL]
  );

  const setFilter = useCallback(
    <K extends keyof AuditLogsFilters>(key: K, value: AuditLogsFilters[K]) => {
      const prevFilters = filtersRef.current;
      const newFilters = { ...prevFilters, [key]: value };

      // Check if filters actually changed to avoid unnecessary resets
      if (areFiltersEqual(prevFilters, newFilters)) return;

      filtersRef.current = newFilters;
      setFilters(newFilters);

      if (DEBOUNCED_FILTER_KEYS.has(key)) {
        // Reverting to the last committed filters cancels the pending update with no side effects.
        if (areFiltersEqual(debouncedFiltersRef.current, newFilters)) {
          cancelPendingDebounce();
          return;
        }

        pendingFiltersRef.current = newFilters;
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
        }
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          pendingFiltersRef.current = null;
          commitFilters(newFilters);
        }, DEBOUNCE_DELAY_MS);
        return;
      }

      commitFilters(newFilters);
    },
    [cancelPendingDebounce, commitFilters]
  );

  const clearFilters = useCallback(() => {
    const emptyFilters: AuditLogsFilters = {};
    cancelPendingDebounce();
    filtersRef.current = emptyFilters;
    debouncedFiltersRef.current = emptyFilters;
    setFilters(emptyFilters);
    setDebouncedFilters(emptyFilters);
    updateURL(emptyFilters);
    onFiltersChange();
  }, [cancelPendingDebounce, onFiltersChange, updateURL]);

  // Helper to update specific fields without triggering reset logic inside setFilter if we know we are just setting initial state or clearing
  const setFiltersState = useCallback(
    (newFilters: AuditLogsFilters) => {
      cancelPendingDebounce();
      filtersRef.current = newFilters;
      debouncedFiltersRef.current = newFilters;
      setFilters(newFilters);
      setDebouncedFilters(newFilters);
      updateURL(newFilters);
    },
    [cancelPendingDebounce, updateURL]
  );

  return {
    filters,
    debouncedFilters,
    setFilter,
    setFiltersState,
    clearFilters,
  };
}
