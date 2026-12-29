import React from 'react';
import type { ComponentProps } from 'react';
import type Markdown from 'react-markdown';
import { renderToStaticMarkup } from 'react-dom/server';

const mockMarkdownRenders = jest.fn();

jest.mock('react-markdown', () => {
  const requireFromHere = process.getBuiltinModule('module').createRequire(__filename);
  const ReactModule = requireFromHere('react') as typeof React;
  const actualModule = requireFromHere('react-markdown') as { default?: typeof Markdown };
  const ActualMarkdown = (actualModule.default ?? actualModule) as typeof Markdown;
  const MockMarkdown = (props: ComponentProps<typeof Markdown>) => {
    mockMarkdownRenders(props.children);
    return ReactModule.createElement(ActualMarkdown, props);
  };
  MockMarkdown.displayName = 'MockReactMarkdown';
  return { __esModule: true, default: MockMarkdown };
});
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);

import type { FilePart, ReasoningPart, ToolPart } from './types';
import { TextPartRenderer, FilePartRenderer } from './chat-part-content';
import { ToolPartRenderer, ReasoningPartRenderer } from './part-content';
import { PreviewLinksContext } from './use-preview';
import type { NativeSessionState } from '@kilocode/cloud-agent-sdk';
import { readNativeConversation } from '@kilocode/cloud-agent-sdk/native-conversation-source';
import { kilo2AssetKey } from '@kilocode/cloud-agent-sdk/kilo2-source-messages';

const mockToolDetailRenders = jest.fn();
const mockGenericToolRenders = jest.fn();
const mockToolMarkdownRenders = jest.fn();

jest.mock('./ToolPartDetail', () => ({
  ToolPartDetailBoundary: ({
    part,
    children,
  }: {
    part: ToolPart;
    children: (part: ToolPart) => React.ReactNode;
  }) => {
    mockToolDetailRenders(part);
    return children(part);
  },
}));

jest.mock('./GenericToolCard', () => ({
  GenericToolCard: () => {
    mockGenericToolRenders();
    return React.createElement('div', null, 'generic tool');
  },
}));

jest.mock('./ToolOutput', () => ({
  ToolCodeBlock: ({ content }: { content: string }) => React.createElement('pre', null, content),
  ToolMarkdown: ({ content }: { content: string }) => {
    mockToolMarkdownRenders(content);
    return React.createElement('div', null, content);
  },
}));

jest.mock('./ToolCardShell', () => ({
  ToolCardShell: ({ title, children }: { title: string; children?: React.ReactNode }) =>
    React.createElement('div', null, React.createElement('span', null, title), children),
}));

Object.assign(globalThis, { React });

function imageFilePart(url: string): FilePart {
  return {
    id: 'file-1',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'file',
    mime: 'image/png',
    filename: 'screenshot.png',
    url,
  };
}

function renderText(text: string, isStreaming = false): string {
  return renderToStaticMarkup(React.createElement(TextPartRenderer, { text, isStreaming }));
}

describe('TextPartRenderer code blocks', () => {
  it.each(['', 'markdown', 'sh'])(
    'provides a copy control for a fenced block with language %j',
    language => {
      const markup = renderText(
        `Before\n\n\`\`\`${language}\nfirst line\n  <tag> & value\n\`\`\`\n\nAfter`
      );

      expect(markup).toContain('aria-label="Copy code"');
      expect(markup).toContain(
        `<code${language ? ` class="language-${language}"` : ''}>first line\n  &lt;tag&gt; &amp; value\n</code>`
      );
      expect(markup).toContain('<p>Before</p>');
      expect(markup).toContain('<p>After</p>');
      expect(markup).not.toMatch(/<pre\b[^>]*>(?:(?!<\/pre>)[\s\S])*<button\b/);
      expect(markup).not.toContain('>Code<');
    }
  );

  it('keeps long snippets fully expanded', () => {
    const content = 'line\n'.repeat(200) + 'last line';
    const markup = renderText(`\`\`\`\n${content}\n\`\`\``);

    expect(markup).toContain(`<code>${content}\n</code>`);
    expect(markup).not.toContain('max-h-80');
  });

  it('provides a separate copy control for each block, including indented code', () => {
    const markup = renderText('```\nfirst\n```\n\n    second\n');

    expect(markup.match(/aria-label="Copy code"/g)).toHaveLength(2);
    expect(markup).toContain('<code>first\n</code>');
    expect(markup).toContain('<code>second\n</code>');
  });

  it('renders a copyable incomplete fence while streaming', () => {
    const markup = renderText('```sh\nprintf hello\n  pwd', true);

    expect(markup).toContain('aria-label="Copy code"');
    expect(markup).toContain('<code class="language-sh">printf hello\n  pwd\n</code>');
  });

  it('overlays the copy control with hover, keyboard focus, and touch visibility', () => {
    const markup = renderText('```\nexample\n```');

    expect(markup).toContain('group/code relative');
    expect(markup).toContain('absolute top-2 right-2 opacity-0');
    expect(markup).toContain('group-hover/code:opacity-100');
    expect(markup).toContain('group-focus-within/code:opacity-100');
    expect(markup).toContain('pointer-coarse:opacity-100');
    expect(markup).toContain('aria-label="Code block"');
    expect(markup).toContain('tabindex="0"');
  });

  it('leaves inline code and ordinary blockquotes unchanged', () => {
    const markup = renderText('Use `value` here.\n\n> A quoted sentence');

    expect(markup).toContain('<code>value</code>');
    expect(markup).toContain('<blockquote>');
    expect(markup).not.toContain('Copy code');
  });
});

