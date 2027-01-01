import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { normalizeTerminalOutput as NormalizeTerminalOutput } from '@kilocode/app-shared/control-plane';
import type { ToolErrorCard as ToolErrorCardComponent } from './ToolErrorCard';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockNormalize = jest.fn((input: string) => input);
type NormalizeModule = { normalizeTerminalOutput: typeof NormalizeTerminalOutput };

jest.mock('@kilocode/app-shared/control-plane', () => {
  const actual = jest.requireActual<NormalizeModule>('@kilocode/app-shared/control-plane');
  return {
    ...actual,
    normalizeTerminalOutput: (input: string) =>
      mockNormalize(actual.normalizeTerminalOutput(input)),
  };
});

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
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
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('ToolErrorCard test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let ToolErrorCard: typeof ToolErrorCardComponent;

beforeAll(async () => {
  const dom = installDom();
  try {
    ({ ToolErrorCard } = await import('./ToolErrorCard'));
  } finally {
    dom.cleanup();
  }
});

describe('ToolErrorCard', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    mockNormalize.mockClear();
  });

  function renderCard(error: string, context?: string) {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    act(() => {
      root?.render(createElement(ToolErrorCard, { toolName: 'bash', error, context }));
    });
  }

  function rerenderCard(error: string, context?: string) {
    act(() => {
      root?.render(createElement(ToolErrorCard, { toolName: 'bash', error, context }));
    });
  }

  function description() {
    return container.querySelector('[role="region"]');
  }

  it('normalizes unchanged errors only once across rerenders', () => {
    const error = '\x1b[31mline one\r\nline two\rprogress\rfinal\x1b[0m  ';
    renderCard(error);

    expect(description()?.textContent).toBe('line one\nfinal');
    expect(mockNormalize).toHaveBeenCalledTimes(1);

    rerenderCard(error, 'changed context');

    expect(description()?.textContent).toBe('line one\nfinal');
    expect(mockNormalize).toHaveBeenCalledTimes(1);
  });

  it('recomputes the description when the error prop changes', () => {
    renderCard('\x1b[31mfirst error\x1b[0m');
    expect(description()?.textContent).toBe('first error');
    expect(mockNormalize).toHaveBeenCalledTimes(1);

    rerenderCard('\x1b[32msecond\nerror\x1b[0m');
    expect(description()?.textContent).toBe('second\nerror');
    expect(mockNormalize).toHaveBeenCalledTimes(2);
  });

  it('falls back when the normalized error is blank', () => {
    renderCard('\x1b[31m \r\n \r\x1b[0m');

    expect(mockNormalize).toHaveBeenCalledTimes(1);
    expect(description()?.textContent).toBe('The tool did not complete.');
  });
});
