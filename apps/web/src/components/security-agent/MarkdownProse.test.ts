import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownProse } from './MarkdownProse';

jest.mock('react-markdown', () =>
  process.getBuiltinModule('module').createRequire(__filename)('react-markdown')
);
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);

Object.assign(globalThis, { React });

function render(markdown: string) {
  return renderToStaticMarkup(React.createElement(MarkdownProse, { markdown }));
}

describe('MarkdownProse', () => {
  it('renders markdown images as plain alt text instead of img elements', () => {
    const html = render('![secret token](https://evil.example/leak.png)');
    expect(html).not.toContain('<img');
    expect(html).toContain('secret token');
  });

  it('renders images without alt text as a text label', () => {
    const html = render('![](https://evil.example/leak.png)');
    expect(html).not.toContain('<img');
    expect(html).toContain('Image');
  });

  it('renders linked images as a single safe link wrapping the label', () => {
    const html = render('[![diagram](https://evil.example/img.png)](https://example.com/docs)');
    expect(html).not.toContain('<img');
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('diagram');
  });

  it('does not render raw HTML img tags', () => {
    const html = render('<img src="https://evil.example/leak.png" alt="leak" />');
    expect(html).not.toContain('<img');
  });

  it('renders safe http and https links with external attributes', () => {
    const html = render('[http](http://example.com) [https](https://example.com/path)');
    expect(html).toContain('href="http://example.com"');
    expect(html).toContain('href="https://example.com/path"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,<script>alert(1)</script>'],
    ['file:', 'file:///etc/passwd'],
    ['mailto:', 'mailto:security@example.com'],
    ['relative', '/dashboard/settings'],
    ['protocol-relative', '//evil.example/path'],
  ])('renders %s links as plain text without anchors', (_label, url) => {
    const html = render(`[click here](${url})`);
    expect(html).not.toContain('<a');
    expect(html).not.toContain('href=');
    expect(html).toContain('click here');
  });
});
