import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UsageDataErrorState } from './UsageDataErrorState';

(globalThis as { React?: typeof React }).React = React;

describe('UsageDataErrorState', () => {
  it('renders Try again only when a retry handler is provided', () => {
    const retryable = renderToStaticMarkup(
      React.createElement(UsageDataErrorState, { onRetry: () => {} })
    );
    expect(retryable).toContain('Try again');
    expect(retryable).toContain('try loading it again');

    const nonRetryable = renderToStaticMarkup(React.createElement(UsageDataErrorState));
    expect(nonRetryable).toContain('Usage data is unavailable');
    expect(nonRetryable).not.toContain('Try again');
    expect(nonRetryable).not.toContain('try loading it again');
  });
});
