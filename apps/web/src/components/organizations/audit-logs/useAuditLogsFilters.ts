import { useState, useCallback, useEffect, useRef } from 'react';
import { useSearchParams } from 'next/navigation';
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

const FILTER_PARAM_KEYS = ['action', 'actorEmail', 'fuzzySearch', 'startTime', 'endTime'] as const;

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
  const searchParams = useSearchParams();
  const [filters, setFilters] = useState<AuditLogsFilters>(() =>
    deserializeFiltersFromParams(searchParams)
  );
  const [debouncedFilters, setDebouncedFilters] = useState<AuditLogsFilters>(filters);
  const filtersRef = useRef<AuditLogsFilters>(filters);
  const debouncedFiltersRef = useRef<AuditLogsFilters>(filters);

  // Update the URL in place for client-only filter changes so the App Router does not perform a
  // server navigation.
  const updateURL = useCallback((newFilters: AuditLogsFilters) => {
    const params = serializeFiltersToParams(newFilters);
    const currentUrl = new URL(window.location.href);

    // Clear existing filter params
    for (const key of FILTER_PARAM_KEYS) {
      currentUrl.searchParams.delete(key);
    }

    // Add new filter params
    params.forEach((value, key) => {
      currentUrl.searchParams.set(key, value);
    });

    try {
      window.history.replaceState(
        window.history.state,
        '',
        currentUrl.pathname + currentUrl.search
      );
    } catch {
      // Restricted environments can reject history updates; filter state still updates.
    }
  }, []);

  // Sync filters from external URL parameter changes.
  useEffect(() => {
    const nextFilters = deserializeFiltersFromParams(searchParams);

    if (!areFiltersEqual(filtersRef.current, nextFilters)) {
      filtersRef.current = nextFilters;
      debouncedFiltersRef.current = nextFilters;
      setFilters(nextFilters);
      setDebouncedFilters(nextFilters);
    }
  }, [searchParams]);

  const commitFilters = useCallback(
    (newFilters: AuditLogsFilters) => {
      const changed = !areFiltersEqual(filtersRef.current, newFilters);
      if (!changed) return;

      filtersRef.current = newFilters;
      debouncedFiltersRef.current = newFilters;
      setFilters(newFilters);
      setDebouncedFilters(newFilters);
      updateURL(newFilters);
      onFiltersChange();
    },
    [onFiltersChange, updateURL]
  );

  const setFilter = useCallback(
    <K extends keyof AuditLogsFilters>(key: K, value: AuditLogsFilters[K]) => {
      const prevFilters = filtersRef.current;
      const newFilters = { ...prevFilters, [key]: value };

      // Check if filters actually changed to avoid unnecessary resets
      if (areFiltersEqual(prevFilters, newFilters)) return;

      commitFilters(newFilters);
    },
    [commitFilters]
  );

  const clearFilters = useCallback(() => {
    const emptyFilters: AuditLogsFilters = {};
    filtersRef.current = emptyFilters;
    debouncedFiltersRef.current = emptyFilters;
    setFilters(emptyFilters);
    setDebouncedFilters(emptyFilters);
    updateURL(emptyFilters);
    onFiltersChange();
  }, [onFiltersChange, updateURL]);

  // Helper to update specific fields without triggering reset logic inside setFilter if we know we are just setting initial state or clearing
  const setFiltersState = useCallback(
    (newFilters: AuditLogsFilters) => {
      filtersRef.current = newFilters;
      debouncedFiltersRef.current = newFilters;
      setFilters(newFilters);
      setDebouncedFilters(newFilters);
      updateURL(newFilters);
    },
    [updateURL]
  );

  return {
    filters,
    debouncedFilters,
    setFilter,
    setFiltersState,
    clearFilters,
  };
}
