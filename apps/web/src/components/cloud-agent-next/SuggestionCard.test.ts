import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import type { SuggestionAction } from '@kilocode/cloud-agent-sdk';
import { SuggestionCard, SuggestionContextProvider } from './SuggestionCard';

const actions: SuggestionAction[] = [
  {
    label: 'Run tests',
    description: 'Execute the unit test suite',
    prompt: 'pnpm test --filter web',
  },
  {
    label: 'Review changes',
    prompt: '/review the uncommitted changes',
  },
];

function renderStatic(overrides: { actions?: SuggestionAction[] } = {}) {
  return renderToStaticMarkup(
    createElement(SuggestionCard, {
      requestId: 'req_1',
      text: 'Want help?',
      actions: overrides.actions ?? actions,
    })
  );
}

describe('SuggestionCard inline action details', () => {
  it('renders each action prompt inline alongside its label', () => {
    const html = renderStatic();
    expect(html).toContain('pnpm test --filter web');
    expect(html).toContain('/review the uncommitted changes');
    expect(html).toContain('Run tests');
    expect(html).toContain('Review changes');
    expect(html).not.toContain('aria-expanded');
  });

  it('renders action descriptions inline rather than only as a title attribute', () => {
    const html = renderStatic();
    expect(html).toMatch(/>Execute the unit test suite</);
    expect(html).not.toContain('title="Execute the unit test suite"');
  });

  it('displays the full 2000-character prompt without truncation', () => {
    const longPrompt = `/${'a'.repeat(1999)}`;
    const html = renderStatic({
      actions: [{ label: 'Long action', prompt: longPrompt }],
    });
    expect(html).toContain(longPrompt);
  });

  it('escapes invisible and bidi characters in labels, descriptions, and prompts', () => {
    const html = renderStatic({
      actions: [
        {
          label: 'Safe\u200BLabel',
          description: 'Safe\u202EDescription',
          prompt: '/run \u202Eevil\u0007',
        },
      ],
    });
    expect(html).toContain('Safe\\u200bLabel');
    expect(html).toContain('Safe\\u202eDescription');
    expect(html).toContain('/run \\u202eevil\\x07');
    expect(html).not.toContain('\u202E');
    expect(html).not.toContain('\u200B');
  });
});

describe('SuggestionCard action interaction', () => {
  let root: Root;
  let container: HTMLElement;
  let previous: Map<string, unknown>;
  const globals = globalThis as typeof globalThis & Record<string, unknown>;

  beforeEach(() => {
    const requireFromHere = createRequire(__filename);
    const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
    const { window, document } = (
      requireFromNext('linkedom') as {
        parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
      }
    ).parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    previous = new Map(Object.keys(replacements).map(key => [key, globals[key]]));
    Object.assign(globals, replacements);
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    previous.forEach((value, key) => {
      globals[key] = value;
    });
  });

  function renderWithHandlers(
    acceptSuggestion: (requestId: string, index: number) => Promise<void>,
    dismissSuggestion: (requestId: string) => Promise<void>
  ) {
    act(() => {
      root.render(
        createElement(SuggestionContextProvider, {
          acceptSuggestion,
          dismissSuggestion,
          children: createElement(SuggestionCard, {
            requestId: 'req_1',
            text: 'Want help?',
            actions,
          }),
        })
      );
    });
  }

  function buttons(): HTMLButtonElement[] {
    return Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
  }

  it('submits the prompt for the clicked action index and dismisses by request id', async () => {
    const acceptSuggestion = jest.fn().mockResolvedValue(undefined);
    const dismissSuggestion = jest.fn().mockResolvedValue(undefined);
    renderWithHandlers(acceptSuggestion, dismissSuggestion);

    await act(async () => {
      buttons()[1]?.click();
    });
    expect(acceptSuggestion).toHaveBeenCalledWith('req_1', 1);

    act(() => root.unmount());
    root = createRoot(container);
    renderWithHandlers(acceptSuggestion, dismissSuggestion);
    await act(async () => {
      buttons()[2]?.click();
    });
    expect(dismissSuggestion).toHaveBeenCalledWith('req_1');
  });

  it('shows an accept error and re-enables actions when submission fails', async () => {
    const acceptSuggestion = jest.fn().mockRejectedValue(new Error('session offline'));
    const dismissSuggestion = jest.fn().mockResolvedValue(undefined);
    renderWithHandlers(acceptSuggestion, dismissSuggestion);

    await act(async () => {
      buttons()[0]?.click();
    });
    expect(container.textContent).toContain('session offline');
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe('session offline');
    expect(buttons().every(button => !button.disabled)).toBe(true);
  });

  it('announces a dismiss error in an alert and re-enables actions when dismissal fails', async () => {
    const acceptSuggestion = jest.fn().mockResolvedValue(undefined);
    const dismissSuggestion = jest.fn().mockRejectedValue(new Error('dismiss offline'));
    renderWithHandlers(acceptSuggestion, dismissSuggestion);

    await act(async () => {
      buttons()[2]?.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('dismiss offline');
    expect(buttons().every(button => !button.disabled)).toBe(true);
  });
});
