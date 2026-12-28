import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebSearchToolCard as WebSearchToolCardComponent } from './WebSearchToolCard';
import type * as toolSearchModule from './tool-search';
import type { ToolPart } from './types';

jest.mock('react-markdown', () =>
  process.getBuiltinModule('module').createRequire(__filename)('react-markdown')
);
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);

jest.mock('./tool-search', () => {
  const actual = jest.requireActual<typeof toolSearchModule>('./tool-search');
  return {
    extractSearchUrls: jest.fn((output?: string) => actual.extractSearchUrls(output)),
  };
});

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (
    requireFromNext('linkedom') as {
      parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
    }
  ).parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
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
    getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('WebSearchToolCard test root missing');
  document.getSelection = () => null;
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function completedPart(output: string): ToolPart {
  return {
    id: 'part',
    sessionID: 'session',
    messageID: 'message',
    type: 'tool',
    callID: 'call',
    tool: 'websearch',
    state: {
      status: 'completed',
      input: { query: 'tool rendering' },
      output,
      metadata: {},
      title: 'websearch',
      time: { start: 1, end: 2 },
    },
  };
}

describe('WebSearchToolCard link extraction', () => {
  let WebSearchToolCard: typeof WebSearchToolCardComponent;
  let extractSearchUrls: jest.MockedFunction<(output?: string) => string[]>;
  let root: Root | undefined;
  let container: HTMLElement;
  let cleanup: () => void;

  beforeAll(async () => {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    ({ WebSearchToolCard } = await import('./WebSearchToolCard'));
    extractSearchUrls = (await import('./tool-search'))
      .extractSearchUrls as unknown as typeof extractSearchUrls;
  });

  beforeEach(() => {
    extractSearchUrls.mockClear();
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.replaceChildren();
  });

  afterAll(() => cleanup());

  function render(part: ToolPart) {
    if (!root) root = createRoot(container);
    act(() => {
      root?.render(createElement(WebSearchToolCard, { toolPart: part }));
    });
  }

  function expand() {
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('WebSearchToolCard trigger missing');
    act(() => {
      const pointerDown = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.assign(pointerDown, { clientX: 10, clientY: 20 });
      trigger.dispatchEvent(pointerDown);
      const click = new Event('click', { bubbles: true, cancelable: true });
      Object.assign(click, { clientX: 10, clientY: 20, detail: 1 });
      trigger.dispatchEvent(click);
    });
  }

  it('does not extract links while collapsed across streaming re-renders', () => {
    render(completedPart('https://example.com/first'));
    render({ ...completedPart(`https://example.com/first\n${'x'.repeat(2000)}`) });
    render(completedPart('https://example.com/second'));

    expect(extractSearchUrls).not.toHaveBeenCalled();
    expect(container.querySelector('a')).toBeNull();
  });

  it('extracts on expansion and reuses the memoized result for unchanged output', () => {
    render(completedPart('https://example.com/docs https://example.com/docs'));
    expect(extractSearchUrls).not.toHaveBeenCalled();

    expand();
    expect(extractSearchUrls).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/docs');

    render(completedPart('https://example.com/docs https://example.com/docs'));
    expect(extractSearchUrls).toHaveBeenCalledTimes(1);

    render(completedPart('https://example.org/other'));
    expect(extractSearchUrls).toHaveBeenCalledTimes(2);
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.org/other');
  });
});
