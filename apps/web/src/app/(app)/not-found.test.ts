jest.mock('next/link', () => {
  throw new Error('app NotFound must render a native anchor instead of next/link');
});

import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import NotFound from './not-found';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe('authenticated app NotFound page', () => {
  it('renders a 404 message and a native recovery link back to the app root', () => {
    const html = renderToStaticMarkup(createElement(NotFound));

    expect(html).toContain('404');
    expect(html).toContain('Page not found');
    expect(html).toMatch(/<a[^>]*href="\/"[^>]*>Back to dashboard<\/a>/);
  });
});
