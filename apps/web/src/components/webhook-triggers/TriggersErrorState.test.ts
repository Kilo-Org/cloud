import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TriggersErrorState as TriggersErrorStateComponent } from './TriggersErrorState';

jest.mock('lucide-react', () => ({
  AlertCircle: (props: React.SVGProps<SVGSVGElement>) =>
    createElement('svg', { ...props, 'data-icon': 'alert-circle' }),
  RefreshCw: (props: React.SVGProps<SVGSVGElement>) =>
    createElement('svg', { ...props, 'data-icon': 'refresh-cw' }),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', props, children),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const parsed = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    React,
    window: parsed.window,
    document: parsed.document,
    HTMLElement: (parsed.window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (parsed.window as { Element: typeof Element }).Element,
    Node: (parsed.window as { Node: typeof Node }).Node,
    Event: (parsed.window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

let TriggersErrorState!: typeof TriggersErrorStateComponent;

beforeAll(async () => {
  ({ TriggersErrorState } = await import('./TriggersErrorState'));
});

describe('TriggersErrorState', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function render(error: { message: string } | null, onRetry = jest.fn()) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    act(() => root?.render(createElement(TriggersErrorState, { error, onRetry })));
    return { container: dom.container, onRetry };
  }

  it('renders the load failure inside an alert live region', () => {
    const { container } = render({ message: 'Network unavailable' });

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Failed to load triggers: Network unavailable');
  });

  it('falls back to Unknown error when the message is empty', () => {
    const { container } = render({ message: '' });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Failed to load triggers: Unknown error');
  });

  it('falls back to Unknown error when error is null', () => {
    const { container } = render(null);

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Failed to load triggers: Unknown error');
  });

  it('hides decorative icons from assistive technologies', () => {
    const { container } = render({ message: 'Network unavailable' });

    const icons = Array.from(container.querySelectorAll('svg[data-icon]'));
    expect(icons).toHaveLength(2);
    for (const icon of icons) {
      expect(icon.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('invokes onRetry when Retry is clicked', () => {
    const { container, onRetry } = render({ message: 'Network unavailable' });

    const retryButton = container.querySelector('button');
    act(() => retryButton?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
