import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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
jest.mock('@/components/shared/CopyMessageButton', () => {
  const ReactModule = process.getBuiltinModule('module').createRequire(__filename)('react');
  return {
    CopyMessageButton: ({
      getText,
      label,
      className,
    }: {
      getText: () => string;
      label: string;
      className?: string;
    }) =>
      ReactModule.createElement(
        'button',
        {
          type: 'button',
          'aria-label': label,
          className,
          onClick: () => {
            void navigator.clipboard.writeText(getText());
          },
        },
        'Copy'
      ),
  };
});
jest.mock('@/lib/stripAnsi', () => {
  const actual = jest.requireActual('@/lib/stripAnsi');
  return {
    ...actual,
    stripAnsi: jest.fn((value: string) => actual.stripAnsi(value)),
  };
});

import { stripAnsi } from '@/lib/stripAnsi';
import {
  clearNormalizeTerminalOutputCache,
  normalizeTerminalOutput,
} from './normalize-terminal-output';
import { ToolCodeBlock, ToolMarkdown } from './ToolOutput';

Object.assign(globalThis, { React });

function markdown(content: string): string {
  return renderToStaticMarkup(React.createElement(ToolMarkdown, { content }));
}

describe('normalizeTerminalOutput', () => {
  const stripAnsiMock = stripAnsi as jest.MockedFunction<typeof stripAnsi>;

  beforeEach(() => {
    clearNormalizeTerminalOutputCache();
    stripAnsiMock.mockClear();
  });

  afterAll(() => {
    clearNormalizeTerminalOutputCache();
  });

  it.each([
    ['plain\n  indented\ttext\n', 'plain\n  indented\ttext\n'],
    ['first\r\nsecond\r\n', 'first\nsecond\n'],
    ['10%\r50%\r100%', '100%'],
    ['10%\r50%\r', '50%'],
    ['10%\r50%\r\r', '50%'],
    ['\r\r', ''],
    ['first\r\n10%\r100%\r\ndone', 'first\n100%\ndone'],
    ['\u001b[31mfailed\u001b[0m\r\u001b[32mpassed\u001b[0m\n', 'passed\n'],
    ['\r\r\n', '\n'],
    ['a\r\r\nb', 'a\nb'],
    ['\u001b[31m\u001b[0m\r\u001b[32mpassed\u001b[0m', 'passed'],
    ['\u001b[31mred\u001b[0m\r\u001b[0m', 'red'],
    ['\u001b[31', '\u001b[31'],
    ['你好\r世界', '世界'],
  ])('normalizes %j without losing the final visible frame', (input, expected) => {
    expect(normalizeTerminalOutput(input)).toBe(expected);
  });

  it('avoids splitting lines while normalizing carriage-return frames', () => {
    clearNormalizeTerminalOutputCache();
    const splitSpy = jest.spyOn(String.prototype, 'split');
    let result = '';
    try {
      result = normalizeTerminalOutput(
        'first\r\n10%\r\u001b[32m100%\u001b[0m\r\nsecond\r\u001b[0m\rthird'
      );
    } finally {
      splitSpy.mockRestore();
    }
    expect(result).toBe('first\n100%\nthird');
    expect(splitSpy).not.toHaveBeenCalled();
  });

  it('does not rescan from each line start when locating the first carriage return', () => {
    clearNormalizeTerminalOutputCache();
    const plainLines = Array.from({ length: 2000 }, (_, index) => `build step ${index}`).join('\n');
    const input = `${plainLines}\nprogress\rfinal`;

    const indexOfSpy = jest.spyOn(String.prototype, 'indexOf');
    let result = '';
    let crSearches = 0;
    try {
      result = normalizeTerminalOutput(input);
      crSearches = indexOfSpy.mock.calls.filter(([search]) => search === '\r').length;
    } finally {
      indexOfSpy.mockRestore();
    }

    expect(result).toBe(`${plainLines}\nfinal`);
    expect(crSearches).toBeLessThanOrEqual(8);
  });

  it('reuses normalized prefixes for ANSI-only streaming output', () => {
    clearNormalizeTerminalOutputCache();
    stripAnsiMock.mockClear();
    const chunkCount = 200;
    let buffer = '';
    let expected = '';
    let finalLength = 0;

    for (let index = 0; index < chunkCount; index++) {
      const chunk = `\u001b[32mline ${index}\u001b[0m\n`;
      buffer += chunk;
      expected += `line ${index}\n`;
      finalLength += chunk.length;
      expect(normalizeTerminalOutput(buffer)).toBe(expected);
    }

    const processedChars = stripAnsiMock.mock.calls.reduce(
      (total, [value]) => total + value.length,
      0
    );
    expect(processedChars).toBeLessThanOrEqual(finalLength);
  });

  it('retains the cached prefix when an updated prefix exceeds the character budget', () => {
    clearNormalizeTerminalOutputCache();
    stripAnsiMock.mockClear();
    const prefix = `${'\u001b[0m'.repeat(100_000)}\r\n`;
    const oversizedTail = `${'\u001b[0m'.repeat(40_000)}\r\n`;

    expect(normalizeTerminalOutput(prefix)).toBe('\n');
    expect(normalizeTerminalOutput(prefix + oversizedTail)).toBe('\n\n');

    stripAnsiMock.mockClear();
    expect(normalizeTerminalOutput(prefix + oversizedTail + '\u001b[32mdone\u001b[0m\r\n')).toBe(
      '\n\ndone\n'
    );

    const lastCall = stripAnsiMock.mock.calls.at(-1);
    expect(lastCall).toBeDefined();
    expect(lastCall![0].length).toBeLessThan(prefix.length);
  });

  it('reuses normalized prefixes across streaming chunks with linear cumulative work', () => {
    clearNormalizeTerminalOutputCache();
    stripAnsiMock.mockClear();
    const chunkCount = 200;
    let buffer = '';
    let expected = '';
    let finalLength = 0;

    for (let index = 0; index < chunkCount; index++) {
      const chunk = `line ${index}\r\u001b[32mdone ${index}\u001b[0m\n`;
      buffer += chunk;
      expected += `done ${index}\n`;
      finalLength += chunk.length;
      expect(normalizeTerminalOutput(buffer)).toBe(expected);
    }

    const processedChars = stripAnsiMock.mock.calls.reduce(
      (total, [value]) => total + value.length,
      0
    );
    expect(processedChars).toBeLessThanOrEqual(finalLength);
  });

  it('reuses exact-match results until the cache is explicitly invalidated', () => {
    clearNormalizeTerminalOutputCache();
    stripAnsiMock.mockClear();
    const output = '\u001b[31mfailed\u001b[0m\r\u001b[32mpassed\u001b[0m';

    expect(normalizeTerminalOutput(output)).toBe('passed');
    expect(stripAnsiMock).toHaveBeenCalledTimes(1);

    stripAnsiMock.mockClear();
    expect(normalizeTerminalOutput(output)).toBe('passed');
    expect(stripAnsiMock).not.toHaveBeenCalled();

    clearNormalizeTerminalOutputCache();
    expect(normalizeTerminalOutput(output)).toBe('passed');
    expect(stripAnsiMock).toHaveBeenCalledTimes(1);
  });

  it('evicts least-recently-used exact entries at the entry bound', () => {
    clearNormalizeTerminalOutputCache();
    stripAnsiMock.mockClear();
    const outputFor = (index: number) => `\u001b[31mvalue-${index}\u001b[0m`;
    for (let index = 0; index < 100; index++) {
      normalizeTerminalOutput(outputFor(index));
    }

    stripAnsiMock.mockClear();
    expect(normalizeTerminalOutput(outputFor(0))).toBe('value-0');
    expect(stripAnsiMock).not.toHaveBeenCalled();

    normalizeTerminalOutput(outputFor(100));
    stripAnsiMock.mockClear();
    expect(normalizeTerminalOutput(outputFor(1))).toBe('value-1');
    expect(stripAnsiMock).toHaveBeenCalledTimes(1);

    stripAnsiMock.mockClear();
    expect(normalizeTerminalOutput(outputFor(0))).toBe('value-0');
    expect(stripAnsiMock).not.toHaveBeenCalled();
  });

  it('evicts exact entries at the character budget', () => {
    clearNormalizeTerminalOutputCache();
    stripAnsiMock.mockClear();
    const large = (char: string) => `\u001b[0m${char.repeat(200_000)}`;

    normalizeTerminalOutput(large('a'));
    normalizeTerminalOutput(large('b'));
    stripAnsiMock.mockClear();
    normalizeTerminalOutput(large('a'));
    expect(stripAnsiMock).toHaveBeenCalledTimes(1);
  });

  it('expires cached entries after the TTL', () => {
    clearNormalizeTerminalOutputCache();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const output = '\u001b[31mcached\u001b[0m';
      normalizeTerminalOutput(output);
      stripAnsiMock.mockClear();
      expect(normalizeTerminalOutput(output)).toBe('cached');
      expect(stripAnsiMock).not.toHaveBeenCalled();

      nowSpy.mockReturnValue(1_000_000 + 60_001);
      expect(normalizeTerminalOutput(output)).toBe('cached');
      expect(stripAnsiMock).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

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

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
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
    '<!doctype html><html><body><div id="root"></div></body></html>'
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
  render: (rerender: (element: React.ReactElement) => Promise<void>) => Promise<void>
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
    await render(rerender);
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
}

describe('streaming coalescing', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('coalesces ToolCodeBlock updates and flushes final content synchronously', async () => {
    await withMountedRoot(async rerender => {
      const renderCode = (content: string, isStreaming = true) =>
        rerender(
          React.createElement(ToolCodeBlock, {
            content,
            label: 'Output',
            isStreaming,
          })
        );

      await renderCode('first');
      const code = () => document.querySelector('code');
      expect(code()?.textContent).toBe('first');

      for (let index = 0; index < 50; index++) {
        await renderCode(`first\nchunk ${index}`);
      }
      expect(code()?.textContent).toBe('first');

      await advanceTimers(64);
      expect(code()?.textContent).toBe('first\nchunk 49');

      await renderCode('final complete', false);
      expect(code()?.textContent).toBe('final complete');

      await advanceTimers(500);
      expect(code()?.textContent).toBe('final complete');
    });
  });

  it('bounds ToolCodeBlock DOM updates during continuous streaming', async () => {
    await withMountedRoot(async rerender => {
      const renderCode = (content: string) =>
        rerender(
          React.createElement(ToolCodeBlock, {
            content,
            label: 'Output',
            isStreaming: true,
          })
        );

      let content = 'line 0';
      await renderCode(content);
      const code = () => document.querySelector('code');
      expect(code()?.textContent).toBe(content);

      let updates = 0;
      let previous = code()?.textContent;
      for (let index = 1; index <= 40; index++) {
        content += `\nline ${index}`;
        await renderCode(content);
        await advanceTimers(10);
        const current = code()?.textContent;
        if (current !== previous) {
          updates += 1;
          previous = current;
        }
      }
      await advanceTimers(100);

      expect(updates).toBeGreaterThan(1);
      expect(updates).toBeLessThanOrEqual(12);
      expect(code()?.textContent).toBe(content);
    });
  });

  it('coalesces ToolMarkdown updates and keeps the full final output', async () => {
    const globals = globalThis as { __toolMarkdownRenderCount?: number };
    await withMountedRoot(async rerender => {
      globals.__toolMarkdownRenderCount = 0;
      const renderMarkdown = (content: string, streaming = true) =>
        rerender(React.createElement(ToolMarkdown, { content, streaming }));

      await renderMarkdown('first');
      const region = () => document.querySelector('[aria-label="Tool output"]');
      expect(region()?.textContent).toBe('first');
      expect(globals.__toolMarkdownRenderCount).toBe(0);

      for (let index = 0; index < 50; index++) {
        await renderMarkdown(`first\nchunk ${index}`);
      }
      expect(region()?.textContent).toBe('first');

      await advanceTimers(64);
      expect(region()?.textContent).toBe('first\nchunk 49');

      await renderMarkdown('**final complete**', false);
      expect(region()?.textContent).toBe('final complete');
      expect(region()?.innerHTML).toContain('<strong>final complete</strong>');
      expect(globals.__toolMarkdownRenderCount).toBe(1);

      await advanceTimers(500);
      expect(globals.__toolMarkdownRenderCount).toBe(1);
    });
  });

  it('keeps ToolCodeBlock copy reading the latest full content while coalescing', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
    try {
      await withMountedRoot(async rerender => {
        await rerender(
          React.createElement(ToolCodeBlock, {
            content: 'visible',
            label: 'Output',
            isStreaming: true,
          })
        );
        await rerender(
          React.createElement(ToolCodeBlock, {
            content: 'latest full content',
            label: 'Output',
            isStreaming: true,
          })
        );
        expect(document.querySelector('code')?.textContent).toBe('visible');

        const button = document.querySelector<HTMLButtonElement>(
          'button[aria-label="Copy output"]'
        );
        if (!button) throw new Error('copy button missing');
        const { act } = await import('react');
        await act(async () => {
          button.click();
        });
        expect(writeText).toHaveBeenCalledWith('latest full content');
      });
    } finally {
      if (navigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });
});
