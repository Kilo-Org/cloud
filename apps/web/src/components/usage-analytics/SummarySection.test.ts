// `BackgroundChart` pulls in recharts, which this suite does not transform;
// the summary renders cards without sparklines, so a stub is sufficient.
jest.mock('./BackgroundChart', () => ({ BackgroundChart: 'BackgroundChart' }));

import { createElement } from 'react';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SummarySection } from './SummarySection';
import type { UsageSummary } from './types';

// Classic JSX runtime resolution, mirroring MetricCard.test.ts.
(globalThis as { React?: typeof React }).React = React;

const SUMMARY: UsageSummary = {
  costMicrodollars: 1_500_000,
  requestCount: 42,
  costPerRequest: 35_714,
  totalTokens: 1_200,
  inputTokens: 800,
  outputTokens: 400,
  distinctUsers: 7,
  distinctBots: 0,
} as UsageSummary;

describe('SummarySection', () => {
  it('renders the four personal KPI cards with values and token subtext', () => {
    const html = renderToStaticMarkup(
      createElement(SummarySection, {
        summary: SUMMARY,
        loading: false,
        costSource: 'cost',
      })
    );

    expect(html).toContain('Cost');
    expect(html).toContain('Requests');
    expect(html).toContain('Avg Cost / Req');
    expect(html).toContain('Tokens');
    expect(html).toContain('42');
    expect(html).toContain('800 in / 400 out');
    expect(html).not.toContain('Active Users');
  });

  it('renders market labels and a balanced five-card organization grid', () => {
    const html = renderToStaticMarkup(
      createElement(SummarySection, {
        summary: SUMMARY,
        loading: false,
        costSource: 'market',
        showActiveUsers: true,
      })
    );

    expect(html).toContain('Est. Market Cost');
    expect(html).toContain('Avg Market / Req');
    expect(html).toContain('Active Users');
    expect(html).toContain('[&amp;&gt;*:last-child]:col-span-2');
    expect(html).toContain('sm:[&amp;&gt;*:last-child]:col-span-1');
  });

  it('counts people as active users and names bots separately', () => {
    const render = (distinctUsers: number, distinctBots: number) =>
      renderToStaticMarkup(
        createElement(SummarySection, {
          summary: { ...SUMMARY, distinctUsers, distinctBots },
          loading: false,
          costSource: 'cost',
          showActiveUsers: true,
        })
      );

    const mixed = render(16, 2);
    expect(mixed).toContain('Active Users');
    expect(mixed).toContain('>14<');
    expect(mixed).toContain('+ 2 bots');

    const onlyBots = render(2, 2);
    expect(onlyBots).toContain('Active Bots');
    expect(onlyBots).toContain('>2<');
    expect(onlyBots).not.toContain('+ 2 bots');
  });

  it('renders loading skeletons in place of values', () => {
    const html = renderToStaticMarkup(
      createElement(SummarySection, {
        summary: undefined,
        loading: true,
        costSource: 'cost',
      })
    );

    expect(html).toContain('h-7 w-20');
    expect(html).not.toContain('42');
  });

  it('marks the metric Trends shows and leaves Active Users unselectable', () => {
    const html = renderToStaticMarkup(
      createElement(SummarySection, {
        summary: SUMMARY,
        loading: false,
        costSource: 'cost',
        showActiveUsers: true,
        selectedMetric: 'requests',
        onSelectMetric: () => {},
      })
    );

    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(3);
  });

  it('shows an error instead of empty totals when the totals failed to load', () => {
    const html = renderToStaticMarkup(
      createElement(SummarySection, {
        summary: undefined,
        loading: false,
        costSource: 'cost',
        isError: true,
        onRetry: () => {},
      })
    );

    expect(html).toContain('Usage totals could not be loaded.');
    expect(html).toContain('Try again');
    expect(html).not.toContain('—');
  });

  it('renders em dashes for empty data', () => {
    const html = renderToStaticMarkup(
      createElement(SummarySection, {
        summary: undefined,
        loading: false,
        costSource: 'cost',
      })
    );

    expect(html).toContain('—');
    expect(html).not.toContain('h-7 w-20');
  });
});
