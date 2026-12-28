import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PageLayout } from './PageLayout';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const title = createElement('h1', null, 'Credits');

describe('PageLayout', () => {
  it('stacks the subtitle and header actions on mobile and aligns them side by side on sm+', () => {
    const html = renderToStaticMarkup(
      createElement(PageLayout, {
        title,
        subtitle: 'Buy credits, view your balance, and manage auto top-up.',
        headerActions: createElement('a', { href: '/subscriptions' }, 'Manage subscriptions'),
        children: createElement('p', null, 'Page body'),
      })
    );

    expect(html).toContain(
      'flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4'
    );
    expect(html).toContain('min-w-0 flex-col gap-2');
    expect(html).toContain('shrink-0 self-start');
    expect(html).toContain('Buy credits, view your balance, and manage auto top-up.');
    expect(html).toContain('Manage subscriptions');
    expect(html).toContain('Page body');
  });

  it('omits the subtitle and actions row when neither is provided', () => {
    const html = renderToStaticMarkup(
      createElement(PageLayout, { title, children: createElement('p', null, 'Page body') })
    );

    expect(html).not.toContain('flex flex-col gap-3 sm:flex-row');
    expect(html).toContain('Page body');
  });
});
