import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

type LinkedomModule = {
  parseHTML: (
    html: string,
    options: { location: URL }
  ) => {
    window: Window &
      typeof globalThis & {
        HTMLElement: typeof HTMLElement;
        Element: typeof Element;
        Node: typeof Node;
      };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = process.getBuiltinModule('module').createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('ToolOutput test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

async function advanceTimers(ms: number) {
  const { act } = await import('react');
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
}

async function withMountedRoot(
  render: (
    rerender: (element: React.ReactElement) => Promise<void>,
    container: HTMLElement
  ) => Promise<void>
) {
  const dom = installDom();
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const root = createRoot(dom.container);
  const rerender = async (element: React.ReactElement) => {
    await act(async () => {
      root.render(element);
    });
  };
  try {
    await render(rerender, dom.container);
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
}

jest.mock('react-markdown', () => {
  const actual = process.getBuiltinModule('module').createRequire(__filename)('react-markdown');
  const Markdown = (props: Record<string, unknown>) => {
    const globals = globalThis as { __toolMarkdownRenderCount?: number };
    globals.__toolMarkdownRenderCount = (globals.__toolMarkdownRenderCount ?? 0) + 1;
    return actual.default(props);
  };
  return { ...actual, __esModule: true, default: Markdown };
});
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);
import { ToolCodeBlock, ToolMarkdown } from './ToolOutput';

Object.assign(globalThis, { React });

function markdown(content: string): string {
  return renderToStaticMarkup(React.createElement(ToolMarkdown, { content }));
}

describe('ToolCodeBlock', () => {
  it('escapes code, preserves all lines, and provides a separately labelled copy control', () => {
    const content = 'printf "<script>"\n' + 'line\n'.repeat(200) + 'last line';
    const html = renderToStaticMarkup(
      React.createElement(ToolCodeBlock, { content, label: 'Command' })
    );

    expect(html).toContain('aria-label="Copy command"');
    expect(html).toContain('aria-label="Command"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('last line</code>');
    expect(html).not.toContain('<script>');
    expect(html).not.toMatch(/<pre\b[^>]*>[\s\S]*<button\b/);
    expect(html).not.toContain('aria-busy=');
  });

  it('keeps compact output accessible and copyable without a visible heading', () => {
    const content = 'first line\n  indented\nlast line';
    const html = renderToStaticMarkup(
      React.createElement(ToolCodeBlock, {
        content,
        label: 'Output',
        compact: true,
        isStreaming: true,
      })
    );

    expect(html).not.toContain('>Output<');
    expect(html).toContain('aria-label="Output"');
    expect(html).toContain('aria-label="Copy output"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain(`<code>${content}</code>`);
    expect(html).not.toMatch(/<pre\b[^>]*>(?:(?!<\/pre>)[\s\S])*<button\b/);
  });

  it('marks a section busy only when explicitly requested', () => {
    const html = renderToStaticMarkup(
      React.createElement(ToolCodeBlock, {
        content: 'new output',
        label: 'Output',
        isStreaming: true,
      })
    );

    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-label="Copy output"');
  });

  it('overrides the height window without dropping content or copy access', () => {
    const content = 'line\n'.repeat(120) + 'tail';
    const html = renderToStaticMarkup(
      React.createElement(ToolCodeBlock, {
        content,
        label: 'Output',
        compact: true,
        isStreaming: true,
        maxHeightClassName: 'max-h-24',
      })
    );

    expect(html).toContain('max-h-24');
    expect(html).not.toContain('max-h-80');
    expect(html).toContain('aria-label="Copy output"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('tail</code>');
  });
});

describe('ToolMarkdown', () => {
  it('renders GFM tables and strikethrough with copyable fenced code', () => {
    const html = markdown(
      '| Result |\n| --- |\n| ~~old~~ new |\n\n```sh\nprintf "<tag>"\npwd\n```'
    );

    expect(html).toContain('<table>');
    expect(html).toContain('<del>old</del>');
    expect(html).toContain('aria-label="Copy code"');
    expect(html).toContain('<code>printf &quot;&lt;tag&gt;&quot;\npwd</code>');
    expect(html).not.toMatch(/<pre\b[^>]*>\s*<div\b/);
  });

  it('keeps ordinary output line breaks and inline code without a block copy control', () => {
    const html = markdown('first line\nsecond line with `value`');

    expect(html).toContain('<p>first line\nsecond line with <code>value</code></p>');
    expect(html).toContain('prose-p:whitespace-pre-wrap');
    expect(html).not.toContain('Copy code');
  });

  it.each(['https://example.com/docs?q=1', 'http://example.com/docs'])(
    'allows safe HTTP links: %s',
    url => {
      const html = markdown(`[Read docs](${url})`);

      expect(html).toContain(`href="${url}"`);
      expect(html).toContain('target="_blank"');
      expect(html).toContain('rel="noopener noreferrer"');
    }
  );

  it.each([
    'javascript:alert%281%29',
    'data:text/html,unsafe',
    'file:///workspace/private.txt',
    '/workspace/private.txt',
    '../private.txt',
    '//example.com/private.txt',
    'vscode://file/workspace/private.txt',
    'mailto:test@example.com',
  ])('retains text rather than creating an unsafe or local link: %s', url => {
    const html = markdown(`[Keep this text](${url})`);

    expect(html).toContain('Keep this text');
    expect(html).not.toContain('href=');
  });

  it('escapes raw HTML instead of executing or embedding it', () => {
    const html = markdown('<script>alert(1)</script>\n<img src="x" onerror="alert(2)">');

    expect(html).not.toMatch(/<(script|img)\b/);
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('alert(1)');
  });

  it('renders image references as safe links or plain alt text without loading images', () => {
    const html = markdown(
      '![Diagram](https://example.com/diagram.png)\n![Local image](file:///workspace/image.png)'
    );

    expect(html).toContain('href="https://example.com/diagram.png"');
    expect(html).toContain('Diagram');
    expect(html).toContain('Local image');
    expect(html).not.toContain('href="file:');
    expect(html).not.toContain('<img');
  });

  it('renders a styled image inside a link as a single anchor', () => {
    const html = markdown(
      '[![Diagram](https://example.com/diagram.png)](https://example.com/docs)'
    );

    expect(html.match(/<a /g) ?? []).toHaveLength(1);
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('class="text-link');
    expect(html).toContain('>Diagram</a>');
    expect(html).not.toContain('<img');
  });

  it('defers markdown parsing while streaming and parses once on completion', () => {
    const globals = globalThis as { __toolMarkdownRenderCount?: number };
    globals.__toolMarkdownRenderCount = 0;
    const content = '**bold**\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n<script>alert(1)</script>';
    const streamingHtml = renderToStaticMarkup(
      React.createElement(ToolMarkdown, { content, streaming: true })
    );

    expect(globals.__toolMarkdownRenderCount).toBe(0);
    expect(streamingHtml).toContain('aria-busy="true"');
    expect(streamingHtml).toContain('**bold**');
    expect(streamingHtml).toContain('&lt;script&gt;');
    expect(streamingHtml).not.toContain('<strong>');
    expect(streamingHtml).not.toContain('<table>');
    expect(streamingHtml).not.toContain('<script>');

    const completeHtml = renderToStaticMarkup(React.createElement(ToolMarkdown, { content }));

    expect(globals.__toolMarkdownRenderCount).toBe(1);
    expect(completeHtml).not.toContain('aria-busy=');
    expect(completeHtml).toContain('<strong>bold</strong>');
    expect(completeHtml).toContain('<table>');
    expect(completeHtml).toContain('&lt;script&gt;');
    expect(completeHtml).not.toContain('<script>');
  });
});

type StreamingTarget = {
  name: string;
  element: (content: string, streaming: boolean) => React.ReactElement;
  regionText: (container: HTMLElement) => string | null;
};

const streamingTargets: StreamingTarget[] = [
  {
    name: 'ToolCodeBlock',
    element: (content, streaming) =>
      React.createElement(ToolCodeBlock, { content, label: 'Output', isStreaming: streaming }),
    regionText: container => container.querySelector('pre code')?.textContent ?? null,
  },
  {
    name: 'ToolMarkdown',
    element: (content, streaming) => React.createElement(ToolMarkdown, { content, streaming }),
    regionText: container => container.querySelector('[role="region"]')?.textContent ?? null,
  },
];

describe.each(streamingTargets)('$name streaming coalescing', target => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('bounds rendered DOM updates across rapid streaming chunks', async () => {
    await withMountedRoot(async (rerender, container) => {
      let content = 'initial';
      await rerender(target.element(content, true));
      const observed = new Set<string>([target.regionText(container) ?? '']);

      for (let index = 0; index < 50; index++) {
        content += `\nchunk ${index}`;
        await rerender(target.element(content, true));
        expect(target.regionText(container)).toBe('initial');
        observed.add(target.regionText(container) ?? '');
      }

      expect(observed.size).toBe(1);
      await advanceTimers(500);
      expect(target.regionText(container)).toBe(content);
    });
  });

  it('flushes on a bounded cadence during continuous streaming', async () => {
    await withMountedRoot(async (rerender, container) => {
      let content = 'line 0';
      await rerender(target.element(content, true));
      const updates = new Set<string>([target.regionText(container) ?? '']);

      for (let index = 1; index <= 40; index++) {
        content += `\nline ${index}`;
        await rerender(target.element(content, true));
        await advanceTimers(10);
        const text = target.regionText(container) ?? '';
        if (!updates.has(text)) updates.add(text);
      }
      await advanceTimers(100);

      expect(updates.size).toBeGreaterThan(1);
      expect(updates.size).toBeLessThanOrEqual(12);
      expect(target.regionText(container)).toBe(content);
    });
  });

  it('flushes final content synchronously when streaming completes', async () => {
    await withMountedRoot(async (rerender, container) => {
      await rerender(target.element('start', true));
      await rerender(target.element('partial', true));
      expect(target.regionText(container)).toBe('start');

      await rerender(target.element('final complete', false));
      expect(target.regionText(container)).toBe('final complete');

      await advanceTimers(500);
      expect(target.regionText(container)).toBe('final complete');
    });
  });

  it('cancels a pending flush when content returns to the rendered snapshot', async () => {
    await withMountedRoot(async (rerender, container) => {
      await rerender(target.element('rendered', true));
      await rerender(target.element('pending', true));
      await rerender(target.element('rendered', true));
      await advanceTimers(500);
      expect(target.regionText(container)).toBe('rendered');
    });
  });

  it('clears a pending timer on unmount', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const scheduledTimers: ReturnType<typeof setTimeout>[] = [];
    const setTimeoutSpy = jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, delay, ...args) => {
        const timer = originalSetTimeout(callback, delay, ...args);
        if (delay === 64) scheduledTimers.push(timer);
        return timer;
      });
    const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');

    try {
      await withMountedRoot(async rerender => {
        await rerender(target.element('first', true));
        await rerender(target.element('second', true));
      });

      expect(scheduledTimers).toHaveLength(1);
      expect(clearTimeoutSpy).toHaveBeenCalledWith(scheduledTimers[0]);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }

    await advanceTimers(500);
  });
});