describe('TextPartRenderer markdown images', () => {
  it('renders a markdown image as a link to its source, labeled with the alt text', () => {
    const markup = renderText('![Build status](https://cdn.example.com/status.png)');

    expect(markup).not.toContain('<img');
    expect(markup).not.toContain('as="image"');
    expect(markup).toContain('href="https://cdn.example.com/status.png"');
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain('rel="noopener noreferrer"');
    expect(markup).toContain('>Build status</a>');
  });

  it('renders an image inside a link as one link', () => {
    const markup = renderText(
      '[![Build status](https://cdn.example.com/status.png)](https://example.com/build)'
    );

    expect(markup.match(/<a /g) ?? []).toHaveLength(1);
    expect(markup).toContain('href="https://example.com/build"');
    expect(markup).toContain('Build status');
    expect(markup).not.toContain('<img');
  });

  it('labels an image without alt text', () => {
    const markup = renderText('![](https://cdn.example.com/status.png)');

    expect(markup).not.toContain('<img');
    expect(markup).toContain('>Image</a>');
  });

  it('renders only http(s) image sources as links', () => {
    const relative = renderText('![diagram](./assets/diagram.png)');
    expect(relative).not.toContain('<img');
    expect(relative).not.toContain('href=');
    expect(relative).toContain('diagram');

    const jsScheme = renderText('![payload](javascript:alert)');
    expect(jsScheme).not.toContain('<img');
    expect(jsScheme).not.toContain('javascript:');
    expect(jsScheme).toContain('payload');
  });

  it('still renders an ordinary link as an anchor', () => {
    const markup = renderText('[Docs](https://example.com/docs)');

    expect(markup).toContain('href="https://example.com/docs"');
    expect(markup).toContain('>Docs</a>');
  });
});

describe('FilePartRenderer images', () => {
  it('renders an image attachment as an img element', () => {
    const markup = renderToStaticMarkup(
      React.createElement(FilePartRenderer, {
        part: imageFilePart('https://files.example.com/screenshot.png'),
      })
    );

    expect(markup).toContain('<img');
    expect(markup).toContain('src="https://files.example.com/screenshot.png"');
    expect(markup).toContain('alt="screenshot.png"');
  });
});

describe('native tool files through the existing FilePartRenderer', () => {
  it('renders authorized native image bytes and a real PDF download without another renderer', () => {
    const imageURI = `media:${'a'.repeat(64)}`;
    const pdfURI = `media:${'b'.repeat(64)}`;
    const image =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDXsAAAAASUVORK5CYII=';
    const pdf = 'data:application/pdf;base64,JVBERi0xLjcK';
    const state: NativeSessionState = {
      connection: 'connected',
      runnerConnected: true,
      session: {
        id: 'ses_native',
        origin: { directory: '/owned' },
        time: { created: 1, updated: 2 },
      },
      snapshot: { position: 2, revision: 2 },
      pending: {
        permissions: [],
        questions: [],
        unreadableQuestions: [],
        unreadablePermissions: [],
      },
      events: [],
      commands: {},
      assetURLs: {
        [kilo2AssetKey('msg_files_000000_file_0', imageURI, 'image/png')]: image,
        [kilo2AssetKey('msg_files_000000_file_1', pdfURI, 'application/pdf')]: pdf,
      },
      messages: [
        {
          seq: 1,
          message: {
            id: 'msg_files',
            type: 'assistant',
            time: { created: 1, completed: 2 },
            content: [
              {
                type: 'tool',
                id: 'read-call',
                name: 'read',
                time: { created: 1, completed: 2 },
                state: {
                  status: 'completed',
                  input: { path: '/owned' },
                  content: [
                    { type: 'file', uri: imageURI, mime: 'image/png', name: 'snapshot.png' },
                    { type: 'file', uri: pdfURI, mime: 'application/pdf', name: 'report.pdf' },
                  ],
                },
              },
            ],
          },
        },
      ],
    };
    const files = readNativeConversation(state)
      .messages.flatMap(message => message.parts)
      .filter(part => part.type === 'file');
    expect(files).toHaveLength(2);
    const markup = renderToStaticMarkup(
      React.createElement(
        React.Fragment,
        null,
        files.map(part => React.createElement(FilePartRenderer, { key: part.id, part }))
      )
    );
    expect(markup).toContain(`src="${image}"`);
    expect(markup).toContain('alt="snapshot.png"');
    expect(markup).toContain(`href="${pdf}"`);
    expect(markup).toContain('download="report.pdf"');
    expect(markup.match(/<img\b/g)).toHaveLength(1);
    expect(markup.match(/<a\b/g)).toHaveLength(1);
    expect(markup).not.toContain('media:');
    expect(markup).not.toContain('file:///owned');
  });

  it.each([
    'data:text/html;base64,PHNjcmlwdD4=',
    'javascript:alert(1)',
    'data:application/pdf;base64,not base64',
  ])('never turns an unsafe PDF attachment into a link (%s)', url => {
    const markup = renderToStaticMarkup(
      React.createElement(FilePartRenderer, {
        part: { ...imageFilePart(url), mime: 'application/pdf', filename: 'report.pdf' },
      })
    );
    expect(markup).not.toContain('<a');
    expect(markup).not.toContain('href=');
  });
});

