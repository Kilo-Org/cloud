'use client';

import { useCallback, useReducer } from 'react';
import type { BaselineEntry } from '@/app/admin/alerting/types';

export type BaselinesByModel<T> = Record<string, BaselineEntry<T>>;

export type BaselineAction<T> =
  | { type: 'setLoading'; modelId: string }
  | { type: 'setBaseline'; modelId: string; baseline: T | null }
  | { type: 'setError'; modelId: string; message: string };

export function baselineStateReducer<T>(
  state: BaselinesByModel<T>,
  action: BaselineAction<T>
): BaselinesByModel<T> {
  switch (action.type) {
    case 'setLoading':
      return {
        ...state,
        [action.modelId]: { status: 'loading' },
      };
    case 'setBaseline':
      return {
        ...state,
        [action.modelId]: { status: 'ready', baseline: action.baseline },
      };
    case 'setError':
      return {
        ...state,
        [action.modelId]: { status: 'error', message: action.message },
      };
  }
}

export function useBaselineState<T>() {
  const [baselines, dispatch] = useReducer(baselineStateReducer<T>, {});

  const setLoading = useCallback(
    (modelId: string) => dispatch({ type: 'setLoading', modelId }),
    []
  );
  const setBaseline = useCallback(
    (modelId: string, baseline: T | null) => dispatch({ type: 'setBaseline', modelId, baseline }),
    []
  );
  const setError = useCallback(
    (modelId: string, message: string) => dispatch({ type: 'setError', modelId, message }),
    []
  );

  return {
    baselines,
    setLoading,
    setBaseline,
    setError,
  };
}
