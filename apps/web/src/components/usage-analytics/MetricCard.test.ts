// The card's reserved subtext row: the line the summary grid keeps for a
// card's subtext so the row below it does not move when the data arrives.
// `BackgroundChart` is mocked because it pulls in recharts, which this suite
// does not transform; the card renders no chart in these cases.

jest.mock('./BackgroundChart', () => ({ BackgroundChart: 'BackgroundChart' }));

import { createElement } from 'react';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MetricCard } from './MetricCard';

// The web Jest transform compiles JSX with the classic runtime, so an app
// component written for Next.js's automatic runtime resolves `React` as a free
// variable at render time. Provide it for this render-only test.
(globalThis as { React?: typeof React }).React = React;

/** The reserved subtext row's class list, as `MetricCard` renders it. */
const RESERVED_ROW = 'text-muted-foreground mt-1 min-h-4 text-xs tabular-nums';

describe('MetricCard reserved subtext row', () => {
  it('keeps the row after loading finishes without a subtext', () => {
    const loading = renderToStaticMarkup(
      createElement(MetricCard, { title: 'Cost', value: '$1.00', loading: true })
    );
    const loaded = renderToStaticMarkup(
      createElement(MetricCard, { title: 'Cost', value: '$1.00' })
    );

    expect(loading).toContain(RESERVED_ROW);
    // Only a subset of the cards passes a subtext, so the row has to stay
    // after the data lands even when this card has none: dropping it there is
    // the 20px shrink that moved the summary row and everything below it.
    expect(loaded).toContain(RESERVED_ROW);
  });

  it('renders the subtext in the reserved row', () => {
    const html = renderToStaticMarkup(
      createElement(MetricCard, { title: 'Tokens', value: '1,000', subtext: 'of 2,000' })
    );

    expect(html).toContain(RESERVED_ROW);
    expect(html).toContain('of 2,000');
  });
});

describe('MetricCard KPI typography and states', () => {
  it('renders the value in monospace tabular numerals with a matching skeleton', () => {
    const loaded = renderToStaticMarkup(
      createElement(MetricCard, { title: 'Cost', value: '$1.00' })
    );
    const loading = renderToStaticMarkup(
      createElement(MetricCard, { title: 'Cost', value: '$1.00', loading: true })
    );

    expect(loaded).toContain('font-mono');
    expect(loaded).toContain('tabular-nums');
    expect(loaded).toContain('text-xl');
    expect(loaded).toContain('$1.00');
    expect(loading).toContain('h-7 w-20');
    expect(loading).not.toContain('$1.00');
  });

  it('keeps non-interactive KPI cards as plain containers', () => {
    const html = renderToStaticMarkup(createElement(MetricCard, { title: 'Cost', value: '$1.00' }));

    expect(html).not.toContain('role="button"');
    expect(html).not.toContain('tabindex="0"');
    expect(html).not.toContain('aria-pressed');
  });

  it('exposes keyboard button semantics and focus-visible ring when clickable', () => {
    const html = renderToStaticMarkup(
      createElement(MetricCard, {
        title: 'Cost',
        value: '$1.00',
        selected: true,
        onClick: () => {},
      })
    );

    expect(html).toContain('role="button"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('focus-visible:ring-ring');
    expect(html).toContain('bg-surface-selected');
    expect(html).toContain('hover:bg-surface-selected');
    expect(html).not.toContain('hover:bg-surface-hover');
    expect(html).toContain('text-foreground');
    expect(html).not.toContain('text-muted-foreground');
  });

  it('uses the hover surface only on unselected clickable cards', () => {
    const html = renderToStaticMarkup(
      createElement(MetricCard, {
        title: 'Cost',
        value: '$1.00',
        onClick: () => {},
      })
    );

    expect(html).toContain('hover:bg-surface-hover');
    expect(html).not.toContain('bg-surface-selected');
    expect(html).toContain('text-muted-foreground');
  });
});