describe('TextPartRenderer sandbox links with a preview', () => {
  const urlTemplate = 'https://p{port}-abc.preview.example.test';

  function renderWithPreviewLinks(text: string): string {
    return renderToStaticMarkup(
      React.createElement(
        PreviewLinksContext.Provider,
        { value: { urlTemplate, open: () => undefined } },
        React.createElement(TextPartRenderer, { text, isStreaming: false })
      )
    );
  }

  it.each([
    ['http://localhost:5173', 'https://p5173-abc.preview.example.test/'],
    ['http://127.0.0.2:5173/login', 'https://p5173-abc.preview.example.test/login'],
    ['http://127.255.255.254:5173/a?x=1', 'https://p5173-abc.preview.example.test/a?x=1'],
    ['http://localhost.:5173/', 'https://p5173-abc.preview.example.test/'],
    ['http://app.localhost:5173/', 'https://p5173-abc.preview.example.test/'],
  ])('renders a chat link to %s as the preview URL', (href, expected) => {
    const markup = renderWithPreviewLinks(`The dev server is at [dev](${href}).`);
    expect(markup).toContain(`href="${expected}"`);
  });

  it('leaves a link outside the sandbox as an ordinary external link', () => {
    const markup = renderWithPreviewLinks('[docs](https://example.com:5173/guide)');
    expect(markup).toContain('href="https://example.com:5173/guide"');
    expect(markup).not.toContain('preview.example.test');
  });
});

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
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
  if (!container) throw new Error('PartRenderer test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function toolPart(overrides: Partial<ToolPart> = {}): ToolPart {
  return {
    id: 'tool-1',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'custom_tool',
    state: {
      status: 'completed',
      input: {},
      output: '',
      title: '',
      metadata: {},
      time: { start: 0, end: 1 },
    },
    ...overrides,
  } as ToolPart;
}

