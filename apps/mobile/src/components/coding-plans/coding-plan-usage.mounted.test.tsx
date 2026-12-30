/* eslint-disable max-lines -- compact/full quota states and the connected read share one mounted harness. */
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  type CodingPlanUsage as CodingPlanUsageData,
  formatCodingPlanQuotaReset,
} from '@/lib/billing/coding-plans';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { CodingPlanUsage, CodingPlanUsageView } from './coding-plan-usage';

const state = vi.hoisted(() => ({
  inputs: [] as unknown[],
  usage: undefined as CodingPlanUsageData | undefined,
  error: undefined as Error | undefined,
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: ReactNode }) => createElement('Card', null, children),
}));
vi.mock('@/components/ui/section', () => ({
  Section: ({ label, children }: { label?: string; children?: ReactNode }) =>
    createElement('Section', { label }, label, children),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: {
      getUsage: {
        queryOptions: (input: unknown) => {
          state.inputs.push(input);
          return {
            queryKey: ['codingPlans', 'getUsage', input],
            queryFn: () =>
              state.error === undefined
                ? Promise.resolve(state.usage)
                : Promise.reject(state.error),
          };
        },
      },
    },
  }),
}));

function usage(windows: CodingPlanUsageData['subscription']['windows']): CodingPlanUsageData {
  return {
    schemaVersion: 1,
    fetchedAt: '2026-01-15T12:00:00.000Z',
    subscription: {
      id: 'sub-active',
      planId: 'minimax-token-plan-plus',
      planName: 'Token Plan Plus',
      providerId: 'minimax',
      providerName: 'MiniMax',
      windows,
    },
  };
}

const NORMAL_USAGE = usage([
  {
    id: 'five_hour',
    remainingPercent: 68,
    resetsAt: '2026-01-15T18:00:00.000Z',
    period: { unit: 'hour', value: 5 },
  },
]);

const LOW_USAGE = usage([
  {
    id: 'five_hour',
    remainingPercent: 5,
    resetsAt: '2026-01-15T18:00:00.000Z',
    period: { unit: 'hour', value: 5 },
  },
]);

function progressBars(renderer: ReactTestRenderer) {
  return renderer.root.findAll(
    node => String(node.type) === 'View' && node.props.accessibilityRole === 'progressbar'
  );
}

function classes(renderer: ReactTestRenderer): string {
  return renderer.root
    .findAll(node => typeof node.type === 'string')
    .map(node => String(node.props.className ?? ''))
    .join(' ');
}

function textContents(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAll(node => String(node.type) === 'Text')
    .map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
}

afterEach(() => {
  state.inputs.length = 0;
  state.usage = undefined;
  state.error = undefined;
});

