jest.mock('./BackgroundChart', () => ({ BackgroundChart: 'BackgroundChart' }));

import { createElement } from 'react';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SummarySection } from './SummarySection';
import type { UsageSummary } from './types';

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
  it('labels market cost estimates as Est. Market Cost instead of Cost', () => {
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
  });

  it('subtracts bots from Active Users and switches to Active Bots when all actors are bots', () => {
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

  it('shows an error notice instead of em-dash empty totals when totals fail to load', () => {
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
});