function reasoningPart(overrides: Partial<ReasoningPart> = {}): ReasoningPart {
  return {
    id: 'reasoning-1',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'reasoning',
    text: '# Plan\nInspecting the workspace',
    time: { start: 0 },
    ...overrides,
  } as ReasoningPart;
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

function withPreviewContext(part: ToolPart | ReasoningPart, open = jest.fn()) {
  return React.createElement(
    PreviewLinksContext.Provider,
    { value: { urlTemplate: 'https://p{port}-abc.preview.example.test', open } },
    part.type === 'tool'
      ? React.createElement(ToolPartRenderer, { part })
      : React.createElement(ReasoningPartRenderer, { part, isStreaming: true })
  );
}

describe('ToolPartRenderer memoization', () => {
  beforeEach(() => {
    mockToolDetailRenders.mockClear();
    mockGenericToolRenders.mockClear();
  });

  it('skips unchanged tool parts when the streaming context updates', async () => {
    await withMountedRoot(async rerender => {
      const part = toolPart();
      await rerender(withPreviewContext(part));
      expect(mockGenericToolRenders).toHaveBeenCalledTimes(1);

      await rerender(withPreviewContext(part));
      expect(mockGenericToolRenders).toHaveBeenCalledTimes(1);

      await rerender(withPreviewContext(toolPart()));
      expect(mockGenericToolRenders).toHaveBeenCalledTimes(2);
    });
  });
});

describe('ReasoningPartRenderer memoization', () => {
  beforeEach(() => {
    mockToolMarkdownRenders.mockClear();
  });

  it('skips unchanged reasoning parts when the streaming context updates', async () => {
    await withMountedRoot(async rerender => {
      const part = reasoningPart();
      await rerender(withPreviewContext(part));
      expect(mockToolMarkdownRenders).toHaveBeenCalledTimes(1);

      await rerender(withPreviewContext(part));
      expect(mockToolMarkdownRenders).toHaveBeenCalledTimes(1);

      await rerender(withPreviewContext(reasoningPart()));
      expect(mockToolMarkdownRenders).toHaveBeenCalledTimes(2);
    });
  });

  it('re-renders reasoning parts when isStreaming changes', async () => {
    await withMountedRoot(async rerender => {
      const part = reasoningPart();
      const render = (isStreaming: boolean) =>
        React.createElement(
          PreviewLinksContext.Provider,
          { value: { urlTemplate: 'https://p{port}-abc.preview.example.test', open: jest.fn() } },
          React.createElement(ReasoningPartRenderer, { part, isStreaming })
        );

      await rerender(render(true));
      expect(mockToolMarkdownRenders).toHaveBeenCalledTimes(1);

      await rerender(render(false));
      expect(mockToolMarkdownRenders).toHaveBeenCalledTimes(2);
    });
  });
});

describe('TextPartRenderer streaming coalescing', () => {
  beforeEach(() => {
    mockMarkdownRenders.mockClear();
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('bounds markdown parses across rapid streaming chunks', async () => {
    await withMountedRoot(async rerender => {
      const renderStreaming = (text: string) =>
        rerender(React.createElement(TextPartRenderer, { text, isStreaming: true }));

      let text = 'initial';
      await renderStreaming(text);
      expect(mockMarkdownRenders).toHaveBeenCalledTimes(1);

      for (let index = 0; index < 50; index++) {
        text += `\nchunk ${index}`;
        await renderStreaming(text);
      }

      expect(mockMarkdownRenders).toHaveBeenCalledTimes(1);
      await advanceTimers(500);
      expect(mockMarkdownRenders).toHaveBeenCalledTimes(2);
      expect(mockMarkdownRenders).toHaveBeenLastCalledWith(text);
    });
  });

  it('flushes on a bounded cadence during continuous streaming', async () => {
    await withMountedRoot(async rerender => {
      const renderStreaming = (text: string) =>
        rerender(React.createElement(TextPartRenderer, { text, isStreaming: true }));

      let text = 'line 0';
      await renderStreaming(text);

      for (let index = 1; index <= 40; index++) {
        text += `\nline ${index}`;
        await renderStreaming(text);
        await advanceTimers(10);
      }
      await advanceTimers(100);

      const parseCount = mockMarkdownRenders.mock.calls.length;
      expect(parseCount).toBeGreaterThan(1);
      expect(parseCount).toBeLessThanOrEqual(12);
      expect(mockMarkdownRenders).toHaveBeenLastCalledWith(text);
    });
  });

  it('flushes final text synchronously when streaming completes', async () => {
    await withMountedRoot(async rerender => {
      await rerender(React.createElement(TextPartRenderer, { text: 'start', isStreaming: true }));
      await rerender(React.createElement(TextPartRenderer, { text: 'partial', isStreaming: true }));
      expect(mockMarkdownRenders).toHaveBeenCalledTimes(1);

      await rerender(
        React.createElement(TextPartRenderer, { text: 'final complete', isStreaming: false })
      );
      expect(mockMarkdownRenders).toHaveBeenCalledTimes(2);
      expect(mockMarkdownRenders).toHaveBeenLastCalledWith('final complete');

      await advanceTimers(500);
      expect(mockMarkdownRenders).toHaveBeenCalledTimes(2);
    });
  });

  it('cancels a pending timer when text matches the rendered snapshot', async () => {
    await withMountedRoot(async rerender => {
      const renderStreaming = (text: string) =>
        rerender(React.createElement(TextPartRenderer, { text, isStreaming: true }));

      await renderStreaming('rendered');
      await renderStreaming('pending');
      await renderStreaming('rendered');
      await advanceTimers(500);

      expect(mockMarkdownRenders).toHaveBeenCalledTimes(1);
      expect(mockMarkdownRenders).toHaveBeenLastCalledWith('rendered');
    });
  });

  it('cancels a pending timer on unmount', async () => {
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
        await rerender(React.createElement(TextPartRenderer, { text: 'first', isStreaming: true }));
        await rerender(
          React.createElement(TextPartRenderer, { text: 'second', isStreaming: true })
        );
      });

      expect(scheduledTimers).toHaveLength(1);
      expect(clearTimeoutSpy).toHaveBeenCalledWith(scheduledTimers[0]);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }

    await advanceTimers(500);
    expect(mockMarkdownRenders).toHaveBeenCalledTimes(1);
    expect(mockMarkdownRenders).toHaveBeenLastCalledWith('first');
  });
});
