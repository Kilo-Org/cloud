'use client';

import { useCallback, useRef, useState } from 'react';

export function safeReplaceUrl(nextUrl: string): void {
  try {
    window.history.replaceState(window.history.state, '', nextUrl);
  } catch {
    // Restricted environments can reject history updates; table state still updates.
  }
}

export function buildUrlWithParams(
  basePath: string,
  params: Record<string, string>,
  options: { deleteEmpty?: boolean } = {}
): string {
  const { deleteEmpty = true } = options;
  const searchParams = new URLSearchParams(window.location.search);

  for (const [key, value] of Object.entries(params)) {
    if (deleteEmpty && !value) {
      searchParams.delete(key);
    } else {
      searchParams.set(key, value);
    }
  }

  const queryString = searchParams.toString();
  return `${basePath}${queryString ? `?${queryString}` : ''}${window.location.hash}`;
}

export function useUrlTableState<T>(parsedState: T, externalKey: string) {
  const [tableStateOverride, setTableStateOverride] = useState<{
    externalKey: string;
    state: T;
  } | null>(null);

  let activeTableStateOverride = tableStateOverride;
  if (tableStateOverride && tableStateOverride.externalKey !== externalKey) {
    // External URL navigation supersedes local interaction state.
    activeTableStateOverride = null;
    setTableStateOverride(null);
  }

  const tableState = activeTableStateOverride?.state ?? parsedState;
  const tableStateRef = useRef(tableState);
  tableStateRef.current = tableState;

  const commitState = useCallback(
    (nextState: T, nextUrl: string) => {
      tableStateRef.current = nextState;
      safeReplaceUrl(nextUrl);
      setTableStateOverride({ externalKey, state: nextState });
    },
    [externalKey]
  );

  return { tableState, tableStateRef, commitState };
}
