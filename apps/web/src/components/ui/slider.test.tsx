import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as SliderModule from './slider';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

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
  if (!container) throw new Error('slider test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let Slider: typeof SliderModule.Slider;

beforeAll(async () => {
  const dom = installDom();
  try {
    ({ Slider } = await import('./slider'));
  } finally {
    dom.cleanup();
  }
});

describe('Slider', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  it('forwards accessible labeling props to the range input', async () => {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(Slider, {
          min: 0,
          max: 100,
          value: [50],
          onValueChange: jest.fn(),
          id: 'volume-slider',
          'aria-label': 'Volume',
          'aria-labelledby': 'volume-label',
          'aria-describedby': 'volume-help',
        })
      );
    });

    const input = container.querySelector<HTMLInputElement>('input[type="range"]');
    expect(input).not.toBeNull();
    expect(input?.getAttribute('id')).toBe('volume-slider');
    expect(input?.getAttribute('aria-label')).toBe('Volume');
    expect(input?.getAttribute('aria-labelledby')).toBe('volume-label');
    expect(input?.getAttribute('aria-describedby')).toBe('volume-help');
  });
});
