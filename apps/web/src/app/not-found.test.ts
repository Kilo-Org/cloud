import { jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import NotFound from './not-found';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/link', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children, ...props }: React.ComponentProps<'a'>) =>
      react.createElement('a', props, children),
  };
});

describe('root NotFound page', () => {
  it('renders a 404 message and a recovery link back to the app root', () => {
    const html = renderToStaticMarkup(createElement(NotFound));

    expect(html).toContain('404');
    expect(html).toContain('Page not found');
    expect(html).toMatch(/<a[^>]*href="\/"[^>]*>/);
  });
});