describe('CodingPlanUsageView', () => {
  it('renders full quota windows with depletion bars and low-quota treatment', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(CodingPlanUsageView, {
        state: { kind: 'ready', usage: NORMAL_USAGE },
        variant: 'full',
      })
    );

    const bars = progressBars(renderer);
    expect(bars).toHaveLength(1);
    expect(bars[0]?.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 32 });
    const high = await renderWithProviders(
      createElement(CodingPlanUsageView, {
        state: { kind: 'ready', usage: LOW_USAGE },
        variant: 'full',
      })
    );
    const lowBar = progressBars(high.renderer)[0];
    expect(lowBar?.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 95 });
    expect(classes(high.renderer)).toContain('bg-destructive');
    expect(classes(renderer)).not.toContain('bg-destructive');
    expect(classes(renderer)).toContain('bg-ring-track');
    expect(textContents(high.renderer)).toContain(`95% ${i18n.t('agentChat.contextUsage.used')}`);

    const rendered = textContents(renderer);
    expect(rendered).toContain('68%');
    expect(rendered).toContain(`32% ${i18n.t('agentChat.contextUsage.used')}`);
    expect(rendered).toContain(i18n.t('codingPlans.quotaPeriodHour', { value: 5 }));
    expect(rendered).toContain(
      i18n.t('codingPlans.quotaResetsAt', {
        date: formatCodingPlanQuotaReset('2026-01-15T18:00:00.000Z', i18n.language),
      })
    );
    unmount();
    high.unmount();
  });

  it('renders the compact quota summary and its loading and error states', async () => {
    const ready = await renderWithProviders(
      createElement(CodingPlanUsageView, {
        state: { kind: 'ready', usage: LOW_USAGE },
        variant: 'compact',
      })
    );
    expect(progressBars(ready.renderer)[0]?.props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 95,
    });
    expect(classes(ready.renderer)).toContain('bg-destructive');

    const loading = await renderWithProviders(
      createElement(CodingPlanUsageView, { state: { kind: 'loading' }, variant: 'compact' })
    );
    expect(loading.renderer.root.findAllByType('Skeleton')).toHaveLength(3);

    const error = await renderWithProviders(
      createElement(CodingPlanUsageView, { state: { kind: 'error' }, variant: 'compact' })
    );
    expect(textContents(error.renderer)).toContain(i18n.t('codingPlans.quotaUnavailableCompact'));
    ready.unmount();
    loading.unmount();
    error.unmount();
  });

  it('renders the full error retry, loading, and empty states', async () => {
    const onRetry = vi.fn<() => void>();
    const error = await renderWithProviders(
      createElement(CodingPlanUsageView, {
        state: { kind: 'error' },
        variant: 'full',
        onRetry,
        isRetrying: true,
      })
    );
    const retry = error.renderer.root.findByType('Button');
    expect(retry.props.loading).toBe(true);
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    const loading = await renderWithProviders(
      createElement(CodingPlanUsageView, { state: { kind: 'loading' }, variant: 'full' })
    );
    expect(loading.renderer.root.findAllByType('Skeleton')).toHaveLength(3);
    expect(progressBars(loading.renderer)).toHaveLength(1);

    const empty = await renderWithProviders(
      createElement(CodingPlanUsageView, { state: { kind: 'empty' }, variant: 'full' })
    );
    expect(textContents(empty.renderer)).toContain(i18n.t('codingPlans.quotaEmpty'));
    error.unmount();
    loading.unmount();
    empty.unmount();
  });
});

describe('CodingPlanUsage', () => {
  it('queries getUsage for its subscription and renders the settled windows', async () => {
    state.usage = NORMAL_USAGE;
    const { renderer, unmount } = await renderWithProviders(
      createElement(CodingPlanUsage, { subscriptionId: 'sub-active', variant: 'full' })
    );
    await waitFor(() =>
      progressBars(renderer).some(node => node.props.accessibilityValue !== undefined)
    );

    expect(state.inputs).toContainEqual({ subscriptionId: 'sub-active' });
    expect(progressBars(renderer)[0]?.props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 32,
    });
    unmount();
  });

  it('offers Retry only for retryable quota failures', async () => {
    state.error = Object.assign(new Error('FORBIDDEN'), {
      name: 'TRPCClientError',
      data: { code: 'FORBIDDEN', message: 'no' },
    });
    const terminal = await renderWithProviders(
      createElement(CodingPlanUsage, { subscriptionId: 'sub-active', variant: 'full' })
    );
    await waitFor(() => terminal.renderer.root.findAllByType('AccessibleStatus').length > 0);
    expect(terminal.renderer.root.findAllByType('Button')).toEqual([]);
    terminal.unmount();

    state.error = new Error('network');
    const retryable = await renderWithProviders(
      createElement(CodingPlanUsage, { subscriptionId: 'sub-active', variant: 'full' })
    );
    await waitFor(() => retryable.renderer.root.findAllByType('Button').length > 0);
    expect(retryable.renderer.root.findByType('Button').props.accessibilityLabel).toBe(
      i18n.t('common.retry')
    );
    retryable.unmount();
  });
});
