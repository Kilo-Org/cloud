import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UsageWarning } from './UsageWarning';

// Classic JSX runtime resolution for components compiled with Next.js automatic runtime.
(globalThis as { React?: typeof React }).React = React;

describe('UsageWarning', () => {
  it('renders a compact note explaining the Kilo Gateway scope boundary', () => {
    const html = renderToStaticMarkup(createElement(UsageWarning));

    expect(html).toContain('role="note"');
    expect(html).toContain('Kilo Gateway activity only');
    expect(html).toContain('third-party API providers');
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('mb-4');
  });
});
