import { parseHTML } from 'linkedom';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownProse } from './MarkdownProse';

type CapturedMarkdownProps = {
  remarkPlugins?: unknown;
};

jest.mock('react-markdown', () => {
  const requireFromHere = process.getBuiltinModule('module').createRequire(__filename);
  const actual = requireFromHere('react-markdown');
  const React = requireFromHere('react');
  const ActualReactMarkdown = actual.default ?? actual;
  const calls: CapturedMarkdownProps[] = [];
  function ReactMarkdownMock(props: Record<string, unknown>) {
    calls.push(props);
    return React.createElement(ActualReactMarkdown, props);
  }
  return {
    __esModule: true,
    default: ReactMarkdownMock,
    __calls: calls,
  };
});
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);

Object.assign(globalThis, { React });

const mockedReactMarkdown = jest.requireMock<{ __calls: CapturedMarkdownProps[] }>(
  'react-markdown'
);

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed: Record<string, unknown> = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.entries(installed).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
    return [name, descriptor] as const;
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function render(markdown: string) {
  return renderToStaticMarkup(React.createElement(MarkdownProse, { markdown }));
}

describe('MarkdownProse', () => {
  it('skips reparsing unchanged markdown and hoists remark plugins', () => {
    mockedReactMarkdown.__calls.length = 0;
    const { container, cleanup } = installDom();
    let root: Root | undefined;
    try {
      act(() => {
        root = createRoot(container);
        root.render(createElement(MarkdownProse, { markdown: 'hello', className: 'first' }));
      });
      expect(mockedReactMarkdown.__calls).toHaveLength(1);
      expect(container.textContent).toContain('hello');
      expect(container.querySelector('div')?.className).toContain('first');
      const firstRemarkPlugins = mockedReactMarkdown.__calls[0].remarkPlugins;
      expect(firstRemarkPlugins).toBeDefined();

      act(() => {
        root?.render(createElement(MarkdownProse, { markdown: 'hello', className: 'first' }));
      });
      expect(mockedReactMarkdown.__calls).toHaveLength(1);

      act(() => {
        root?.render(createElement(MarkdownProse, { markdown: 'hello', className: 'second' }));
      });
      expect(mockedReactMarkdown.__calls).toHaveLength(1);
      expect(container.querySelector('div')?.className).toContain('second');

      act(() => {
        root?.render(
          createElement(MarkdownProse, { markdown: 'updated **bold**', className: 'second' })
        );
      });
      expect(mockedReactMarkdown.__calls).toHaveLength(2);
      expect(mockedReactMarkdown.__calls[1].remarkPlugins).toBe(firstRemarkPlugins);
      expect(container.innerHTML).toContain('updated');
      expect(container.innerHTML).toContain('<strong>bold</strong>');
    } finally {
      if (root) act(() => root?.unmount());
      cleanup();
    }
  });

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
