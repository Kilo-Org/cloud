import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

jest.mock('react-markdown', () =>
  process.getBuiltinModule('module').createRequire(__filename)('react-markdown')
);
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);

import { LegacyMessageBubble } from './LegacyMessageBubble';
import type { CloudMessage } from './legacy-session-types';
import { SessionDollarVisibilityProvider } from './session-dollar-visibility';

Object.assign(globalThis, { React });

function renderMarkdown(markdown: string): string {
  const message: CloudMessage = {
    ts: 1,
    type: 'assistant',
    say: 'text',
    text: markdown,
  };
  return renderToStaticMarkup(React.createElement(LegacyMessageBubble, { message }));
}

describe('LegacyMessageBubble markdown', () => {
  it('renders a markdown image as a link to its source instead of an img element', () => {
    const markup = renderMarkdown('![Build status](https://cdn.example.com/status.png)');

    expect(markup).not.toContain('<img');
    expect(markup).toContain('href="https://cdn.example.com/status.png"');
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain('rel="noopener noreferrer"');
    expect(markup).toContain('>Build status</a>');
  });

  it('renders an image inside a link as one link', () => {
    const markup = renderMarkdown(
      '[![Build status](https://cdn.example.com/status.png)](https://example.com/build)'
    );

    expect(markup.match(/<a /g) ?? []).toHaveLength(1);
    expect(markup).toContain('href="https://example.com/build"');
    expect(markup).toContain('Build status');
    expect(markup).not.toContain('<img');
  });

  it('labels an image without alt text', () => {
    const markup = renderMarkdown('![](https://cdn.example.com/status.png)');

    expect(markup).not.toContain('<img');
    expect(markup).toContain('>Image</a>');
  });

  it('renders only http(s) image sources as links', () => {
    const relative = renderMarkdown('![diagram](./assets/diagram.png)');
    expect(relative).not.toContain('<img');
    expect(relative).not.toContain('href=');
    expect(relative).toContain('diagram');

    const jsScheme = renderMarkdown('![payload](javascript:alert)');
    expect(jsScheme).not.toContain('<img');
    expect(jsScheme).not.toContain('javascript:');
    expect(jsScheme).toContain('payload');
  });

  it('still renders an ordinary safe link as an anchor and rejects unsafe links', () => {
    const safe = renderMarkdown('[Docs](https://example.com/docs)');
    expect(safe).toContain('href="https://example.com/docs"');
    expect(safe).toContain('>Docs</a>');

    const relative = renderMarkdown('[Docs](./docs)');
    expect(relative).not.toContain('href=');
    expect(relative).toContain('Docs');

    const jsScheme = renderMarkdown('[payload](javascript:alert)');
    expect(jsScheme).not.toContain('href=');
    expect(jsScheme).not.toContain('javascript:');
    expect(jsScheme).toContain('payload');
  });

  it('escapes raw HTML embedded in markdown', () => {
    const markup = renderMarkdown('<img src="x" onerror="alert(1)"><script>alert(1)</script>');

    expect(markup).not.toMatch(/<(img|script)\b/);
  });
});

describe('LegacyMessageBubble API request costs', () => {
  function renderApiRequest(hidden: boolean): string {
    const message: CloudMessage = {
      ts: 1,
      type: 'assistant',
      say: 'api_req_started',
      metadata: { cost: 0.0123 },
    };
    return renderToStaticMarkup(
      React.createElement(SessionDollarVisibilityProvider, {
        hideDollarValues: hidden,
        children: React.createElement(LegacyMessageBubble, { message }),
      })
    );
  }

  it('shows the recorded cost by default', () => {
    expect(renderApiRequest(false)).toContain('API Request · $0.0123');
  });

  it('omits the recorded cost when session dollar values are hidden', () => {
    const markup = renderApiRequest(true);
    expect(markup).toContain('API Request');
    expect(markup).not.toContain('$');
    expect(markup).not.toContain('0.0123');
  });
});
