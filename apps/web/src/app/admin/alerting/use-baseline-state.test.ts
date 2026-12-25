import { describe, expect, it } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BaselineEntry } from './types';
import {
  baselineStateReducer,
  type BaselinesByModel,
  type BaselineAction,
} from './use-baseline-state';
import { BaselineCell } from './BaselineCell';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type TestBaseline = { value: number };

function apply(state: BaselinesByModel<TestBaseline>, ...actions: BaselineAction<TestBaseline>[]) {
  return actions.reduce(
    (current, action) => baselineStateReducer<TestBaseline>(current, action),
    state
  );
}

describe('baselineStateReducer', () => {
  it('stores loading, ready, and error entries atomically per model', () => {
    const loading = apply({}, { type: 'setLoading', modelId: 'm1' });
    expect(loading).toEqual({ m1: { status: 'loading' } });

    const ready = apply(loading, { type: 'setBaseline', modelId: 'm1', baseline: { value: 3 } });
    expect(ready).toEqual({ m1: { status: 'ready', baseline: { value: 3 } } });

    const empty = apply(ready, { type: 'setBaseline', modelId: 'm1', baseline: null });
    expect(empty).toEqual({ m1: { status: 'ready', baseline: null } });
  });

  it('replaces a ready baseline when transitioning to error', () => {
    const state = apply(
      {},
      { type: 'setBaseline', modelId: 'm1', baseline: { value: 3 } },
      { type: 'setError', modelId: 'm1', message: 'boom' }
    );

    expect(state).toEqual({ m1: { status: 'error', message: 'boom' } });
    expect(state.m1).not.toHaveProperty('baseline');
  });

  it('replaces a ready null baseline when transitioning to error', () => {
    const state = apply(
      {},
      { type: 'setBaseline', modelId: 'm1', baseline: null },
      { type: 'setError', modelId: 'm1', message: 'boom' }
    );

    expect(state).toEqual({ m1: { status: 'error', message: 'boom' } });
    expect(state.m1).not.toHaveProperty('baseline');
  });

  it('replaces a ready baseline when transitioning to loading', () => {
    const state = apply(
      {},
      { type: 'setBaseline', modelId: 'm1', baseline: { value: 3 } },
      { type: 'setLoading', modelId: 'm1' }
    );

    expect(state).toEqual({ m1: { status: 'loading' } });
  });
});

function renderCell(entry: BaselineEntry<TestBaseline> | undefined): string {
  return renderToStaticMarkup(
    createElement(BaselineCell<TestBaseline>, {
      entry,
      renderBaseline: (baseline): ReactNode => `value:${baseline.value}`,
    })
  );
}

describe('BaselineCell', () => {
  it('renders status precedence consistently', () => {
    expect(renderCell(undefined)).toContain('Not loaded');
    expect(renderCell({ status: 'loading' })).toContain('Loading…');
    expect(renderCell({ status: 'error', message: 'boom' })).toContain('Failed to load');
    expect(renderCell({ status: 'ready', baseline: null })).toContain('No data');
    expect(renderCell({ status: 'ready', baseline: { value: 7 } })).toContain('value:7');
  });
});
